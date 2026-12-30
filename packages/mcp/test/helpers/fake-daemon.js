import net from 'node:net';
import { EventEmitter } from 'node:events';

/** 最小假 starlingd：JSON 行协议（{id,method,params} → {id,ok,result|error}），实现 status/ping/send/request/inbox.list/inbox.ack。
 * 记录全部 calls；每次响应前先推一条 inbound 事件（其 id 故意等于本次 JSON-RPC id）以考验客户端按 event 优先判别。 */
export const DEFAULT_PEERS = [
  { machine: 'tangyuan', roles: ['room'], caps: ['sessions'] },
  { machine: 'yuntun', roles: ['relay'], caps: ['sessions', 'relay'] },
  { machine: 'mixian', roles: ['lead'], caps: ['sessions', 'relay'] },
];
const SIG = 'ab'.repeat(64);
export function envelope(over = {}) {
  return { v: 1, mid: 'tangyuan-room-20261229T210001', from: 'tangyuan', role: 'room', to: 'nuomi', to_role: 'general', ts: '2026-12-29T21:00:01+08:00', type: 'note', subject: 'T4 直连', body: 'hello over loopback', ttl_s: 604800, hop: ['tangyuan'], sig: SIG, ...over };
}
function seedInbox() {
  return [
    { id: 'tangyuan-room-20261229T210001', state: 'pending', role: 'general', received_ts: 1767003601000, delivered_to: null, envelope: envelope() },
    { id: 'yuntun-relay-20261229T210002', state: 'pending', role: 'general', received_ts: 1767003602000, delivered_to: null, envelope: envelope({ mid: 'yuntun-relay-20261229T210002', from: 'yuntun', role: 'relay', type: 'task', subject: undefined, body: undefined, task: { title: '整理手册', priority: 'high', reply_by: '2026-12-30T09:00:00+08:00', prompt: '把卷1新条目合并' } }) },
    { id: 'mixian-lead-20261229T210003', state: 'pending', role: 'tasks', received_ts: 1767003603000, delivered_to: null, envelope: envelope({ mid: 'mixian-lead-20261229T210003', from: 'mixian', role: 'lead', to_role: 'tasks', type: 'task', subject: undefined, body: undefined, task: { title: '跑基准', prompt: 'npm test' } }) },
    { id: 'tangyuan-room-20261229T210004', state: 'delivered', role: 'general', received_ts: 1767003604000, delivered_to: 'session:s1', envelope: envelope({ mid: 'tangyuan-room-20261229T210004', body: 'done' }) },
  ];
}
/** 与 core/router.js resolveDestination 同规则：machine | role:R（取最近一台）| cap:C（至多3台）。 */
export function resolveDestination(to, peers) {
  let m;
  if ((m = /^role:(.+)$/.exec(to))) { const hits = peers.filter((p) => p.roles.includes(m[1])); return hits.length ? [hits[0].machine] : null; }
  if ((m = /^cap:(.+)$/.exec(to))) { const hits = peers.filter((p) => p.caps.includes(m[1])).slice(0, 3); return hits.length ? hits.map((p) => p.machine) : null; }
  return [to];
}

export async function startFakeDaemon({ path, port, machine = 'nuomi', role = 'lead', peers = DEFAULT_PEERS, greet = true } = {}) {
  const state = { calls: [], inbox: seedInbox(), sockets: new Set(), seq: 0, pushes: 0, greetings: 0 };
  const emitter = new EventEmitter();
  const timers = new Set();
  const mid = () => machine + '-' + role + '-20261229T21' + String(1500 + ++state.seq).padStart(4, '0');
  const push = (obj, socket) => {
    state.pushes++;
    const line = JSON.stringify(obj) + '\n';
    for (const s of socket ? [socket] : [...state.sockets]) if (s.writable) s.write(line);
    emitter.emit('push', obj);
  };
  const server = net.createServer((socket) => {
    state.sockets.add(socket);
    socket.setNoDelay(true);
    if (greet) { state.greetings++; push({ event: 'link.up', args: ['tangyuan'] }, socket); }
    let buf = '';
    socket.on('data', (chunk) => { buf += chunk.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let msg; try { msg = JSON.parse(line); } catch { continue; } handle(msg, socket); } });
    socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise((res, rej) => { server.once('error', rej); if (port != null) server.listen(port, '127.0.0.1', res); else server.listen(path, res); });
  const address = port != null ? 'tcp://127.0.0.1:' + server.address().port : path;
  function sendOf(params) {
    const type = params.type || 'note';
    if (!['ask', 'reply', 'note', 'data', 'task'].includes(type)) return { error: 'BAD_TYPE:' + type };
    const machines = resolveDestination(String(params.to || 'role:general'), peers);
    if (!machines || !machines.length) return { error: 'NO_DESTINATION:' + params.to, code: 'NO_DESTINATION' };
    const sent = machines.map((to) => ({ mid: mid(), to, state: 'queued', eta: { route: 'direct', etaMs: 12, feasible: true } }));
    return { fanout: sent.length > 1, sent, result: sent.length === 1 ? sent[0] : { fanout: sent } };
  }
  function statusOf() {
    return { machine, role, nodekey: 'nk-' + machine, pubkey: 'pk-' + machine, relay: false, listen: { host: '127.0.0.1', port: 4820 }, uptimeS: 7,
      peers: peers.map((p, i) => ({ machine: p.machine, roles: p.roles, caps: p.caps, link: i === 0, lastSeenAgoS: i === 0 ? 0 : 120, rttMs: i === 0 ? 12 : null, source: 'config', nextWindowInS: null })),
      links: [{ machine: 'tangyuan', up: true, rttMs: 12 }], outbox: { queued: 0, acked: 2 }, inbox: { pending: 3, delivered: 1 }, bindings: [], adapters: [{ id: 'ad-1', caps: [] }], pending: 0, rssMb: 42 };
  }
  function handle(msg, socket) {
    const { id, method, params = {} } = msg;
    state.calls.push({ method, params, id });
    const reply = (result) => socket.write(JSON.stringify({ id, ok: true, result }) + '\n');
    const fail = (error, code) => socket.write(JSON.stringify({ id, ok: false, error, code }) + '\n');
    push({ event: 'inbound', id, envelope: envelope({ mid: 'tangyuan-room-20261229T219900', to_role: params.to_role || 'general' }), raw_type: params.type || 'note', session: null, action: 'deliver' }, socket);
    switch (method) {
      case 'status': return reply(statusOf());
      case 'ping': return reply({ pong: true, machine });
      case 'send': { const r = sendOf(params); return r.error ? fail(r.error, r.code) : reply(r.result); }
      case 'request': {
        const r = sendOf(params);
        if (r.error) return fail(r.error, r.code);
        if (r.fanout) return reply({ mid: r.sent.map((x) => x.mid), result: 'fanout' });
        const m = r.sent[0].mid;
        const waitS = Math.min(Number(params.wait_s) || 60, 300);
        const expect = params.expect === 'reply' ? 'reply' : 'ack';
        const delay = params.body === 'TIMEOUT' ? waitS * 1000 : 20;
        const t = setTimeout(() => { timers.delete(t); if (!socket.writable) return;
          if (params.body === 'TIMEOUT') return reply({ mid: m, result: 'timeout', state: 'queued' });
          if (expect === 'reply') return reply({ mid: m, result: 'reply', reply: envelope({ mid: 'tangyuan-room-20261229T219901', to_role: role, type: 'reply', re: m, subject: 'Re: T5 问题', body: '4' }) });
          reply({ mid: m, result: 'ack', by: 'tangyuan' });
        }, delay);
        timers.add(t);
        return;
      }
      case 'inbox.list': {
        const rows = state.inbox.filter((r) => (!params.role || r.role === params.role) && (!params.state || r.state === params.state)).slice(0, Math.min(Number(params.limit) || 20, 200));
        return reply(rows);
      }
      case 'inbox.ack': {
        const row = state.inbox.find((r) => r.id === String(params.id));
        if (!row) return reply({ ok: false });
        row.state = 'delivered'; row.delivered_to = params.delivered_to || 'session';
        return reply({ ok: true });
      }
      case '__disconnect': socket.destroy(); return;
      case 'bad_json': socket.write('{not json\n'); return reply({ ok: true });
      default: return fail('UNKNOWN_METHOD:' + method, 'UNKNOWN_METHOD');
    }
  }
  return {
    address, path: address, machine, role, peers, state, emitter, push,
    close: () => new Promise((r) => { for (const t of timers) clearTimeout(t); for (const s of state.sockets) s.destroy(); server.close(r); }),
  };
}
