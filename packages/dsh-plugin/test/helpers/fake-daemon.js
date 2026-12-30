/**
 * 假 starlingd：用 net.createServer 走与 packages/daemon/src/api.js 相同的 JSON 行协议，
 * 形状按真实守护进程复刻（bind／adapter.caps／send／request／inbox.*／session.created／status／ping／unbind）。
 * 只服务测试，不依赖 packages/core。
 */
import net from 'node:net';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TYPES = ['ask', 'reply', 'note', 'data', 'ack', 'task', 'card'];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startFakeDaemon(opts = {}) {
  const dir = opts.dir || mkdtempSync(join(tmpdir(), 'starling-fake-'));
  const socketPath = opts.socketPath || join(dir, 'fake.sock');
  const state = {
    machine: opts.machine || 'alpha',
    role: 'general',
    peers: opts.peers || [{ machine: 'beta', roles: ['general', 'researcher'], caps: ['sessions.deliver'], link: true, rttMs: 12, lastSeenAgoS: 0 }],
    requests: [],         // 收到的全部请求 {id,method,params}
    pushes: [],           // 推送给客户端的全部对象
    inbox: [],            // 收件箱 [{id,state,role,received_ts,delivered_to,envelope}]
    bindings: [],         // [{adapter,role,sessionId,push,caps?}]
    adapters: [],         // [{id,caps}]
    requestResult: opts.requestResult || 'ack',   // 'ack' | 'reply' | 'timeout'
    requestDelayMs: opts.requestDelayMs || 0,
    respondDelayMs: {},   // method → 延迟毫秒（制造超时）
    dropOnMethod: null,   // 命中该方法时直接断开连接（制造 DISCONNECTED）
    connections: [],
    midCounter: 0,
  };

  const methods = {
    ping: () => ({ pong: true, machine: state.machine }),
    status: () => ({
      machine: state.machine, role: state.role, nodekey: 'nk-alpha', pubkey: 'pk-alpha', relay: null, listen: socketPath, uptimeS: 42,
      peers: state.peers, links: { beta: 'up' }, outbox: { queued: 2 }, inbox: countBy(state.inbox, 'state'),
      bindings: groupBindings(), adapters: state.adapters, pending: 1, rssMb: 30,
    }),
    peers: () => state.peers,
    send: (p) => {
      const targets = resolveTargets(p);
      if (!targets.length) throw new Error('NO_DESTINATION:' + (p.to || p.to_role || '?'));
      const one = (t) => ({ mid: nextMid(), to: t, state: 'queued', eta: { route: 'direct', etaMs: 1500, feasible: true } });
      return targets.length > 1 ? { fanout: targets.map(one) } : one(targets[0]);
    },
    request: async (p) => {
      const targets = resolveTargets(p);
      if (!targets.length) throw new Error('NO_DESTINATION:' + (p.to || p.to_role || '?'));
      await sleep(state.requestDelayMs);
      const mid = nextMid();
      if (state.requestResult === 'timeout') return { mid, result: 'timeout', state: 'queued' };
      if (state.requestResult === 'reply') {
        return { mid, result: 'reply', reply: { mid: nextMid(), from: targets[0], to: state.machine, type: 'reply', re: mid, subject: 'Re: ' + (p.subject || ''), body: 'done', ts: '2026-12-29T12:00:00Z' } };
      }
      return { mid, result: 'ack', by: targets[0] };
    },
    'inbox.list': (p = {}) => {
      const rows = state.inbox.filter((r) => (!p.role || r.role === p.role) && (!p.state || r.state === p.state));
      return rows.slice(-Math.min(Number(p.limit) || 20, 200)).reverse().map((r) => ({ ...r }));
    },
    'inbox.ack': (p) => {
      const row = state.inbox.find((r) => r.id === p.id);
      if (!row) throw new Error('NOT_FOUND:' + p.id);
      row.state = 'delivered'; row.delivered_to = p.delivered_to || null;
      return { ok: true };
    },
    'session.created': (p) => {
      const row = state.inbox.find((r) => r.id === (p.task_id || p.id));
      if (row) { row.state = 'delivered'; row.delivered_to = 'session:' + p.sessionId; }
      return { ok: true };
    },
    bind: (p, cur) => {
      state.bindings = state.bindings.filter((b) => !(b.adapter === cur.id && b.role === (p.role || 'general')));
      state.bindings.push({ adapter: cur.id, role: p.role || 'general', sessionId: p.sessionId || null, push: p.push !== false, ...(p.caps ? { caps: p.caps } : {}) });
      return { ok: true };
    },
    'adapter.caps': (p, cur) => {
      cur.caps = p.caps || [];
      const a = state.adapters.find((x) => x.id === cur.id);
      if (a) a.caps = cur.caps; else state.adapters.push({ id: cur.id, caps: cur.caps });
      return { ok: true, id: cur.id };
    },
    unbind: (p, cur) => { state.bindings = state.bindings.filter((b) => b.adapter !== cur.id); return { ok: true }; },
  };

  function groupBindings() {
    const out = [];
    for (const b of state.bindings) {
      let g = out.find((x) => x.role === b.role);
      if (!g) { g = { role: b.role, targets: [] }; out.push(g); }
      g.targets.push({ adapter: b.adapter, sessionId: b.sessionId, push: b.push });
    }
    return out;
  }
  function resolveTargets(p) {
    if (p.to) return state.peers.some((x) => x.machine === p.to) ? [p.to] : [];
    const role = p.to_role || 'general';
    return state.peers.filter((x) => (x.roles || []).includes(role)).map((x) => x.machine);
  }
  function nextMid() { state.midCounter++; return state.machine + '-20261229T1200' + String(state.midCounter).padStart(2, '0') + '-' + String(state.midCounter).padStart(6, '0'); }

  let adapterCounter = 0;
  const server = net.createServer((socket) => {
    const current = { id: 'adapter-' + (++adapterCounter), caps: [] };
    state.connections.push(socket);
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let req; try { req = JSON.parse(line); } catch { continue; }
        state.requests.push(req);
        handle(req, socket, current).then((res) => { if (res && !socket.destroyed) socket.write(JSON.stringify(res) + '\n'); });
      }
    });
    socket.on('close', () => {
      state.connections = state.connections.filter((s) => s !== socket);
      state.bindings = state.bindings.filter((b) => b.adapter !== current.id);
    });
    socket.on('error', () => {});
  });

  async function handle(req, socket, current) {
    if (state.dropOnMethod === req.method) { socket.destroy(); return null; }
    const fn = methods[req.method];
    if (!fn) return { id: req.id, ok: false, error: 'UNKNOWN_METHOD:' + req.method, code: 'UNKNOWN_METHOD:' + req.method };
    await sleep(state.respondDelayMs[req.method] || 0);
    try { return { id: req.id, ok: true, result: await fn(req.params || {}, current) }; }
    catch (e) { return { id: req.id, ok: false, error: e.message, code: e.message }; }
  }

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });

  const daemon = {
    socketPath, state, server,
    /** 向全部在线连接推送对象（如 {event:'inbound',...}）。 */
    push(obj) { for (const s of state.connections) s.write(JSON.stringify(obj) + '\n'); state.pushes.push(obj); },
    /** 向全部在线连接写一行原始文本（制造协议错误）。 */
    writeRaw(text) { for (const s of state.connections) s.write(text); },
    /** 收到的指定方法的请求（按 params 原样）。 */
    calls(method) { return state.requests.filter((r) => r.method === method).map((r) => r.params); },
    /** 把一封信封放进收件箱（模拟守护进程收到入站）。 */
    receive(envelope, { state: st = 'pending', role } = {}) {
      const row = { id: envelope.mid, state: st, role: role || envelope.to_role || 'general', received_ts: envelope.ts || '2026-12-29T12:00:00Z', delivered_to: null, envelope };
      state.inbox.push(row);
      return row;
    },
    /** 断开全部连接并停止监听（客户端会进入重连）。 */
    async stop() {
      for (const s of state.connections) s.destroy();
      state.connections = [];
      await new Promise((resolve) => server.close(() => resolve()));
      try { unlinkSync(socketPath); } catch {}
    },
    /** 重新监听同一 socket 路径。 */
    async restart() {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
    },
    async destroy() {
      if (server.listening) await daemon.stop().catch(() => {});
      if (!opts.dir) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }
    },
  };
  return daemon;
}

export function countBy(arr, key) { const out = {}; for (const x of arr) out[x[key]] = (out[x[key]] || 0) + 1; return out; }
export { TYPES };
