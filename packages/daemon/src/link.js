import net from 'node:net';
import { EventEmitter } from 'node:events';
import { FrameCodec, canonical, sha256Buf } from '../../core/src/util.js';
import { makeEphemeral, exportPubHex, x25519Shared, makeHello, verifyHello, helloSignPayload, deriveKeys, Cipher, PROTO } from '../../core/src/linkcrypto.js';
import { signHex, verifyHex } from '../../core/src/identity.js';

/** 一条已认证加密链路。线协议：握手期两帧明文 JSON；之后全部为 AEAD 帧（ChaCha20-Poly1305）。 */
export class Link extends EventEmitter {
  constructor({ socket, machine, remoteMachine, remoteRole, remoteCaps, tx, rx, rttMs = null, log = () => {}, initiator = false, preroll = [] }) {
    super();
    this.socket = socket; this.machine = machine; this.remoteMachine = remoteMachine; this.remoteRole = remoteRole; this.remoteCaps = remoteCaps || [];
    this.tx = new Cipher(tx); this.rx = new Cipher(rx); this.rttMs = rttMs; this.log = log; this.initiator = initiator;
    this.state = 'up'; this.upSince = Date.now(); this.lastPongMs = Date.now(); this.bytesIn = 0; this.bytesOut = 0; this.framesIn = 0; this.framesOut = 0;
    this.codec = new FrameCodec(1 << 20); this.pendingPings = new Map(); this.pingId = 0;
    this.ready = false; this.preFrames = []; // activate() 前收到的业务帧先缓存：此时上层尚未在 'up' 后挂 'frame' 监听（D-032）
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    const down = (why) => this.#down(why);
    socket.on('error', (e) => down('socket_error:' + e.code));
    socket.on('close', () => down('socket_close'));
    socket.on('end', () => down('socket_end'));
    for (const f of preroll) this.#handleFrame(f);
  }
  #handleFrame(f) {
    let obj; try { obj = JSON.parse(this.rx.open(f).toString('utf8')); } catch (e) { if (process.env.STARLING_TRACE_DOWN) this.log('debug', 'bad_frame.raw', { hex: f.toString('hex').slice(0, 48) }); return this.#down('bad_frame:' + e.message); }
    this.framesIn++;
    if (obj.op === 'ping') { this.send({ op: 'pong', id: obj.id }); return; }
    if (obj.op === 'pong') { const p = this.pendingPings.get(obj.id); if (p) { this.pendingPings.delete(obj.id); this.lastPongMs = Date.now(); this.rttMs = Date.now() - p.ts; p.resolve(this.rttMs); } return; }
    if (!this.ready) { this.preFrames.push(obj); return; }
    this.emit('frame', obj, this);
  }
  /** 标记链路可交付：缓存帧在下一个 macrotask 重放（届时 LinkManager 已 emit 'up'、上层已挂监听）。 */
  activate() {
    if (this.ready) return; this.ready = true;
    setImmediate(() => { const fs = this.preFrames; this.preFrames = []; for (const f of fs) { if (this.state !== 'up') break; this.emit('frame', f, this); } });
  }
  #onData(chunk) {
    this.bytesIn += chunk.length;
    let frames; try { frames = this.codec.push(chunk); } catch (e) { return this.#down(e.message); }
    for (const f of frames) { if (this.state !== 'up') break; this.#handleFrame(f); }
  }
  send(obj) {
    if (this.state !== 'up') throw new Error('LINK_DOWN');
    const buf = this.tx.seal(Buffer.from(JSON.stringify(obj), 'utf8'));
    this.bytesOut += buf.length; this.framesOut++;
    this.socket.write(this.codec.encode(buf));
  }
  ping(timeoutMs = 5000) {
    if (this.state !== 'up') return Promise.reject(new Error('LINK_DOWN'));
    const id = ++this.pingId;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pendingPings.delete(id); reject(new Error('PING_TIMEOUT')); }, timeoutMs);
      this.pendingPings.set(id, { resolve: (ms) => { clearTimeout(t); resolve(ms); }, ts: Date.now() });
      try { this.send({ op: 'ping', id }); } catch (e) { clearTimeout(t); reject(e); }
    });
  }
  #down(why) { if (this.state === 'down') return; this.state = 'down'; if (process.env.STARLING_TRACE_DOWN) this.log('debug', 'link.down.trace', { why, initiator: this.initiator, stack: new Error().stack.split('\n').slice(2, 7).join(' | ') }); try { this.socket.destroy(); } catch {} this.emit('down', why, this); }
  close(why = 'closed') { this.#down(why); }

  /** 主动建链。address: tcp://host:port。expect: {machine, pubkey} */
  static async dial({ address, identity, machine, role, caps, expect, timeoutMs = 4000, log = () => {}, nonceSeen }) {
    const socket = await connectTcp(address, timeoutMs);
    const eph = makeEphemeral();
    const hello = makeHello({ machine, role, identityPubHex: identity.publicKeyHex, ephKp: eph, caps }, (d) => signHex(identity, d));
    const codec = new FrameCodec(1 << 16);
    socket.write(codec.encode(canonical(hello)));
    const { first: ackFrame, rest: preroll } = await readFirstFrame(socket, codec, timeoutMs);
    let ack; try { ack = JSON.parse(ackFrame.toString('utf8')); } catch { throw new Error('BAD_HELLO_ACK'); }
    if (ack.op !== 'hello_ack') { socket.destroy(); throw new Error('HANDSHAKE_REJECTED:' + (ack.error || ack.op)); }
    const err = verifyHello(ack, expect?.pubkey || null);
    if (err) { socket.destroy(); throw new Error('HANDSHAKE_' + err); }
    if (ack.machine !== expect?.machine) { socket.destroy(); throw new Error('HANDSHAKE_MACHINE_MISMATCH'); }
    if (!verifyHex(expect.pubkey, helloSignPayload(ack), ack.sig)) { socket.destroy(); throw new Error('HANDSHAKE_BAD_SIG'); }
    if (nonceSeen && !nonceSeen(ack.nonce)) { socket.destroy(); throw new Error('HANDSHAKE_REPLAY'); }
    const shared = x25519Shared(eph, ack.ephPub);
    const keys = deriveKeys(hello, ack, shared);
    socket.removeAllListeners('error');
    const link = new Link({ socket, machine, remoteMachine: ack.machine, remoteRole: ack.role, remoteCaps: ack.caps, tx: keys.c2s, rx: keys.s2c, log, initiator: true, preroll });
    link.rttMs = await link.ping(timeoutMs).catch(() => null);
    link.activate();
    return link;
  }
  /** 被动接受。allowPubkey(machine) → hex | null */
  static async accept({ socket, identity, machine, role, caps, allowPubkey, log = () => {}, nonceSeen, timeoutMs = 5000 }) {
    const codec = new FrameCodec(1 << 16);
    const { first: helloFrame, rest: preroll } = await readFirstFrame(socket, codec, timeoutMs);
    let hello; try { hello = JSON.parse(helloFrame.toString('utf8')); } catch { socket.destroy(); throw new Error('BAD_HELLO'); }
    const reject = (error) => { try { socket.write(codec.encode(canonical({ op: 'reject', error }))); } catch {} socket.destroy(); throw new Error('REJECT:' + error); };
    const pubkey = allowPubkey(hello.machine);
    const err = verifyHello(hello, pubkey);
    if (err) return reject(err);
    if (!verifyHex(pubkey, helloSignPayload(hello), hello.sig)) return reject('BAD_SIG');
    if (nonceSeen && !nonceSeen(hello.nonce)) return reject('REPLAY');
    const eph = makeEphemeral();
    const ack = makeHello({ op: 'hello_ack', machine, role, identityPubHex: identity.publicKeyHex, ephKp: eph, caps }, (d) => signHex(identity, d));
    socket.write(codec.encode(canonical(ack)));
    const shared = x25519Shared(eph, hello.ephPub);
    const keys = deriveKeys(hello, ack, shared);
    socket.removeAllListeners('error');
    const link = new Link({ socket, machine, remoteMachine: hello.machine, remoteRole: hello.role, remoteCaps: hello.caps, tx: keys.s2c, rx: keys.c2s, log, initiator: false, preroll });
    link.activate();
    return link;
  }
}
// D-038: IPv6 literal must be bracketed, scope id allowed: tcp://[fe80::c225:a5ff:fecb:265d%enp2s0]:4820
export function parseAddress(address) {
  let m = /^(tcp|ssh):\/\/(\[[^\]]+\]):(\d+)$/.exec(address);
  if (m) return { proto: m[1], host: m[2].slice(1, -1), port: Number(m[3]), v6: true };
  m = /^(tcp|ssh):\/\/([^:/\[\]]+):(\d+)$/.exec(address);
  if (!m) throw new Error('BAD_ADDRESS:' + address);
  return { proto: m[1], host: m[2], port: Number(m[3]) };
}
export function connectTcp(address, timeoutMs) {
  const { host, port } = parseAddress(address);
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); reject(new Error('CONNECT_TIMEOUT')); }, timeoutMs);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(new Error('CONNECT_' + e.code)); });
  });
}
/** 读握手期第一帧；同批到达的后续（已加密）帧原样带回，交给 Link 预滚处理，不得丢弃。 */
export function readFirstFrame(socket, codec, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); socket.destroy(); reject(new Error('HANDSHAKE_TIMEOUT')); }, timeoutMs);
    const onData = (chunk) => { const f = codec.push(chunk); if (f.length) { cleanup(); resolve({ first: Buffer.from(f[0]), rest: f.slice(1).map((x) => Buffer.from(x)) }); } };
    const onErr = (e) => { cleanup(); reject(new Error('HANDSHAKE_' + e.code)); };
    function cleanup() { clearTimeout(t); socket.off('data', onData); socket.off('error', onErr); }
    socket.on('data', onData); socket.on('error', onErr);
  });
}