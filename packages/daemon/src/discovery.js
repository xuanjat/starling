import dgram from 'node:dgram';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { canonical } from '../../core/src/util.js';
import { signHex, verifyHex } from '../../core/src/identity.js';
import { FrameCodec } from '../../core/src/util.js';
import { makeEphemeral, makeHello, helloSignPayload } from '../../core/src/linkcrypto.js';
import { connectTcp, readFirstFrame } from './link.js';

export const GROUP = '239.255.77.77'; // 管理范围多播地址（LAN 内不跨路由）
export const PORT = 4821;
/** LAN 发现信标（类比激光链路的"信标/不确定锥扫描"）：周期广播签名公告，收到已知对端信标即把 tcp:// 地址写入 peers 表。零依赖：UDP 多播。 */
export class Discovery extends EventEmitter {
  constructor({ identity, machine, role, port, caps, intervalS = 10, log = () => {}, interfaces = null, mcastIf = null, beacon = true }) {
    super(); this.identity = identity; this.machine = machine; this.role = role; this.port = port; this.caps = caps; this.intervalS = intervalS; this.log = log; this.ifFilter = interfaces; this.mcastIf = mcastIf; this.added = []; this.beaconOn = beacon !== false;
    this.sock = null; this.timer = null; this.seen = new Map();
  }
  start() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock = sock;
    sock.on('message', (buf, rinfo) => this.#onMessage(buf, rinfo));
    sock.on('error', (e) => { this.log('debug', 'discovery error', e.message); this.emit('error', e); });
    sock.bind(PORT, () => {
      sock.setBroadcast(true); sock.setMulticastLoopback(true); sock.setMulticastTTL(4);
      // Linux 按接口（而非按地址）加入多播组：同一接口的第二个地址会 EADDRINUSE，故每接口只加一次
      for (const name of Object.keys(os.networkInterfaces())) {
        const it = os.networkInterfaces()[name].find((x) => x.family === 'IPv4' && !(this.ifFilter ? !this.ifFilter.includes(name) : x.internal));
        if (!it) continue;
        try { sock.addMembership(GROUP, it.address); this.added.push(it.address); } catch (e) { this.log('debug', 'membership', { if: name, error: e.message }); }
      }
      const mcIf = this.mcastIf || this.added[0]; if (mcIf) { try { sock.setMulticastInterface(mcIf); } catch (e) { this.log('debug', 'mcast if', e.message); } }
      this.#beacon(); this.timer = setInterval(() => this.#beacon(), this.intervalS * 1000); this.timer.unref();
    });
  }
  stop() { if (this.timer) clearInterval(this.timer); if (this.sock) this.sock.close(); this.sock = null; }
  beaconPayload(nowMs = Date.now()) {
    const core = { v: 1, machine: this.machine, role: this.role, port: this.port, caps: this.caps, ts: nowMs };
    return { ...core, idPub: this.identity.publicKeyHex, sig: signHex(this.identity, canonical(core)) };
  }
  #beacon() {
    if (!this.identity || !this.beaconOn) return;
    if (!this.sock) return;
    const msg = Buffer.from(JSON.stringify(this.beaconPayload()));
    try { this.sock.send(msg, 0, msg.length, PORT, GROUP); } catch (e) { this.log('debug', 'beacon send', e.message); }
  }
  #onMessage(buf, rinfo) {
    let b; try { b = JSON.parse(buf.toString('utf8')); } catch { return; }
    if (!b || b.v !== 1 || !b.machine || !b.idPub || !b.sig || typeof b.port !== 'number') return;
    if (b.machine === this.machine) return;
    const { idPub, sig, ...core } = b;
    if (!verifyHex(idPub, canonical(core), sig)) { this.log('debug', 'discovery bad sig', { from: rinfo.address, machine: b.machine }); return; }
    if (Math.abs(Date.now() - b.ts) > 300_000) return;
    const key = b.machine + ':' + rinfo.address;
    if ((this.seen.get(key) || 0) + 2000 > Date.now()) return;
    this.seen.set(key, Date.now());
    const info = { machine: b.machine, role: b.role, pubkey: idPub, address: 'tcp://' + rinfo.address + ':' + b.port, caps: b.caps || [], ts: b.ts };
    this.emit('beacon', info);
  }
  /** 主动扫描（多播被防火墙拦截时的兜底）：逐址发起真实握手探测，只认白名单内机器；不建链、探测完即断。条目 3 段＝/24 展开，4 段＝单机。 */
  static async scan({ subnets, port = 4820, identity, machine, role, caps = [], timeoutMs = 500, concurrency = 32, log = () => {}, allowPubkey = () => null, onFound = () => {} }) {
    const hosts = [];
    for (const s of subnets) { const p = s.split('.'); if (p.length === 3) { for (let i = 1; i <= 254; i++) hosts.push(s + '.' + i); } else if (p.length === 4) hosts.push(s); }
    let idx = 0; const found = [];
    const worker = async () => {
      while (idx < hosts.length) {
        const host = hosts[idx++]; const t0 = Date.now();
        const info = await Discovery.probe({ host, port, identity, machine, role, caps, timeoutMs }).catch(() => null);
        if (!info) continue;
        info.rttMs = Date.now() - t0; info.address = 'tcp://' + host + ':' + port;
        if (allowPubkey(info.machine) === info.pubkey) { found.push(info); onFound(info); } else log('debug', 'scan unknown machine', { machine: info.machine, address: info.address });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, hosts.length) }, worker));
    return found;
  }
  static probe({ host, port, identity, machine, role, caps = [], timeoutMs = 500 }) {
    return new Promise(async (res) => {
      let socket;
      const done = (v) => { try { socket?.destroy(); } catch {} res(v); };
      const timer = setTimeout(() => done(null), timeoutMs + 200);
      try {
        socket = await connectTcp('tcp://' + host + ':' + port, timeoutMs);
        socket.on('error', () => {}); socket.on('close', () => {});
        const eph = makeEphemeral();
        const hello = makeHello({ machine, role, identityPubHex: identity.publicKeyHex, ephKp: eph, caps }, (x) => signHex(identity, x));
        const codec = new FrameCodec(1 << 16);
        socket.write(codec.encode(canonical(hello)));
        const { first } = await readFirstFrame(socket, codec, timeoutMs);
        let ack; try { ack = JSON.parse(first.toString('utf8')); } catch { return done(null); }
        if (ack.op !== 'hello_ack' || !ack.idPub || !ack.sig || !ack.machine) return done(null);
        if (!verifyHex(ack.idPub, helloSignPayload(ack), ack.sig)) return done(null);
        clearTimeout(timer);
        return done({ machine: ack.machine, role: ack.role, pubkey: ack.idPub, caps: ack.caps || [] });
      } catch { return done(null); }
    });
  }
  /** 只监听不广播（discover 命令用）。 */
  static listen({ seconds, log, onBeacon, ifFilter }) {
    const d = new Discovery({ identity: null, machine: '__listen__', role: 'scan', port: 0, caps: [], log, interfaces: ifFilter, beacon: false });
    d.on('beacon', onBeacon); d.start();
    return new Promise((res) => setTimeout(() => { d.stop(); res([...d.seen.keys()]); }, seconds * 1000));
  }
}