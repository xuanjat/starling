import net from 'node:net';
import { chmodSync, rmSync } from 'node:fs';
import { randomHex } from '../../core/src/util.js';

/** 本地 API：unix socket（或 127.0.0.1:4819）JSON 行；每条连接即一个适配器。 */
export class ApiServer {
  constructor(node, cfg, log) { this.node = node; this.cfg = cfg; this.log = log; this.server = null; this.adapters = new Set(); this.seq = 0; }
  async start() {
    this.server = net.createServer((socket) => this.#onConnection(socket));
    const path = this.cfg.socketPath;
    if (path.startsWith('tcp://')) { const [, hp] = path.split('://'); const [host, port] = hp.split(':'); await new Promise((res, rej) => { this.server.once('error', rej); this.server.listen(Number(port), host, res); }); }
    else { try { rmSync(path); } catch {} await new Promise((res, rej) => { this.server.once('error', rej); this.server.listen(path, res); }); try { chmodSync(path, 0o600); } catch {} }
    for (const ev of ['link.up', 'ack', 'custody', 'delivered', 'card', 'payload.ready', 'payload.failed']) this.node.on(ev, (...a) => this.broadcast({ event: ev, args: a.map((x) => (x && typeof x === 'object' ? (x.mid || x.machine || x) : x)) }));
    this.node.links.on('down', (m, why) => this.broadcast({ event: 'link.down', machine: m, why }));
    this.log('info', 'api listening', { path });
    return path;
  }
  async stop() { for (const a of this.adapters) { try { a.socket.destroy(); } catch {} } if (this.server) await new Promise((r) => this.server.close(r)); }
  #onConnection(socket) {
    socket.setNoDelay(true);
    const adapter = { id: 'ad-' + randomHex(4), socket, caps: [], connectedAt: Date.now(), alive: () => socket.writable, send: (obj) => { if (socket.writable) socket.write(JSON.stringify(obj) + '\n'); } };
    this.adapters.add(adapter); this.node.registerAdapter(adapter);
    let buf = '';
    socket.on('data', (chunk) => { buf += chunk.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) this.#handle(adapter, line); } });
    const gone = () => { this.adapters.delete(adapter); this.node.unregisterAdapter(adapter); };
    socket.on('close', gone); socket.on('error', gone);
  }
  broadcast(obj) { for (const a of this.adapters) a.send(obj); }
  async #handle(adapter, line) {
    let msg; try { msg = JSON.parse(line); } catch { return adapter.send({ ok: false, error: 'BAD_JSON' }); }
    const { id, method, params = {} } = msg;
    try { const result = await this.#call(adapter, method, params); adapter.send({ id, ok: true, result }); }
    catch (e) { adapter.send({ id, ok: false, error: e.message, code: e.code }); }
  }
  async #call(adapter, method, p) {
    const n = this.node;
    switch (method) {
      case 'status': return n.status();
      case 'send': return p.file ? await n.sendFile(p, { session: p.session }) : n.send(p, { session: p.session });
      case 'request': { if (p.file) { const prepared = await n.payload.prepareOutbound(p.file); p = { ...p, file: undefined, type: p.type || 'data', pointer: prepared.pointer }; } return n.request(p, { waitS: Math.min(Number(p.wait_s) || 60, 300), expect: p.expect === 'reply' ? 'reply' : 'ack', session: p.session }); }
      case 'inbox.list': return n.store.inboxList({ role: p.role, state: p.state, limit: Math.min(Number(p.limit) || 20, 200) }).map((r) => ({ id: r.id, state: r.state, role: r.role, received_ts: r.received_ts, delivered_to: r.delivered_to, envelope: r.envelope, payload: r.envelope?.pointer ? (n.store.payloadByMid(r.id) || n.store.payloadGet(r.envelope.pointer.sha256) || null) : null }));
      case 'inbox.ack': return { ok: n.confirmDelivered(String(p.id), p.delivered_to || null, { sendAck: p.ack !== false }) };
      case 'payload.list': return n.store.payloadList({ state: p.state || null, limit: Math.min(Number(p.limit) || 50, 500) });
      case 'payload.pull': { const row = n.store.inboxGet(String(p.id || p.mid)); if (!row?.envelope?.pointer) throw new Error('NO_POINTER'); return await n.payload.pull(row.envelope); }
      case 'session.created': return { ok: n.confirmDelivered(String(p.task_id || p.id), 'session:' + p.sessionId) };
      case 'bind': { if (Array.isArray(p.caps)) adapter.caps = p.caps; return { ok: n.bind({ role: p.role || 'general', adapter, sessionId: p.sessionId || null, push: p.push !== false }) }; }
      case 'adapter.caps': adapter.caps = Array.isArray(p.caps) ? p.caps : []; return { ok: true, id: adapter.id };
      case 'unbind': { for (const [role, arr] of n.bindings) { const rest = arr.filter((b) => b.adapter !== adapter); if (rest.length) n.bindings.set(role, rest); else n.bindings.delete(role); } return { ok: true }; }
      case 'peers': return n.store.peerAll();
      case 'card.publish': {
        const card = n.card(); n.store.metaSet('card.seq', card.seq);
        const targets = p.to && p.to !== 'all' ? [p.to] : n.store.peerAll().map((x) => x.machine).filter((m) => m !== n.cfg.machine);
        return { card, sent: targets.map((to) => n.send({ to, to_role: '*', type: 'card', card })) };
      }
      case 'link.open': { const l = await n.links.acquire(p.machine, { reason: 'api' }); l.send({ op: 'card_sync', card: n.card() }); return { ok: true, rttMs: l.rttMs }; }
      case 'link.close': n.links.release(p.machine, 'api'); return { ok: true };
      case 'queue.list': return n.store.bundleList({ state: p.state, to: p.to, limit: Math.min(Number(p.limit) || 50, 500) }).map((r) => ({ id: r.id, mid: r.envelope?.mid, to: r.envelope?.to || r.to_machine, to_role: r.envelope?.to_role, type: r.type, subject: r.envelope?.subject, state: r.state, attempts: r.attempts, route: r.route, next_try_ts: r.next_try_ts, last_error: r.last_error, created_ts: r.created_ts, custody_by: r.custody_by, ack_by: r.ack_by }));
      case 'events.tail': return n.store.eventTail(Math.min(Number(p.limit) || 50, 500));
      case 'ping': return { pong: true, machine: n.cfg.machine };
      default: { const e = new Error('UNKNOWN_METHOD:' + method); e.code = 'UNKNOWN_METHOD'; throw e; }
    }
  }
}
