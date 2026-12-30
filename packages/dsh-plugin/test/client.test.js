import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { StarlingClient, StarlingError, LineSplitter, parseAddress, defaultSocketPath, METHODS } from '../lib/client.js';
import { startFakeDaemon, sleep } from './helpers/fake-daemon.js';

const FAST = { initialMs: 10, maxMs: 40, factor: 2 };
const opts = (socketPath, extra = {}) => ({ socketPath, reconnect: FAST, connectTimeoutMs: 2000, requestTimeoutMs: 1500, ...extra });

test('parseAddress／defaultSocketPath／METHODS 基础形状', () => {
  assert.deepEqual(parseAddress('/run/x.sock'), { path: '/run/x.sock' });
  assert.deepEqual(parseAddress('tcp://127.0.0.1:4819'), { host: '127.0.0.1', port: 4819 });
  assert.deepEqual(parseAddress('tcp://localhost'), { host: 'localhost', port: 4819 });
  const prev = process.env.STARLING_SOCKET, prevXdg = process.env.XDG_RUNTIME_DIR;
  try {
    delete process.env.STARLING_SOCKET; process.env.XDG_RUNTIME_DIR = '/run/user/1000';
    assert.equal(defaultSocketPath('yuntun'), '/run/user/1000/starling/yuntun.sock');
    process.env.STARLING_SOCKET = '/tmp/other.sock';
    assert.equal(defaultSocketPath('yuntun'), '/tmp/other.sock');
  } finally {
    if (prev === undefined) delete process.env.STARLING_SOCKET; else process.env.STARLING_SOCKET = prev;
    if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = prevXdg;
  }
  for (const m of ['status', 'send', 'request', 'inbox.list', 'inbox.ack', 'session.created', 'bind', 'adapter.caps', 'unbind', 'peers', 'card.publish', 'link.open', 'link.close', 'queue.list', 'events.tail', 'ping']) assert.ok(METHODS.includes(m), m);
});

test('LineSplitter：\n／\r\n／跨 chunk 多字节／末尾残行', () => {
  const got = [];
  const ls = new LineSplitter((l) => got.push(l));
  const text = '第一行\r\n{"a":1}\n末尾无换行';
  const buf = Buffer.from(text, 'utf8');
  // 逐字节写入，制造多字节字符被切开的情形
  for (const b of buf) ls.write(Buffer.of(b));
  ls.end();
  assert.deepEqual(got, ['第一行', '{"a":1}', '末尾无换行']);
  const got2 = []; const ls2 = new LineSplitter((l) => got2.push(l));
  ls2.write(Buffer.from('\n\n  \nx\n')); // 空行与空白行被忽略
  assert.deepEqual(got2, ['x']);
});

test('request 与 StarlingError 形状', async (t) => {
  const daemon = await startFakeDaemon();
  t.after(() => daemon.destroy());
  const client = new StarlingClient(opts(daemon.socketPath));
  t.after(() => client.close());
  const events = [];
  client.on('connected', (e) => events.push(['connected', e.socketPath]));
  client.on('ready', (e) => events.push(['ready', e]));
  client.start();
  assert.equal(client.state, 'connecting');
  assert.deepEqual(await client.ping(), { pong: true, machine: 'alpha' });
  assert.equal(client.connected, true);
  assert.equal(client.stats.connects, 1);

  await assert.rejects(client.request('send', { to: 'nowhere' }), (e) => {
    assert.ok(e instanceof StarlingError); assert.equal(e.code, 'NO_DESTINATION:nowhere'); assert.equal(e.method, 'send'); return true;
  });
  await assert.rejects(client.request('nope'), (e) => e.code === 'UNKNOWN_METHOD:nope');
  await assert.rejects(client.request(''), (e) => e.code === 'BAD_METHOD');
  assert.equal(client.stats.requests, 4); // adapter.caps（空 caps 也登记）＋ 两次业务请求；BAD_METHOD 在计数前即抛出

  // 超时
  daemon.state.respondDelayMs.ping = 2000; // 远超下方显式给的 300ms 超时
  await assert.rejects(client.request('ping', {}, { timeoutMs: 300 }), (e) => e.code === 'TIMEOUT' && /ping/.test(e.message));
  delete daemon.state.respondDelayMs.ping;
  assert.equal(client.pending.size, 0);

  // abort
  const ac = new AbortController(); ac.abort();
  await assert.rejects(client.request('ping', {}, { signal: ac.signal }), (e) => e.code === 'ABORTED');

  // 未匹配 id 的响应 → unmatched；事件 → event + 同名事件
  const evs = []; client.on('event', (n, o) => evs.push(['event', n, o.id])); client.on('inbound', (o) => evs.push(['inbound', o.id]));
  const unmatched = []; client.on('unmatched', (o) => unmatched.push(o));
  daemon.push({ event: 'inbound', id: 'm-1', envelope: { mid: 'm-1' }, raw_type: 'note', session: null, action: 'create_session' });
  daemon.push({ id: 'ghost', ok: true, result: 1 });
  daemon.writeRaw('{not json}\n');
  await sleep(50);
  const pe = []; client.on('protocol-error', (o) => pe.push(o));
  assert.equal(evs[0][1], 'inbound'); assert.equal(evs[0][2], 'm-1'); assert.equal(evs[1][0], 'inbound');
  assert.equal(unmatched.length, 1); assert.equal(unmatched[0].id, 'ghost');
  assert.ok(events.some((e) => e[0] === 'connected'));
  assert.ok(events.some((e) => e[0] === 'ready' && e[1].binds === 0 && e[1].caps === 0));
});

test('协议错误行被计数且不影响后续响应', async (t) => {
  const daemon = await startFakeDaemon();
  t.after(() => daemon.destroy());
  const client = new StarlingClient(opts(daemon.socketPath));
  t.after(() => client.close());
  const errs = []; client.on('protocol-error', (o) => errs.push(o));
  client.start();
  await client.ping();
  daemon.writeRaw('garbage line\n');
  assert.deepEqual(await client.ping(), { pong: true, machine: 'alpha' });
  assert.equal(errs.length, 1); assert.ok(errs[0].error); assert.equal(client.stats.protocolErrors, 1);
});

test('断线期间 request 排队等待连接，连上后放行；连不上报 NOT_CONNECTED', async (t) => {
  const daemon = await startFakeDaemon();
  t.after(() => daemon.destroy());
  await daemon.stop();
  const client = new StarlingClient(opts(daemon.socketPath));
  t.after(() => client.close());
  const scheduled = []; client.on('reconnect-scheduled', (e) => scheduled.push(e));
  client.start();
  const p = client.ping();
  await sleep(60);
  assert.equal(client.state, 'connecting');
  assert.ok(scheduled.length >= 1, '应已排定重连');
  await daemon.restart();
  assert.deepEqual(await p, { pong: true, machine: 'alpha' });
  assert.equal(client.reconnectAttempts, 0);

  const c2 = new StarlingClient(opts(daemon.socketPath + '.missing', { connectTimeoutMs: 100 }));
  t.after(() => c2.close());
  c2.start();
  await assert.rejects(c2.ping(), (e) => e.code === 'NOT_CONNECTED');
});

test('连接建立后重放 adapter.caps 与 bind；断线重连后再次重放；断线时在途请求以 DISCONNECTED 拒绝', async (t) => {
  const daemon = await startFakeDaemon();
  t.after(() => daemon.destroy());
  const client = new StarlingClient(opts(daemon.socketPath));
  t.after(() => client.close());
  client.trackCaps(['sessions.deliver', 'sessions.create', 'sessions.deliver']);
  client.trackBind({ role: 'general', sessionId: 's-1' });
  client.trackBind({ role: 'ops', sessionId: null, push: false });
  const order = [];
  for (const ev of ['connected', 'ready', 'disconnected', 'reconnect-scheduled']) client.on(ev, (e) => order.push(ev));
  client.start();
  await new Promise((r) => client.once('ready', r));
  assert.deepEqual(daemon.state.requests.map((r) => r.method), ['adapter.caps', 'bind', 'bind']);
  assert.deepEqual(daemon.calls('adapter.caps')[0], { caps: ['sessions.deliver', 'sessions.create'] });
  assert.deepEqual(daemon.calls('bind'), [{ role: 'general', sessionId: 's-1', push: true }, { role: 'ops', sessionId: null, push: false }]);
  assert.deepEqual(client.bindings(), [{ role: 'general', sessionId: 's-1', push: true }, { role: 'ops', sessionId: null, push: false }]);
  assert.equal(daemon.state.adapters[0].caps.length, 2);

  // 在途请求遇断线
  daemon.state.respondDelayMs.ping = 400;
  const inflight = client.ping();
  const rejection = assert.rejects(inflight, (e) => e.code === 'DISCONNECTED');
  await sleep(30);
  await daemon.stop();
  await rejection;
  delete daemon.state.respondDelayMs.ping;
  assert.equal(client.pending.size, 0);
  assert.equal(client.connected, false);
  assert.ok(order.includes('disconnected'));

  // 重连后再次重放
  daemon.state.requests.length = 0;
  await daemon.restart();
  await new Promise((r) => client.once('ready', r));
  assert.deepEqual(daemon.state.requests.map((r) => r.method), ['adapter.caps', 'bind', 'bind']);
  assert.ok(order.indexOf('reconnect-scheduled') < order.lastIndexOf('connected'));
  assert.ok(client.stats.connects >= 2 && client.stats.disconnects >= 1);
});

test('setCaps／bind／unbind：unbind 清掉全部绑定后重放其余角色', async (t) => {
  const daemon = await startFakeDaemon();
  t.after(() => daemon.destroy());
  const client = new StarlingClient(opts(daemon.socketPath));
  t.after(() => client.close());
  client.start();
  await new Promise((r) => client.once('ready', r));
  await client.setCaps(['sessions.deliver']);
  const b = await client.bind({ role: 'general', sessionId: 's-1' });
  assert.deepEqual(b, { role: 'general', sessionId: 's-1', push: true, caps: ['sessions.deliver'] });
  await client.bind({ role: 'ops', sessionId: null, push: false, caps: ['sessions.create'] });
  assert.deepEqual(daemon.state.requests.at(-1).params, { role: 'ops', sessionId: null, push: false, caps: ['sessions.create'] });
  assert.deepEqual(daemon.state.bindings.map((x) => x.role), ['general', 'ops']);
  await client.unbind('general');
  assert.deepEqual(daemon.state.requests.slice(-2).map((r) => r.method), ['unbind', 'bind']);
  assert.deepEqual(daemon.state.bindings.map((x) => x.role), ['ops']);
  assert.deepEqual(client.bindings().map((x) => x.role), ['ops']);
});

test('requestAndWait／inboxAck／sessionCreated／便捷方法透传参数并延长超时', async (t) => {
  const daemon = await startFakeDaemon({ requestResult: 'reply' });
  t.after(() => daemon.destroy());
  const client = new StarlingClient(opts(daemon.socketPath, { requestTimeoutMs: 500 }));
  t.after(() => client.close());
  client.start();
  await new Promise((r) => client.once('ready', r));
  daemon.state.requestDelayMs = 700; // 超过 requestTimeoutMs，但 requestAndWait 应按 wait_s 延长
  const r = await client.requestAndWait({ to: 'beta', type: 'ask', subject: 'q' }, { waitS: 5, expect: 'reply' });
  assert.equal(r.result, 'reply'); assert.equal(r.reply.re, r.mid);
  const p = daemon.calls('request')[0];
  assert.equal(p.wait_s, 5); assert.equal(p.expect, 'reply'); assert.equal(p.to, 'beta');
  daemon.state.requestDelayMs = 0;
  daemon.state.requestResult = 'ack';
  const r2 = await client.requestAndWait({ to: 'beta' }, { waitS: 999 });
  assert.equal(r2.result, 'ack'); assert.equal(r2.by, 'beta');
  assert.equal(daemon.calls('request')[1].wait_s, 300);

  daemon.receive({ mid: 'beta-1', from: 'beta', to: 'alpha', to_role: 'general', type: 'note', ts: 't' }, { state: 'pushed' });
  const rows = await client.inboxList({ state: 'pushed' });
  assert.equal(rows.length, 1); assert.equal(rows[0].id, 'beta-1');
  assert.deepEqual(await client.inboxAck({ id: 'beta-1', deliveredTo: 'session:s-9' }), { ok: true });
  assert.deepEqual(daemon.calls('inbox.ack')[0], { id: 'beta-1', delivered_to: 'session:s-9', ack: true });
  assert.equal(daemon.state.inbox[0].state, 'delivered');
  daemon.receive({ mid: 'beta-2', from: 'beta', type: 'task', ts: 't' });
  await client.sessionCreated({ id: 'beta-2', sessionId: 's-new' });
  assert.deepEqual(daemon.calls('session.created')[0], { task_id: 'beta-2', sessionId: 's-new' });
  assert.equal((await client.status()).machine, 'alpha');
});

test('close()：在途请求以 CLOSED 拒绝、停止重连、幂等', async (t) => {
  const daemon = await startFakeDaemon();
  t.after(() => daemon.destroy());
  const client = new StarlingClient(opts(daemon.socketPath));
  client.start();
  await client.ping();
  daemon.state.respondDelayMs.ping = 500;
  const p = client.ping();
  const rejection = assert.rejects(p, (e) => e.code === 'CLOSED');
  await sleep(10); // 让请求真正进入在途表
  assert.equal(client.pending.size, 1);
  await client.close();
  await rejection;
  assert.equal(client.state, 'closed');
  assert.equal(client.closed, true);
  assert.equal(client.reconnectTimer, null);
  await client.close();
  client.start(); // closed 后 start 不再连接
  assert.equal(client.state, 'closed');
  await assert.rejects(client.ping(), (e) => e.code === 'CLOSED');
});

test('服务端主动断开（end）后客户端自动重连', async (t) => {
  const daemon = await startFakeDaemon();
  t.after(() => daemon.destroy());
  const client = new StarlingClient(opts(daemon.socketPath));
  t.after(() => client.close());
  client.start();
  await client.ping();
  const disconnected = new Promise((r) => client.once('disconnected', r));
  for (const s of daemon.state.connections) s.end();
  await disconnected;
  assert.equal(client.connected, false);
  await client.ping(); // 排队直至重连成功
  assert.equal(client.connected, true);
});

test('tcp:// 地址可连', async (t) => {
  const conns = new Set();
  const server = net.createServer((s) => { conns.add(s); s.on('close', () => conns.delete(s)); s.setEncoding('utf8'); s.on('data', (d) => { for (const line of d.split('\n')) if (line.trim()) { const q = JSON.parse(line); s.write(JSON.stringify({ id: q.id, ok: true, result: { pong: true, machine: 'tcp' } }) + '\n'); } }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const client = new StarlingClient(opts('tcp://127.0.0.1:' + port));
  t.after(() => client.close());
  t.after(async () => { for (const s of conns) s.destroy(); await new Promise((r) => server.close(() => r())); });
  client.start();
  assert.deepEqual(await client.ping(), { pong: true, machine: 'tcp' });
});
