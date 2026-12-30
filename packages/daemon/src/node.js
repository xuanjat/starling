import { EventEmitter } from 'node:events';
import net from 'node:net';
import { statSync, readFileSync } from 'node:fs';
import { loadOrCreateIdentity, verifyHex, nodekey } from '../../core/src/identity.js';
import { openStore } from '../../core/src/store.js';
import { MidAllocator, makeEnvelope, signEnvelope, verifyEnvelope, validateEnvelope, summaryForSession, toRoomText, TYPES } from '../../core/src/envelope.js';
import { chooseRoute, estimateEta, resolveDestination, backoffDelay, priorityOf, nextWindowMs, nearWindow, withinWindow } from '../../core/src/router.js';
import { isoTz, sleep } from '../../core/src/util.js';
import { loadConfig, ensureHome, makeLogger } from './config.js';
import { LinkManager } from './linkmanager.js';
import { Link } from './link.js';
import { Discovery } from './discovery.js';
import { RoomMirror } from './roommirror.js';
import { PayloadManager } from './payload.js';

/** starlingd 核心：发射器（outbox loop）、接收器（listener + inbound）、决策器（routing/dispatch）。 */
export class StarlingNode extends EventEmitter {
  #peersMtime = -1;
  constructor(cfg) {
    super(); this.cfg = cfg; this.log = makeLogger(cfg.logLevel);
    ensureHome(cfg);
    this.identity = loadOrCreateIdentity(cfg.home + '/keys');
    this.store = openStore(cfg.dbPath);
this.alloc = new MidAllocator(cfg.tz);
 { const seed = this.store.metaGet('mid.last'); if (typeof seed === 'number' && seed > this.alloc.last) this.alloc.last = seed; } // D-035：重启后 mid 逻辑钟从上次持久化位置续走，避免同秒重启产生重复 mid
    this.links = new LinkManager({ cfg, identity: this.identity, store: this.store, log: this.log });
    this.bindings = new Map(); this.pending = new Map(); this.rate = new Map(); this.adapters = new Map();
    this.started = false; this.timers = []; this.listening = null; this.custodyWaiters = new Map();
    this.attached = new WeakSet();
    this.discovery = null;
    this.mirror = cfg.room?.mirrorDir ? new RoomMirror({ dir: cfg.room.mirrorDir, machine: cfg.machine, verifyPubkey: (m) => this.#allowPubkey(m), log: this.log }) : null;
    this.payload = new PayloadManager({ node: this, cfg, store: this.store, log: this.log });
    this.links.on('up', (m, link) => { this.#attach(link); this.emit('link.up', m); this.#expediteFor(m); this.#flushSoon(m); });
  }
  get machine() { return this.cfg.machine; }
  get role() { return this.cfg.role; }
  card() {
    const c = this.cfg;
    return { machine: c.machine, nodekey: nodekey(this.identity.publicKeyHex), pubkey: this.identity.publicKeyHex, roles: [c.role], caps: ['sessions'].concat(c.relay.enabled ? ['relay'] : []), addresses: (c.publicAddresses || []).concat([`tcp://${c.publicHost || '127.0.0.1'}:${c.listen.port}`]), relay: c.relayClients || [], schedule: c.schedule || [], ts: isoTz(Date.now(), c.tz), seq: (this.store.metaGet('card.seq') || 0) + 1 };
  }
  async start() {
    if (this.started) return; this.started = true;
    this.#peersMtime = -1; if (!this.#reloadPeersIfChanged(true)) this.#loadPeers(); // 文件不存在/坏掉时沿用启动时 cfg.peers
    this.links.start();
    this.listening = net.createServer((socket) => this.#accept(socket).catch((e) => this.log('debug', 'accept failed', e.message)));
    await new Promise((res, rej) => { this.listening.once('error', rej); this.listening.listen(this.cfg.listen.port, this.cfg.listen.host, res); });
    this.log('info', 'listening', { host: this.cfg.listen.host, port: this.cfg.listen.port, machine: this.cfg.machine, role: this.cfg.role, relay: this.cfg.relay.enabled, nodekey: nodekey(this.identity.publicKeyHex) });
    this.store.eventPut('node.start', { machine: this.cfg.machine, relay: this.cfg.relay.enabled });
    this.timers.push(setInterval(() => this.#outboxTick().catch((e) => this.log('error', 'outbox tick', e.message)), 500));
    this.timers.push(setInterval(() => this.#housekeeping().catch((e) => this.log('error', 'housekeeping', e.message)), 10_000));
    this.timers.push(setInterval(() => this.#expire(), 60_000));
    for (const t of this.timers) t.unref();
    if (this.cfg.discovery?.enabled !== false) { this.discovery = new Discovery({ identity: this.identity, machine: this.cfg.machine, role: this.cfg.role, port: this.cfg.listen.port, caps: this.#caps(), intervalS: this.cfg.discovery?.intervalS || 10, log: this.log, interfaces: this.cfg.discovery?.interfaces || null, mcastIf: this.cfg.discovery?.mcastIf || null }); this.discovery.on('beacon', (info) => this.#onBeacon(info)); this.discovery.on('error', (e) => this.log('debug', 'discovery', e.message)); try { this.discovery.start(); } catch (e) { this.log('warn', 'discovery disabled', e.message); this.discovery = null; } }
    await this.#housekeeping();
    if (this.cfg.discovery?.scan?.length) { const run = () => this.#scanLan().catch((e) => this.log('warn', 'lan scan', e.message)); const t1 = setTimeout(run, 3000); t1.unref(); const t2 = setInterval(run, (this.cfg.discovery.scanIntervalS || 300) * 1000); t2.unref(); this.timers.push(t1, t2); }
  }
  async stop() {
    if (!this.started) return;
    for (const t of this.timers) clearInterval(t);
    if (this.discovery) { this.discovery.stop(); this.discovery = null; }
    this.links.closeAll();
    this.payload?.closeHandles?.(); // D-040
    if (this.listening) await new Promise((r) => this.listening.close(r));
    this.store.eventPut('node.stop', {}); this.store.close(); this.started = false;
  }
  #loadPeers() {
    for (const [machine, p] of Object.entries(this.cfg.peers || {})) this.store.peerUpsert({ machine, pubkey: p.pubkey, addresses: p.addresses, roles: p.roles, caps: p.caps, relay: p.relay, schedule: p.schedule, source: 'config' });
    this.store.peerUpsert({ machine: this.cfg.machine, pubkey: this.identity.publicKeyHex, roles: [this.cfg.role], addresses: this.card().addresses, caps: this.card().caps, schedule: this.cfg.schedule || [], source: 'self' });
  }
  #allowPubkey(machine) { if (machine === this.cfg.machine) return null; const p = this.cfg.peers?.[machine]; if (p?.pubkey) return p.pubkey; const peer = this.store.peerGet(machine); if (peer?.pubkey && peer.source === 'card') return peer.pubkey; return this.cfg.policy.unknownPeers === 'open' ? peer?.pubkey || null : null; }
  #nonceSeen(n) { if (!n) return false; if (!this.store.nonceAdd(n, Date.now())) return false; this.store.noncePurge(Date.now() - 700_000); return true; }
  async #accept(socket) {
    socket.setNoDelay(true);
    const link = await Link.accept({ socket, identity: this.identity, machine: this.cfg.machine, role: this.cfg.role, caps: this.#caps(), allowPubkey: (m) => this.#allowPubkey(m), log: this.log, nonceSeen: (n) => this.#nonceSeen(n) });
    this.#attach(link);
    this.links.adoptInbound(link);
  }
  #attach(link) { if (!link || this.attached.has(link)) return; this.attached.add(link); link.on('frame', (obj) => this.#onFrame(link, obj).catch((e) => this.log('error', 'frame handler', e.message))); if (link.rttMs == null) link.ping(3000).then((ms) => { link.rttMs = ms; }).catch(() => {}); }
  #caps() { return ['sessions'].concat(this.cfg.relay.enabled ? ['relay'] : []); }
  async #onFrame(link, obj) {
    if (obj.op === 'bundle') { await this.#onBundle(link, obj); return; }
    if (obj.op === 'custody' && obj.mid) { const w = this.custodyWaiters.get(obj.mid); if (w) w.resolve(obj); return; }
    if (obj.op === 'card_sync') { if (obj.card) this.#onCard(obj.card, link.remoteMachine); link.send({ op: 'card_sync', card: this.card() }); return; }
    if (obj.op === 'pull') { await this.payload.serve(link, obj); return; }
    if (obj.op === 'pull_ok' || obj.op === 'pull_err') { this.payload.onChunk(obj); return; }
  }
  /** 发送请求（本地 API）：构造信封→校验→签名→入发件箱。 */
  send(req, { session = null } = {}) {
    const type = req.type || 'note';
    if (!TYPES.includes(type)) throw new Error('BAD_TYPE:' + type);
    const dest = resolveDestination(req.to || ('role:' + (req.to_role || 'general')), this.store.peerAll());
    if (!dest.machines.length) throw new Error('NO_DESTINATION:' + req.to);
    const results = [];
    for (const to of dest.machines) {
      const env = signEnvelope(makeEnvelope({ from: this.cfg.machine, role: this.cfg.role, to, to_role: req.to_role || 'general', type, re: req.re, subject: req.subject, body: req.body, pointer: req.pointer, task: req.task, card: req.card, ttl_s: req.ttl_s }, this.alloc), this.identity); this.store.metaSet('mid.last', this.alloc.last);
      const issues = validateEnvelope(env);
      if (issues.length) throw new Error('INVALID:' + issues.join(','));
      const now = Date.now();
      const at = req.at ? Date.parse(req.at) : NaN;
      this.store.bundlePut({ id: env.mid, envelope: env, state: 'queued', to, type, priority: priorityOf(type) + (req.priority === 'high' ? -1 : 0), created_ts: now, updated_ts: now, next_try_ts: Number.isFinite(at) ? at : now, expires_ts: now + env.ttl_s * 1000, session, meta: { via: null } });
      this.store.eventPut('send', { mid: env.mid, to, type, bytes: Buffer.byteLength(JSON.stringify(env)) });
      results.push({ mid: env.mid, to, state: 'queued', eta: this.#etaFor(to, env) });
    }
    setImmediate(() => this.#outboxTick().catch(() => {}));
    return dest.machines.length === 1 ? results[0] : { fanout: results };
  }
  /** 发送并等待 ack 或 reply。 */
  /** 发送本机文件：复制进出站载荷区→生成指针→入发件箱（type 默认 data）。 */
  async sendFile(req, { session = null } = {}) {
    if (!req.file) throw new Error('NO_FILE');
    const prepared = await this.payload.prepareOutbound(req.file);
    return this.send({ ...req, file: undefined, type: req.type || 'data', pointer: prepared.pointer, subject: req.subject || ('文件：' + prepared.pointer.name) }, { session });
  }
  request(req, { waitS = 60, expect = 'ack', session = null } = {}) {
    const r = this.send(req, { session });
    if (r.fanout) return Promise.resolve({ mid: r.fanout.map((x) => x.mid), result: 'fanout' });
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.pending.delete(r.mid); resolve({ mid: r.mid, result: 'timeout', state: this.store.bundleGet(r.mid)?.state }); }, waitS * 1000);
      this.pending.set(r.mid, { expect, session, resolve: (v) => { clearTimeout(t); resolve(v); } });
    });
  }
  #etaFor(to, env) {
    const peer = this.#peerView(to);
    const cands = this.#candidates(to, peer);
    const best = chooseRoute(cands, { bytes: Buffer.byteLength(JSON.stringify(env)), priority: priorityOf(env.type) }, this.cfg.routing);
    return { route: best.kind, etaMs: best.etaMs, feasible: Boolean(best.kind) };
  }
  #peerView(machine) { const p = this.store.peerGet(machine); const l = this.links.up(machine); return { machine, peer: p, linkUp: Boolean(l), online: Boolean(l) || (p?.last_seen_ts && Date.now() - p.last_seen_ts < this.cfg.routing.recentMs), lastSeenMs: p?.last_seen_ts || 0, rttMs: l?.rttMs ?? p?.last_rtt_ms ?? undefined, schedule: p?.schedule || [] }; }
  #candidates(machine, v) {
    const c = [];
    if (this.links.up(machine) || (v.peer?.addresses || this.cfg.peers?.[machine]?.addresses || []).some((a) => a.startsWith('tcp://') || a.startsWith('ssh://'))) c.push({ kind: 'direct' });
    const relays = [...new Set([...(v.peer?.relay || []), ...(this.cfg.peers?.[machine]?.relay || []), ...(this.cfg.relayClients || [])])].filter((r) => r !== this.cfg.machine && r !== machine && (this.links.up(r) || this.cfg.peers?.[r]));
    if (relays.length) { const r = relays.find((x) => this.links.up(x)) || relays[0]; const rp = this.store.peerGet(r); const reachable = Boolean(this.links.up(r)) || Boolean(this.cfg.peers?.[r]?.addresses?.length || rp?.addresses?.length); c.push({ kind: 'relay', relay: r, relayUp: reachable, relayRttMs: this.links.up(r)?.rttMs || rp?.last_rtt_ms }); }
    // D-043：目的地无地址、也没人指名中继时，兜底用「已连上且节点卡声明 relay」的对端——汤圆 20:48 首发 fantuan 报 NO_DESTINATION 的场景。
    if (!c.length && this.cfg.policy?.fallbackRelay !== false) {
      const fb = this.store.peerAll().filter((p) => p.machine !== this.cfg.machine && p.machine !== machine && (p.caps || []).includes('relay') && this.links.up(p.machine));
      if (fb.length) { const r = fb.sort((a, b) => (a.last_rtt_ms ?? 1e9) - (b.last_rtt_ms ?? 1e9))[0]; c.push({ kind: 'relay', relay: r.machine, relayUp: true, relayRttMs: this.links.up(r.machine)?.rttMs || r.last_rtt_ms, fallbackRelay: true }); this.store.eventPut('route.fallback_relay', { to: machine, relay: r.machine }); }
    }
    if (this.cfg.room?.mirrorDir) c.push({ kind: 'room' });
    return c.map((x) => ({ ...x, ...estimateEta(x, v, Date.now(), this.cfg.routing) }));
  }
  async #outboxTick() {
    if (this.flushing) return; this.flushing = true;
    try {
      const now = Date.now();
      const due = this.store.bundleDue(now, this.cfg.limits.outboxBatch);
      const byMachine = new Map();
      for (const b of due) { if (b.state !== 'queued') continue; if (!byMachine.has(b.to_machine)) byMachine.set(b.to_machine, []); byMachine.get(b.to_machine).push(b); }
      await Promise.all([...byMachine].map(([m, rows]) => this.#drain(m, rows)));
    } finally { this.flushing = false; }
  }
  async #drain(machine, rows) {
    const v = this.#peerView(machine);
    const first = rows[0];
    const route = this.#chooseRouteFor(machine, v, first);
    if (!route.kind) { for (const b of rows) this.#retry(b, 'NO_ROUTE'); return; }
    if (route.kind === 'room') { for (const b of rows) this.#roomPut(b); return; }
    const viaMachine = route.kind === 'relay' ? route.ref.relay : machine;
    let link;
    try { link = await this.links.acquire(viaMachine, { reason: route.kind }); }
    catch (e) { for (const b of rows) this.#retry(b, e.message); return; }
    for (const b of rows) {
      const env = b.envelope;
      this.store.bundleUpdate(b.id, { state: 'sending', route: route.kind, attempts: b.attempts + 1 });
      const waiter = new Promise((res) => { const onDown = () => { clearTimeout(t); res({ accepted: false, error: 'LINK_DOWN', retryNow: Boolean(this.links.up(viaMachine) || this.links.up(machine)) }); }; const t = setTimeout(() => { link.off('down', onDown); res(null); }, 8000); link.once('down', onDown); this.custodyWaiters.set(env.mid, { resolve: (v) => { clearTimeout(t); link.off('down', onDown); res(v); } }); });
      try {
        link.send({ op: 'bundle', envelope: env, via: route.kind, final_to: machine });
        const c = await waiter;
        if (c && c.accepted !== false) {
          const cur = this.store.bundleGet(b.id);
          const alreadyThere = c.isNew === false && b.meta?.relayed;
          const terminal = env.type === 'ack' || env.type === 'card'; // ack/card 不需要再被确认：custody 即终态
          this.store.bundleUpdate(b.id, { state: cur?.state === 'acked' || cur?.state === 'done' ? cur.state : alreadyThere || terminal ? 'done' : 'custody', custody_by: link.remoteMachine, next_try_ts: 0, last_error: null, meta: { ...b.meta, via: link.remoteMachine, route: route.kind } });
          this.log('info', 'custody', { mid: env.mid, by: link.remoteMachine, route: route.kind });
          this.store.eventPut('custody', { mid: env.mid, by: link.remoteMachine, route: route.kind, ms: Date.now() - (b.created_ts || Date.now()) }); // D-039：custody 入账本，供对端/实验按 send→custody 计时
          this.emit('custody', env.mid, link.remoteMachine);
        } else this.#retry(b, c?.error || 'NO_CUSTODY', Boolean(c?.retryNow));
      } catch (e) { this.custodyWaiters.delete(env.mid); this.#retry(b, e.message); link.close('send_error'); break; }
    }
  }
  /** 多次直连/中继失败后（attempts≥3 且对端不在线）放弃快链路，改走房间镜像慢速链路（L2：失链重捕超时→换路）。 */
  #chooseRouteFor(machine, v, b) { let cands = this.#candidates(machine, v); if (b.attempts >= 3 && !v.linkUp && !v.online && cands.some((c) => c.kind === 'room')) cands = cands.filter((c) => c.kind === 'room'); return chooseRoute(cands, { bytes: Buffer.byteLength(JSON.stringify(b.envelope)), priority: b.priority, current: b.route }, this.cfg.routing); }
  /** 房间镜像慢速链路：信封落盘到同步文件夹，等下一次"接触"（同步）被对端扫描；回执经同一文件夹回来。 */
  #roomPut(b) {
    const env = b.envelope;
    try {
      const p = this.mirror.put(env, toRoomText(env));
      const cur = this.store.bundleGet(b.id);
      const terminal = env.type === 'ack' || env.type === 'card';
      this.store.bundleUpdate(b.id, { state: cur?.state === 'acked' || cur?.state === 'done' ? cur.state : terminal ? 'done' : 'custody', custody_by: 'room', route: 'room', attempts: b.attempts + 1, next_try_ts: 0, last_error: null, meta: { ...b.meta, via: 'room', file: p } });
      this.log('info', 'room.put', { mid: env.mid, to: env.to, file: p });
      this.store.eventPut('room.put', { mid: env.mid, to: env.to });
      this.emit('custody', env.mid, 'room');
    } catch (e) { this.#retry(b, 'ROOM_WRITE:' + e.message); }
  }
  #ingestRoom(env) { return this.#onBundle({ remoteMachine: 'room', send() {} }, { envelope: env }); }
  async #scanLan() {
    const d = this.cfg.discovery; if (!d?.scan?.length) return [];
    const found = await Discovery.scan({ subnets: d.scan, port: d.scanPort || this.cfg.listen.port, identity: this.identity, machine: this.cfg.machine, role: this.cfg.role, caps: this.#caps(), timeoutMs: d.scanTimeoutMs || 500, concurrency: d.scanConcurrency || 32, log: this.log, allowPubkey: (m) => this.#allowPubkey(m), onFound: (info) => this.#onBeacon(info) });
    if (found.length) this.log('info', 'lan scan', { found: found.map((f) => f.machine + '@' + f.address) });
    return found;
  }
  #onBeacon(info) {
    if (this.#allowPubkey(info.machine) === info.pubkey) {
      this.store.peerUpsert({ machine: info.machine, pubkey: info.pubkey, addresses: [info.address], roles: [info.role], caps: info.caps, source: 'lan' });
      this.store.eventPut('lan.beacon', { machine: info.machine, address: info.address, rttMs: info.rttMs });
      this.log('debug', 'lan beacon', { machine: info.machine, address: info.address });
      this.emit('lan.beacon', info);
    } else this.store.eventPut('lan.unknown', { machine: info.machine, address: info.address });
  }
  #retry(b, err, retryNow = false) {
    if (retryNow) { // 链路在对端重拨/替换时断开但同机已有新链路：立即重发，不计失败、不退避（D-033）
      this.store.bundleUpdate(b.id, { state: 'queued', last_error: String(err).slice(0, 200), next_try_ts: Date.now() });
      this.#flushSoon(b.to_machine); return;
    }
    const delay = backoffDelay(b.attempts);
    let next = Date.now() + delay;
    const sched = this.store.peerGet(b.to_machine)?.schedule || [];
    const win = nextWindowMs(sched, Date.now());
    if (win && !withinWindow(sched, Date.now()) && win > next && win - next < 3600_000) next = win;
    const attempts = b.attempts + 1;
    // 第 3 次失败后下一次尝试会改走房间镜像（#chooseRouteFor）：房间路径没有网络代价，不必再等 60 s 退避（D-031）
    if (attempts >= 3 && this.mirror && !this.links.up(b.to_machine)) next = Date.now() + 1000;
    this.store.bundleUpdate(b.id, { state: 'queued', attempts, last_error: String(err).slice(0, 200), next_try_ts: next });
    this.log('debug', 'retry', { mid: b.id, err: String(err), inS: Math.round((next - Date.now()) / 1000) });
  }
  async #flushSoon(machine) { await sleep(10); this.#outboxTick().catch(() => {}); }
  /** 链路重建（对端重拨/本端拨通）后，把该对端的退避等待作废、立即重发（L2 失链重捕：缓存上下文、预测性重连；D-034）。 */
  #expediteFor(machine) {
    const now = Date.now(); let n = 0;
    for (const b of this.store.bundleList({ state: 'queued', to: machine, limit: 500 })) if (b.next_try_ts > now) { this.store.bundleUpdate(b.id, { next_try_ts: now }); n++; }
    if (n) this.log('debug', 'outbox expedited', { machine, bundles: n });
  }
  #expire() { const now = Date.now(); for (const b of this.store.bundleList({ state: 'queued', limit: 500 })) if (b.expires_ts < now) this.store.bundleUpdate(b.id, { state: 'expired', last_error: 'TTL' }); }

  /** 入站 bundle：验签→入库→custody→分发（或中继）。 */
  async #onBundle(link, obj) {
    const env = obj.envelope;
    const reply = (o) => { try { link.send({ op: 'custody', mid: env?.mid, ...o }); } catch {} };
    if (!env || typeof env !== 'object') return reply({ accepted: false, error: 'BAD_ENVELOPE' });
    const pubkey = this.#allowPubkey(env.from);
    if (!pubkey) { this.store.eventPut('reject', { mid: env.mid, from: env.from, reason: 'UNKNOWN_PEER', via: link.remoteMachine }); return reply({ accepted: false, error: 'UNKNOWN_PEER' }); }
    const sig = verifyEnvelope(env, pubkey);
    if (!sig.ok) { this.store.eventPut('reject', { mid: env.mid, from: env.from, reason: sig.reason, via: link.remoteMachine }); return reply({ accepted: false, error: sig.reason }); }
    const issues = validateEnvelope(env);
    if (issues.length) { this.store.eventPut('reject', { mid: env.mid, from: env.from, reason: issues.join(','), via: link.remoteMachine }); return reply({ accepted: false, error: 'INVALID:' + issues[0] }); }
    const tsMs = Date.parse(env.ts);
    const skewLimit = link.remoteMachine === 'room' ? (env.ttl_s || 604800) * 1000 + 3600_000 : 3600_000 + 86400_000;
    if (!Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > skewLimit) return reply({ accepted: false, error: 'TS_SKEW' });
    if (env.type === 'card' && env.card) this.#onCard(env.card, env.from);
    const via = link.remoteMachine;
    if (env.to !== this.cfg.machine) {
      const allowed = this.cfg.relay.enabled && (!this.cfg.relay.relayFor?.length || this.cfg.relay.relayFor.includes(env.from));
      if (!allowed) { this.store.eventPut('reject', { mid: env.mid, from: env.from, to: env.to, reason: 'NO_RELAY', via }); return reply({ accepted: false, error: 'NO_RELAY' }); }
      const isNew = this.#relayPut(env, via);
      // 中继副本的终态：看到回程 ack（re=原 mid）经过，即端到端已确认
      if (env.type === 'ack' && env.re) { const copy = this.store.bundleGet(env.re); if (copy && copy.meta?.relayed) { this.store.bundleUpdate(env.re, { state: 'done', last_error: null }); this.store.eventPut('relay.ack_witnessed', { mid: env.re, by: env.from }); } }
      this.store.eventPut('relay.accept', { mid: env.mid, from: env.from, to: env.to, via, isNew });
      return reply({ accepted: true, relayed: true, isNew });
    }
    if (env.type === 'ack') { this.store.eventPut('inbox.ack', { mid: env.mid, from: env.from, via }); reply({ accepted: true }); this.#handleAck(env); return; }
    const inserted = this.store.inboxPut(env, env.to_role || 'general');
    this.store.eventPut('inbox.' + (inserted ? 'new' : 'dup'), { mid: env.mid, from: env.from, type: env.type, via, role: env.to_role });
    reply({ accepted: true, isNew: inserted });
    if (inserted) await this.#dispatch(env, via);
  }
  #relayPut(env, via) {
    const cur = this.store.bundleGet(env.mid);
    if (cur && cur.state !== 'done' && cur.state !== 'expired') return false;
    const now = Date.now();
    this.store.bundlePut({ id: env.mid, envelope: env, state: 'queued', to: env.to, type: env.type, priority: priorityOf(env.type), created_ts: now, updated_ts: now, next_try_ts: now, expires_ts: now + Math.max(60, Math.min(env.ttl_s, 86400)) * 1000, meta: { via, relayed: true } });
    setImmediate(() => this.#outboxTick().catch(() => {})); // 中继副本立即转发，不等 500 ms 轮询（D-030：每跳曾固定 +500 ms）
    return true;
  }
  #onCard(card, from) {
    if (!card || card.machine !== from) return;
    const senderPub = this.#allowPubkey(from);
    if (senderPub && card.pubkey && card.pubkey !== senderPub) { this.store.eventPut('card.rejected', { from, reason: 'PUBKEY_MISMATCH' }); return; }
    this.store.peerUpsert({ machine: card.machine, pubkey: card.pubkey || undefined, card, addresses: card.addresses, roles: card.roles, caps: card.caps, relay: card.relay, schedule: card.schedule, source: 'card' });
    this.store.peerSeen(card.machine, Date.now());
    this.store.eventPut('card.updated', { machine: card.machine, seq: card.seq });
    this.emit('card', card);
  }
  /** 决策器：入站分发。 */
  async #dispatch(env, via) {
    this.emit('inbound', env, via);
    if (env.type === 'data' && env.pointer) this.payload.schedulePull(env);
    if (env.type === 'ack') { this.#handleAck(env); return; }
    if (env.type === 'card') { this.store.inboxUpdate(env.mid, { state: 'delivered', delivered_to: 'card' }); return; }
    const pending = env.type === 'reply' ? this.pending.get(env.re) : null;
    if (pending && pending.expect === 'reply') { this.pending.delete(env.re); this.store.inboxUpdate(env.mid, { state: 'delivered', delivered_to: 'request:' + (pending.session || '-') }); pending.resolve({ mid: env.re, result: 'reply', reply: env }); this.#sendAck(env, via); return; }
    const binds = (this.bindings.get(env.to_role) || []).concat(this.bindings.get('*') || []);
    const pushable = binds.filter((b) => b.push);
    const wantsCreate = env.type === 'task';
    const creator = wantsCreate ? [...this.adapters.values()].find((a) => (a.caps || []).includes('sessions.create') && a.alive()) : null;
    const target = pushable[0] || (creator ? { adapter: creator } : null);
    if (target) {
      const rate = this.#rateOk(target.adapter.id || target.adapterId);
      if (rate) {
        target.adapter.send({ event: 'inbound', id: env.mid, envelope: summaryForSession(env), raw_type: env.type, session: target.sessionId || null, action: pushable[0] ? 'deliver' : 'create_session' });
        this.store.inboxUpdate(env.mid, { state: 'pushed', delivered_to: 'adapter:' + target.adapter.id });
        this.store.eventPut('dispatch.push', { mid: env.mid, adapter: target.adapter.id, role: env.to_role });
        return;
      }
      this.store.inboxUpdate(env.mid, { state: 'deferred', delivered_to: 'rate_limited' });
      this.store.eventPut('dispatch.deferred', { mid: env.mid, adapter: target.adapter.id });
      return;
    }
    this.store.eventPut('dispatch.pull', { mid: env.mid, role: env.to_role });
  }
  #rateOk(adapterId) { const now = Date.now(); const arr = (this.rate.get(adapterId) || []).filter((t) => now - t < 60_000); if (arr.length >= this.cfg.limits.ratePerMinute) { this.rate.set(adapterId, arr); return false; } arr.push(now); this.rate.set(adapterId, arr); return true; }
  #handleAck(env) {
    const b = this.store.bundleGet(env.re);
    if (b && ['custody', 'sending', 'queued'].includes(b.state)) { this.store.bundleUpdate(env.re, { state: b.meta?.relayed ? 'done' : 'acked', ack_by: env.from }); this.store.eventPut('ack', { mid: env.re, by: env.from }); this.emit('ack', env.re, env.from); }
    const p = this.pending.get(env.re);
    if (p && p.expect === 'ack') { this.pending.delete(env.re); p.resolve({ mid: env.re, result: 'ack', state: 'acked', by: env.from }); }
  }
  #sendAck(env, via) { try { this.send({ to: env.from, to_role: env.role, type: 'ack', re: env.mid }); } catch (e) { this.log('warn', 'sendAck failed', e.message); } }
  /** 适配器确认投递（API inbox.ack）→ 标记并回 ack 给源。 */
  confirmDelivered(id, deliveredTo, { sendAck = true } = {}) {
    const row = this.store.inboxGet(id); if (!row) return false;
    this.store.inboxUpdate(id, { state: 'delivered', delivered_to: deliveredTo || row.delivered_to || 'session' });
    if (sendAck && !row.acked) { this.store.inboxUpdate(id, { acked: 1 }); const env = row.envelope; if (env.type !== 'ack' && env.type !== 'card') this.#sendAck(env); }
 this.store.eventPut('inbox.delivered', { mid: id, to: deliveredTo || 'session' }); this.emit('delivered', id, deliveredTo); return true;
  }
  registerAdapter(adapter) { this.adapters.set(adapter.id, adapter); this.emit('adapter.up', adapter.id); }
  unregisterAdapter(adapter) { this.adapters.delete(adapter.id); for (const [k, arr] of this.bindings) { const n = arr.filter((b) => b.adapter !== adapter); if (n.length) this.bindings.set(k, n); else this.bindings.delete(k); } }
  bind({ role, adapter, sessionId = null, push = true }) { const arr = this.bindings.get(role) || []; const b = { adapter, sessionId, push }; const i = arr.findIndex((x) => x.adapter === adapter && x.sessionId === sessionId); if (i >= 0) arr[i] = b; else arr.push(b); this.bindings.set(role, arr); this.store.eventPut('bind', { role, adapter: adapter.id, sessionId, push }); return true; }
  status() {
    const peers = this.store.peerAll().map((p) => ({ machine: p.machine, roles: p.roles, caps: p.caps, link: Boolean(this.links.up(p.machine)), lastSeenAgoS: p.last_seen_ts ? Math.round((Date.now() - p.last_seen_ts) / 1000) : null, rttMs: this.links.up(p.machine)?.rttMs ?? p.last_rtt_ms, source: p.source, nextWindowInS: nextWindowMs(p.schedule, Date.now()) ? Math.round((nextWindowMs(p.schedule, Date.now()) - Date.now()) / 1000) : null }));
    return { machine: this.cfg.machine, role: this.cfg.role, nodekey: nodekey(this.identity.publicKeyHex), pubkey: this.identity.publicKeyHex, relay: this.cfg.relay.enabled, listen: this.cfg.listen, uptimeS: Math.round(process.uptime()), peers, links: this.links.status(), outbox: this.store.bundleCounts(), payload: this.store.payloadCounts(), inbox: this.store.inboxCounts(), bindings: [...this.bindings].map(([role, arr]) => ({ role, targets: arr.map((b) => ({ adapter: b.adapter.id, sessionId: b.sessionId, push: b.push })) })), adapters: [...this.adapters.values()].map((a) => ({ id: a.id, caps: a.caps || [] })), pending: this.pending.size, rssMb: Math.round(process.memoryUsage().rss / 1048576) };
  }
  /** 手动触发一次巡检（测试/CLI 用）。 */
  async sweep() { return this.#housekeeping(); }
  /** D-045：peers.json 热加载——CLI peers --add 改文件后不必重启（2026-12-30 饭团中继拒收 tangyuan 两信即因守护进程未重启）。 */
  #reloadPeersIfChanged(force = false) {
    const file = this.cfg.peersFile; if (!file) return false;
    let st; try { st = statSync(file); } catch { return false; }
    if (!force && st.mtimeMs === this.#peersMtime) return false;
    this.#peersMtime = st.mtimeMs;
    let parsed; try { parsed = JSON.parse(readFileSync(file, 'utf8') || '{}'); } catch (e) { this.log('warn', 'peers.json 解析失败，沿用旧表', { error: e.message }); return false; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { this.log('warn', 'peers.json 顶层须为对象，沿用旧表'); return false; }
    const before = new Set(Object.keys(this.cfg.peers || {}));
    this.cfg.peers = parsed;
    this.#loadPeers();
    const added = Object.keys(parsed).filter((m) => !before.has(m));
    this.store.eventPut('peers.reload', { count: Object.keys(parsed).length, added });
    this.log('info', 'peers reloaded', { count: Object.keys(parsed).length, added });
    return true;
  }
  async #housekeeping() {
    const now = Date.now();
    if (this.started && this.#reloadPeersIfChanged()) {
      // 新对端入表后，之前因 UNKNOWN_PEER／NO_DESTINATION 卡住的信件立即重试
      for (const b of this.store.bundleList({ state: 'queued', limit: 500 })) if (String(b.last_error || '').includes('UNKNOWN_PEER') || b.last_error === 'NO_DESTINATION') this.store.bundleUpdate(b.id, { next_try_ts: now });
    }
    this.store.noncePurge(now - 700_000);
    // D-042：限流 deferred 的入站信件，deferredRetryS 后回到 pending 再分发一次（原来没有自动路径，只能人工回放）。
    const retryAfter = (this.cfg.limits.deferredRetryS ?? 60) * 1000;
    for (const row of this.store.inboxList({ state: 'deferred', limit: 100 })) {
      if (now - (row.received_ts || 0) < retryAfter) continue;
      this.store.inboxUpdate(row.id, { state: 'pending', delivered_to: null, delivered_ts: null });
      this.store.eventPut('dispatch.retry', { mid: row.id });
      await this.#dispatch(row.envelope, 'retry');
    }
    for (const m of this.links.persistent) if (!this.links.up(m)) this.links.acquire(m, { reason: 'persistent' }).catch(() => {});
    // custody 超时只对「中继/房间代持」的副本改路（D-022）；目的地本人已持久收件则不再重发，等其会话 ack
    for (const b of this.store.bundleList({ state: 'custody', limit: 500 })) {
      const holder = b.custody_by || (b.meta && b.meta.relayer) || null;
      const relayed = holder && holder !== 'room' && holder !== b.to_machine;
      if (!relayed) continue;
      if (now - b.updated_ts > this.cfg.custodyTimeoutS * 1000) { const reroutes = ((b.meta && b.meta.reroutes) || 0) + 1; this.store.bundleUpdate(b.id, reroutes <= 3 ? { state: 'queued', next_try_ts: now, last_error: 'CUSTODY_TIMEOUT', meta: { ...(b.meta || {}), reroutes } } : { last_error: 'CUSTODY_TIMEOUT_REROUTE_EXHAUSTED' }); this.store.eventPut('custody.timeout', { mid: b.id, holder, reroutes }); }
    }
    this.payload.resume();
    if (this.mirror) {
      for (const env of this.mirror.scan((mid) => this.store.inboxGet(mid))) this.#ingestRoom(env);
    }
    for (const p of this.store.peerAll()) if (p.machine !== this.cfg.machine && p.schedule?.length && nearWindow(p.schedule, now, this.cfg.routing.preheatS) && (p.addresses?.length || this.cfg.peers?.[p.machine]?.addresses?.length)) this.links.acquire(p.machine, { reason: 'preheat' }).catch(() => {});
  }
}
