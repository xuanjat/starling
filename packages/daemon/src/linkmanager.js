import { EventEmitter } from 'node:events';
import { Link } from './link.js';
import { spawn } from 'node:child_process';

/** 建链/保活/预测性重连；每对端最多一条活动链路；ssh:// 地址通过本地端口转发映射为 tcp。 */
export class LinkManager extends EventEmitter {
  constructor({ cfg, identity, store, log }) {
    super(); this.cfg = cfg; this.identity = identity; this.store = store; this.log = log;
    this.links = new Map(); this.dialing = new Map(); this.persistent = new Set([...(cfg.relayClients || []), ...(cfg.persistentPeers || [])]);
    this.lastGood = new Map(); this.sshForwards = new Map(); this.timers = []; this.reconnectAttempts = new Map(); this.reconnectTimers = new Map();
    this.keepalive = null; // 由 start() 创建：CLI（starling card 等）只构造节点，不得拨号/保活
  }
  start() { if (!this.keepalive) { this.keepalive = setInterval(() => this.#keepalive(), this.cfg.keepaliveS * 1000); this.keepalive.unref(); } }
  up(machine) { const l = this.links.get(machine); return l && l.state === 'up' ? l : null; }
  status() { return [...this.links.values()].map((l) => ({ machine: l.remoteMachine, role: l.remoteRole, up: true, since: l.upSince, rttMs: l.rttMs, bytesIn: l.bytesIn, bytesOut: l.bytesOut, initiator: l.initiator, lastPongAgoS: Math.round((Date.now() - l.lastPongMs) / 1000) })); }
  candidates(machine) {
    const peer = this.store.peerGet(machine);
    const fromConfig = this.cfg.peers?.[machine]?.addresses || [];
    const fromCard = peer?.addresses || [];
    const last = this.lastGood.get(machine);
    const all = [...new Set([...(last ? [last] : []), ...fromCard, ...fromConfig])];
    return all;
  }
  async acquire(machine, { reason = 'send' } = {}) {
    const cur = this.up(machine); if (cur) return cur;
    if (this.dialing.has(machine)) return this.dialing.get(machine);
    const p = (async () => {
      const cands = this.candidates(machine);
      if (!cands.length) throw new Error('NO_ADDRESS:' + machine);
      const expect = this.#expect(machine);
      if (!expect.pubkey) throw new Error('NO_PUBKEY:' + machine);
      let lastErr;
      for (const addr of cands) {
        try {
          const tcp = await this.#tcpFor(addr, machine);
          const link = await Link.dial({ address: tcp, identity: this.identity, machine: this.cfg.machine, role: this.cfg.role, caps: this.#caps(), expect, timeoutMs: this.cfg.dialTimeoutMs, log: this.log, nonceSeen: (n) => this.store.nonceAdd(n, Date.now()) });
          const old = this.links.get(machine);
          if (old && old !== link && old.socket.writable && Date.now() - old.upSince < (this.cfg.glareWindowMs || 10000)) {
            // 同时拨号（glare）：两端各自保留先到的那条、关闭自己拨出的那条——否则会关掉对端仍在握手（ping）中的链路，对端拨号要等到超时（D-033）
            link.close('duplicate'); this.log('debug', 'dial glare', { machine, kept: 'existing' }); return old;
          }
          this.#adopt(link, addr, reason);
          return link;
        } catch (e) { lastErr = e; this.log('debug', 'dial failed', { machine, addr, error: e.message }); }
      }
      throw lastErr || new Error('DIAL_FAILED:' + machine);
    })().catch((e) => { if (this.persistent.has(machine)) this.#maybeReconnect(machine); throw e; }).finally(() => this.dialing.delete(machine));
    this.dialing.set(machine, p);
    return p;
  }
  #expect(machine) { const p = this.cfg.peers?.[machine]; const peer = this.store.peerGet(machine); return { machine, pubkey: p?.pubkey || peer?.pubkey || null }; }
  #caps() { return ['relay'].filter(() => this.cfg.relay.enabled).concat(['sessions']); }
  #adopt(link, addr, reason) {
    const m = link.remoteMachine;
    const old = this.links.get(m); if (old && old !== link) old.close('replaced');
    this.links.set(m, link); this.lastGood.set(m, addr); this.reconnectAttempts.delete(m); const rt = this.reconnectTimers.get(m); if (rt) { clearTimeout(rt); this.reconnectTimers.delete(m); }
    this.store.peerSeen(m, Date.now(), link.rttMs);
    link.on('down', (why) => { if (this.links.get(m) === link) this.links.delete(m); this.log('info', 'link.down', { machine: m, why }); this.store.eventPut('link.down', { machine: m, why }); this.emit('down', m, why); this.#maybeReconnect(m); });
    this.log('info', 'link.up', { machine: m, role: link.remoteRole, rttMs: link.rttMs, addr, reason });
    this.store.eventPut('link.up', { machine: m, rttMs: link.rttMs, addr, reason });
    this.emit('up', m, link);
  }
  get persistentSet() { return this.persistent; }
  /** 常驻对端断链/拨号失败后的指数退避重连：2s→4s→8s→…上限 15s（L2 失链重捕：缓存对端上下文，预测性重连）。 */
  #maybeReconnect(machine) {
    if (!this.persistent.has(machine) || this.reconnectTimers.has(machine) || this.up(machine)) return;
    const n = (this.reconnectAttempts.get(machine) || 0);
    this.reconnectAttempts.set(machine, n + 1);
    const delay = Math.min(2000 * 2 ** n, 15000);
    const t = setTimeout(() => { this.reconnectTimers.delete(machine); this.acquire(machine, { reason: 'persistent' }).catch(() => {}); }, delay);
    t.unref(); this.reconnectTimers.set(machine, t);
  }
  adoptInbound(link) { if (this.links.get(link.remoteMachine) && this.links.get(link.remoteMachine) !== link) { /* 保留已有链路，关闭重复入站 */ link.close('duplicate'); return false; } this.#adopt(link, 'inbound', 'inbound'); return true; }
  release(machine, why = 'released') { const l = this.links.get(machine); if (l) { this.links.delete(machine); l.close(why); } }
  async #tcpFor(addr, machine) {
    if (addr.startsWith('tcp://')) return addr;
    if (addr.startsWith('ssh://')) return this.#sshForward(addr, machine);
    throw new Error('BAD_ADDRESS:' + addr);
  }
  /** ssh://user@host:port → 本地 127.0.0.1:<lport> 转发（复用既有 SSH 通道，不开新入站）。 */
  #sshForward(addr, machine) {
    let f = this.sshForwards.get(addr);
    if (f && f.proc.exitCode === null) return f.tcp;
    const u = new URL(addr); const host = u.hostname; const port = u.port || '22'; const user = u.username || null;
    const lport = 48300 + (this.sshForwards.size % 200);
    const dest = user ? `${user}@${host}` : host;
    const args = ['-N', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-p', port, '-L', `127.0.0.1:${lport}:127.0.0.1:${this.cfg.listen.port}`, dest];
    const proc = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    f = { proc, tcp: 'tcp://127.0.0.1:' + lport };
    this.sshForwards.set(addr, f);
    proc.stderr.on('data', (d) => this.log('debug', 'ssh fwd', d.toString().trim()));
    proc.on('exit', () => { this.sshForwards.delete(addr); });
    return f.tcp;
  }
  #keepalive() {
    const now = Date.now();
    for (const [m, l] of this.links) {
      if (l.state !== 'up') continue;
      const idle = now - Math.max(l.lastPongMs, l.upSince);
      if (!this.persistent.has(m) && idle > this.cfg.idleCloseS * 1000 && l.socket.writableLength === 0) { l.close('idle'); continue; }
      l.ping(this.cfg.keepaliveS * 1000).catch(() => l.close('ping_timeout'));
    }
    for (const m of this.persistent) if (!this.up(m)) this.acquire(m, { reason: 'persistent' }).catch(() => {});
  }
  closeAll() { for (const t of this.timers) clearTimeout(t); for (const t of this.reconnectTimers.values()) clearTimeout(t); this.reconnectTimers.clear(); if (this.keepalive) clearInterval(this.keepalive); for (const [m] of this.links) this.release(m, 'shutdown'); for (const f of this.sshForwards.values()) f.proc.kill(); }
}
