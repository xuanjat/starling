import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StarlingClient, parseAddress, resolveSocket } from '../src/client.js';
import { startFakeDaemon } from './helpers/fake-daemon.js';

let dir, daemon, tcpDaemon;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'starling-mcp-client-'));
  daemon = await startFakeDaemon({ path: join(dir, 'nuomi.sock') });
  tcpDaemon = await startFakeDaemon({ port: 0, machine: 'yuntun' });
});
after(async () => { await daemon?.close(); await tcpDaemon?.close(); rmSync(dir, { recursive: true, force: true }); });

test('C1 连接与请求/响应：ping、status；connected 随连接变化', async () => {
  const c = new StarlingClient({ socket: daemon.address });
  assert.equal(c.connected, false);
  assert.deepEqual(await c.call('ping'), { pong: true, machine: 'nuomi' });
  assert.equal(c.connected, true);
  assert.equal((await c.call('status')).machine, 'nuomi');
  await c.close();
  assert.equal(c.connected, false);
});

test('C2 事件判别先于 id：问候 link.up、inbound 事件的 id 等于 JSON-RPC id 也不会被当成响应', async () => {
  const c = new StarlingClient({ socket: daemon.address });
  const events = [];
  c.on('event', (e) => events.push(e));
  const res = await c.call('ping');
  assert.deepEqual(res, { pong: true, machine: 'nuomi' });
  const names = events.map((e) => e.event);
  assert.ok(names.includes('link.up'), '收到连接问候事件');
  const inbound = events.find((e) => e.event === 'inbound');
  assert.ok(inbound, '收到 inbound 事件');
  assert.equal(inbound.action, 'deliver');
  assert.equal(inbound.id, 'c1', 'inbound 事件的 id 与未决请求 id 相同，仍被当作事件');
  await c.close();
});

test('C3 服务端错误：reject 并带 code（NO_DESTINATION / UNKNOWN_METHOD）', async () => {
  const c = new StarlingClient({ socket: daemon.address });
  await assert.rejects(c.call('send', { to: 'role:nobody' }), (e) => e.code === 'NO_DESTINATION' && e.message === 'NO_DESTINATION:role:nobody');
  await assert.rejects(c.call('nope'), (e) => e.code === 'UNKNOWN_METHOD' && e.message === 'UNKNOWN_METHOD:nope');
  await c.close();
});

test('C4 断线自动重连：未决请求以 DAEMON_DISCONNECTED 拒绝，下一次 call 重新连上', async () => {
  const c = new StarlingClient({ socket: daemon.address });
  await c.call('ping');
  await assert.rejects(c.call('__disconnect'), (e) => e.code === 'DAEMON_DISCONNECTED');
  assert.equal(c.connected, false);
  assert.deepEqual(await c.call('ping'), { pong: true, machine: 'nuomi' });
  assert.equal(c.connected, true);
  await c.close();
  await assert.rejects(c.call('ping'), (e) => e.code === 'CLIENT_CLOSED');
});

test('C5 守护进程不在：DAEMON_DOWN 含修复指引；无法解析的行触发 bad_line 而不影响响应', async () => {
  const c = new StarlingClient({ socket: join(dir, 'missing.sock') });
  await assert.rejects(c.call('ping'), (e) => e.code === 'DAEMON_DOWN' && /ENOENT/.test(e.message) && /starling start/.test(e.message) && /STARLING_SOCKET/.test(e.message));
  await c.close();
  const c2 = new StarlingClient({ socket: daemon.address });
  const bad = [];
  c2.on('bad_line', (l) => bad.push(l));
  assert.deepEqual(await c2.call('bad_json'), { ok: true });
  assert.equal(bad.length, 1);
  await c2.close();
});

test('C6 tcp:// 地址：parseAddress 与实际连接', async () => {
  assert.deepEqual(parseAddress('tcp://127.0.0.1:4819'), { host: '127.0.0.1', port: 4819 });
  assert.deepEqual(parseAddress('/tmp/x.sock'), { path: '/tmp/x.sock' });
  const c = new StarlingClient({ socket: tcpDaemon.address });
  assert.deepEqual(await c.call('ping'), { pong: true, machine: 'yuntun' });
  await c.close();
});

test('C7 调用超时：CALL_TIMEOUT（守护进程迟迟不回）', async () => {
  const c = new StarlingClient({ socket: daemon.address });
  await assert.rejects(c.call('request', { to: 'tangyuan', body: 'TIMEOUT', wait_s: 2 }, { timeoutMs: 200 }), (e) => e.code === 'CALL_TIMEOUT');
  await c.close();
});

test('C8 resolveSocket 优先级：显式 > STARLING_SOCKET > STARLING_MACHINE > config.json > node', () => {
  const keys = ['STARLING_SOCKET', 'STARLING_MACHINE', 'STARLING_HOME', 'XDG_RUNTIME_DIR'];
  const save = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    // 默认分支隔离真实 ~/.starling（可能已有 machine 配置）：指向不存在的目录
    process.env.STARLING_HOME = join(dir, 'nohome');
    assert.equal(resolveSocket('/x/y.sock'), '/x/y.sock');
    assert.equal(resolveSocket(), join('/tmp', 'starling', 'node.sock'));
    process.env.STARLING_SOCKET = 'tcp://127.0.0.1:1';
    assert.equal(resolveSocket(), 'tcp://127.0.0.1:1');
    delete process.env.STARLING_SOCKET;
    process.env.STARLING_MACHINE = 'nuomi';
    assert.equal(resolveSocket(), join('/tmp', 'starling', 'nuomi.sock'));
    delete process.env.STARLING_MACHINE;
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ machine: 'mixian', role: 'lead' }));
    process.env.STARLING_HOME = home;
    assert.equal(resolveSocket(), join('/tmp', 'starling', 'mixian.sock'), 'config.json 的 machine 兜底');
    process.env.STARLING_MACHINE = 'nuomi';
    assert.equal(resolveSocket(), join('/tmp', 'starling', 'nuomi.sock'), '环境变量优先于 config.json');
    process.env.XDG_RUNTIME_DIR = '/run/user/1000';
    assert.equal(resolveSocket(), join('/run/user/1000', 'starling', 'nuomi.sock'));
  } finally {
    for (const k of keys) { if (save[k] === undefined) delete process.env[k]; else process.env[k] = save[k]; }
  }
});
