import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StarlingClient } from '../lib/client.js';
import { createTools, TOOL_NAMES, REQUEST_TIMEOUT_MS, humanEta, humanMs } from '../lib/tools.js';
import { restrictedSchemaIssues, looseOutput, TYPES } from '../lib/schema.js';
import { startFakeDaemon } from './helpers/fake-daemon.js';

async function setup(t, daemonOpts = {}) {
  const daemon = await startFakeDaemon(daemonOpts);
  const client = new StarlingClient({ socketPath: daemon.socketPath, reconnect: { initialMs: 10, maxMs: 40 }, requestTimeoutMs: 1500 });
  t.after(async () => { await client.close(); await daemon.destroy(); });
  client.start();
  await client.ping();
  const calls = { tools: createTools({ client, role: 'researcher', caps: ['sessions.deliver', 'sessions.create'], stats: { delivered: 3 } }), daemon, client };
  const byName = Object.fromEntries(calls.tools.map((x) => [x.name, x]));
  const exec = (agentId) => ({ agent: agentId ? { id: agentId } : undefined, signal: new AbortController().signal });
  return { ...calls, byName, exec };
}

test('六个工具的名称、描述、参数 schema 与输出形状', async (t) => {
  const { tools, byName } = await setup(t);
  assert.deepEqual(tools.map((x) => x.name), TOOL_NAMES);
  assert.deepEqual(TOOL_NAMES, ['starling_send', 'starling_request', 'starling_status', 'starling_inbox', 'starling_bind', 'starling_task']);
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object');
    assert.deepEqual(restrictedSchemaIssues(tool.parameters), [], tool.name + ' 参数 schema 含宿主不支持的关键字');
    assert.deepEqual(restrictedSchemaIssues(tool.output.schema), [], tool.name + ' 输出 schema 含宿主不支持的关键字');
    assert.deepEqual(tool.output.schema.required, ['ok']);
    assert.equal(typeof tool.execute, 'function');
    assert.ok(tool.description.length > 10);
    const rendered = tool.output.render({}, { ok: true, x: 1 });
    assert.deepEqual(rendered, [{ type: 'text', text: '{"ok":true,"x":1}' }]);
  }
  assert.equal(byName.starling_request.timeoutMs, REQUEST_TIMEOUT_MS);
  assert.equal(byName.starling_task.timeoutMs, REQUEST_TIMEOUT_MS);
  assert.equal(byName.starling_send.timeoutMs, undefined);
  assert.deepEqual(byName.starling_task.parameters.required, ['title', 'prompt']);
  assert.deepEqual(byName.starling_request.parameters.properties.expect.enum, ['ack', 'reply']);
  assert.deepEqual(byName.starling_inbox.parameters.properties.action.enum, ['list', 'ack']);
  assert.deepEqual(TYPES, ['ask', 'reply', 'note', 'data', 'ack', 'task', 'card']);
  assert.deepEqual(byName.starling_bind.parameters.properties.role.description, '角色名，默认 researcher');
});

test('createTools 缺 client 即抛错；schema 自检能发现非法关键字与 required 悬空', () => {
  assert.throws(() => createTools({}), /client/);
  assert.ok(restrictedSchemaIssues({ type: 'object', properties: { a: { type: 'string', minLength: 1 } } }).length === 1);
  assert.ok(restrictedSchemaIssues({ type: 'object', required: ['b'] }).some((x) => /未知属性 b/.test(x)));
  assert.ok(restrictedSchemaIssues({ type: 'banana' }).length === 1);
  assert.deepEqual(restrictedSchemaIssues({ type: 'object', oneOf: [{ type: 'string' }, { type: 'integer' }], additionalProperties: false }), []);
  const out = looseOutput('d');
  assert.equal(out.schema.type, 'object');
  assert.equal(looseOutput('d').render({}, 'plain')[0].text, 'plain');
  assert.equal(humanEta({ feasible: false }), '不可达：等待链路窗口或对端上线');
  assert.equal(humanEta({ etaMs: 1500 }), '≈2s');
  assert.equal(humanMs(90_000), '1.5min');
  assert.equal(humanMs(7_200_000), '2.0h');
  assert.equal(humanMs(-1), '未知');
  assert.equal(humanEta(null), null);
});

test('starling_send：成功返回 mid 与 ETA，参数清洗；本地校验错误不落到守护进程', async (t) => {
  const { byName, daemon, exec } = await setup(t);
  const r = await byName.starling_send.execute({ to: 'beta', subject: 'hello', body: 'world', ttl_s: '120', re: undefined, pointer: undefined }, exec());
  assert.equal(r.ok, true);
  assert.equal(r.to, 'beta'); assert.equal(r.state, 'queued'); assert.equal(r.eta_human, '≈2s'); assert.ok(r.mid.startsWith('alpha-'));
  const sent = daemon.calls('send')[0];
  assert.deepEqual(sent, { to: 'beta', type: 'note', subject: 'hello', body: 'world', ttl_s: 120 });
  assert.equal(daemon.calls('send').length, 1);

  const r2 = await byName.starling_send.execute({ to_role: 'general', type: 'note', body: 'x' }, exec());
  assert.equal(r2.ok, true);
  assert.deepEqual(daemon.calls('send')[1], { to_role: 'general', type: 'note', body: 'x' });

  const noDest = await byName.starling_send.execute({ subject: 'x' }, exec());
  assert.equal(noDest.ok, false); assert.equal(noDest.error, 'BAD_DESTINATION'); assert.ok(noDest.hint);
  const noRe = await byName.starling_send.execute({ to: 'beta', type: 'reply', body: 'x' }, exec());
  assert.equal(noRe.error, 'RE_REQUIRED');
  const noTask = await byName.starling_send.execute({ to: 'beta', type: 'task', body: 'x' }, exec());
  assert.equal(noTask.error, 'TASK_REQUIRED');
  const badPtr = await byName.starling_send.execute({ to: 'beta', pointer: { path: '/a' } }, exec());
  assert.equal(badPtr.error, 'POINTER_INCOMPLETE');
  const okPtr = await byName.starling_send.execute({ to: 'beta', type: 'data', pointer: { path: '/a', sha256: 'ab', bytes: 3 } }, exec());
  assert.equal(okPtr.ok, true);
  assert.deepEqual(daemon.calls('send').at(-1).pointer, { path: '/a', sha256: 'ab', bytes: 3 });
  assert.equal(daemon.calls('send').length, 3, '本地校验失败不应请求守护进程');

  // 守护进程侧错误 → ok:false + 原错误码 + 提示
  const r3 = await byName.starling_send.execute({ to: 'nowhere' }, exec());
  assert.equal(r3.ok, false); assert.equal(r3.error, 'NO_DESTINATION:nowhere'); assert.equal(r3.hint, '目标机器未登记：用 starling_status 查看 peers，或改用 to_role');
  // 多目标 fanout
  daemon.state.peers.push({ machine: 'gamma', roles: ['general'], caps: [], link: false });
  const fan = await byName.starling_send.execute({ to_role: 'general' }, exec());
  assert.equal(fan.ok, true); assert.equal(fan.fanout.length, 2); assert.ok(fan.fanout.every((x) => x.mid && x.eta_human === '≈2s'));
});

test('starling_request：ack／reply／timeout 三种结果；wait_s 夹取；signal 透传', async (t) => {
  const { byName, daemon } = await setup(t, { requestResult: 'ack' });
  const ack = await byName.starling_request.execute({ to: 'beta', subject: 'q' }, { signal: new AbortController().signal });
  assert.equal(ack.ok, true); assert.equal(ack.expect, 'ack'); assert.equal(ack.wait_s, 60); assert.equal(ack.result, 'ack'); assert.equal(ack.by, 'beta');
  assert.deepEqual(daemon.calls('request')[0], { to: 'beta', type: 'ask', subject: 'q', wait_s: 60, expect: 'ack' });

  daemon.state.requestResult = 'reply';
  const reply = await byName.starling_request.execute({ to: 'beta', wait_s: 5000, expect: 'reply' }, { signal: new AbortController().signal });
  assert.equal(reply.wait_s, 300); assert.equal(reply.result, 'reply');
  assert.equal(reply.reply.re, reply.mid); assert.equal(reply.reply.type, 'reply'); assert.equal(reply.reply.from, 'beta'); assert.equal(reply.reply.state, 'delivered');

  daemon.state.requestResult = 'timeout';
  const to = await byName.starling_request.execute({ to: 'beta', wait_s: 0.4, expect: 'reply' }, { signal: new AbortController().signal });
  assert.equal(to.ok, true); assert.equal(to.result, 'timeout'); assert.equal(to.wait_s, 1); assert.equal(to.state, 'queued');

  const ac = new AbortController(); ac.abort();
  await assert.rejects(byName.starling_request.execute({ to: 'beta' }, { signal: ac.signal }), (e) => e.code === 'ABORTED');
});

test('starling_status：节点、对端、计数与插件健康', async (t) => {
  const { byName, client, daemon } = await setup(t);
  const r = await byName.starling_status.execute({}, { signal: new AbortController().signal });
  assert.equal(r.ok, true);
  assert.equal(r.node.machine, 'alpha'); assert.equal(r.node.uptimeS, 42); assert.equal(r.node.relay, false);
  assert.deepEqual(r.peers, [{ machine: 'beta', roles: ['general', 'researcher'], caps: ['sessions.deliver'], link: true, rttMs: 12, lastSeenAgoS: 0, nextWindowInS: null }]);
  assert.deepEqual(r.outbox, { queued: 2 }); assert.deepEqual(r.inbox, {}); assert.deepEqual(r.links, { beta: 'up' });
  assert.equal(r.plugin.connected, true); assert.equal(r.plugin.socketPath, client.socketPath); assert.equal(r.plugin.stats.delivered, 3); assert.equal(r.plugin.stats.requests, 3); // adapter.caps + ping + status
  for (let i = 0; i < 40; i++) daemon.state.peers.push({ machine: 'p' + i, roles: [], caps: [], link: false });
  const r2 = await byName.starling_status.execute({}, { signal: new AbortController().signal });
  assert.equal(r2.peers.length, 30, 'peers 最多 30 条');
});

test('starling_inbox：list 映射与 ack 确认', async (t) => {
  const { byName, daemon } = await setup(t);
  daemon.receive({ mid: 'beta-1', from: 'beta', to: 'alpha', to_role: 'general', type: 'task', subject: 's', body: 'b'.repeat(300), ts: 't1', task: { title: 'T', prompt: 'do', priority: 'high' }, pointer: { path: '/p', sha256: 'x', bytes: 1 } });
  daemon.receive({ mid: 'beta-2', from: 'beta', to: 'alpha', to_role: 'ops', type: 'note', ts: 't2', body: 'hi' }, { role: 'ops' });
  const list = await byName.starling_inbox.execute({ limit: 10 }, { signal: new AbortController().signal });
  assert.equal(list.ok, true); assert.equal(list.count, 2);
  const row = list.items.find((x) => x.id === 'beta-1');
  assert.equal(row.from, 'beta'); assert.equal(row.type, 'task'); assert.equal(row.role, 'general'); assert.equal(row.body.length, 241); assert.equal(row.task.title, 'T'); assert.equal(row.task.priority, 'high'); assert.deepEqual(row.pointer, { path: '/p', sha256: 'x', bytes: 1 });
  assert.equal(list.items.find((x) => x.id === 'beta-2').role, 'ops');
  assert.deepEqual(daemon.calls('inbox.list')[0], { limit: 10 }); // undefined 键在 JSON 序列化时省略

  const onlyOps = await byName.starling_inbox.execute({ role: 'ops' }, { signal: new AbortController().signal });
  assert.equal(onlyOps.count, 1);

  const noId = await byName.starling_inbox.execute({ action: 'ack' }, { signal: new AbortController().signal });
  assert.equal(noId.ok, false); assert.equal(noId.error, 'BAD_PARAMS');
  const ack = await byName.starling_inbox.execute({ action: 'ack', id: 'beta-1', delivered_to: 'session:s-1' }, { signal: new AbortController().signal });
  assert.deepEqual(ack, { ok: true, id: 'beta-1', confirmed: true, ack: true });
  assert.equal(daemon.state.inbox[0].state, 'delivered');
  const silent = await byName.starling_inbox.execute({ action: 'ack', id: 'beta-2', ack: false }, { signal: new AbortController().signal });
  assert.equal(silent.ack, false);
  assert.deepEqual(daemon.calls('inbox.ack')[1], { id: 'beta-2', delivered_to: null, ack: false });
});

test('starling_bind：绑定当前会话／指定会话，缺会话报 NO_SESSION，unbind 解绑', async (t) => {
  const { byName, daemon, exec } = await setup(t);
  const noSession = await byName.starling_bind.execute({}, exec());
  assert.equal(noSession.ok, false); assert.equal(noSession.error, 'NO_SESSION');
  const b = await byName.starling_bind.execute({ push: false }, exec('sess-1'));
  assert.equal(b.ok, true); assert.equal(b.action, 'bind'); assert.equal(b.role, 'researcher'); assert.equal(b.sessionId, 'sess-1'); assert.equal(b.push, false);
  assert.deepEqual(daemon.calls('bind')[0], { role: 'researcher', sessionId: 'sess-1', push: false });
  const b2 = await byName.starling_bind.execute({ role: 'ops', session_id: 'sess-2' }, exec());
  assert.equal(b2.role, 'ops'); assert.equal(b2.sessionId, 'sess-2'); assert.equal(b2.bindings.length, 2);
  const u = await byName.starling_bind.execute({ action: 'unbind', role: 'researcher' }, exec('sess-1'));
  assert.equal(u.ok, true); assert.equal(u.action, 'unbind'); assert.deepEqual(u.bindings.map((x) => x.role), ['ops']);
  assert.deepEqual(daemon.state.bindings.map((x) => x.role), ['ops']);
});

test('starling_task：wait_s=0 走 send；>0 走 request 并等待 reply', async (t) => {
  const { byName, daemon, exec } = await setup(t, { requestResult: 'reply' });
  const r = await byName.starling_task.execute({ to: 'beta', title: 'T1', prompt: 'do it', priority: 'high', reply_by: '2026-12-30T00:00:00Z', ttl_s: 600 }, exec());
  assert.equal(r.ok, true); assert.equal(r.task, 'T1'); assert.equal(r.waited, false); assert.ok(r.mid);
  assert.deepEqual(daemon.calls('send')[0], { to: 'beta', type: 'task', task: { title: 'T1', prompt: 'do it', priority: 'high', reply_by: '2026-12-30T00:00:00Z' }, priority: 'high', ttl_s: 600 });
  const r2 = await byName.starling_task.execute({ to: 'beta', title: 'T2', prompt: 'again', wait_s: 30, expect: 'reply' }, exec());
  assert.equal(r2.ok, true); assert.equal(r2.wait_s, 30); assert.equal(r2.expect, 'reply'); assert.equal(r2.result, 'reply'); assert.equal(r2.reply.re, r2.mid);
  assert.equal(daemon.calls('request')[0].type, 'task');
  assert.equal(daemon.calls('request')[0].wait_s, 30);
  const noDest = await byName.starling_task.execute({ title: 'x', prompt: 'y' }, exec());
  assert.equal(noDest.ok, false); assert.equal(noDest.error, 'BAD_DESTINATION');
});

test('starling_send file：路径透传且 type 自动 data；starling_inbox 行带 payload 状态与本地路径', async (t) => {
  const { byName, daemon, exec } = await setup(t);
  const r = await byName.starling_send.execute({ to: 'beta', file: '/tmp/报告 v1.pdf', subject: '附件' }, exec());
  assert.equal(r.ok, true);
  assert.deepEqual(daemon.calls('send')[0], { to: 'beta', type: 'data', subject: '附件', file: '/tmp/报告 v1.pdf' });
  const typed = await byName.starling_send.execute({ to: 'beta', file: '/x.bin', type: 'note', body: 'b' }, exec());
  assert.equal(typed.ok, true); assert.equal(daemon.calls('send')[1].type, 'note', '显式 type 不被覆盖');
  daemon.receive({ mid: 'beta-9', from: 'beta', to: 'alpha', to_role: 'general', type: 'data', ts: 't', body: '附件见指针', pointer: { path: '/p', sha256: 'abc', bytes: 5, name: 'r.pdf' } });
  Object.assign(daemon.state.inbox.at(-1), { payload: { state: 'ready', bytes: 5, local_path: '/home/u/.starling/payload/inbox/abc-r.pdf', error: null } });
  const list = await byName.starling_inbox.execute({ limit: 5 }, { signal: new AbortController().signal });
  const row = list.items.find((x) => x.id === 'beta-9');
  assert.deepEqual(row.payload, { state: 'ready', bytes: 5, local_path: '/home/u/.starling/payload/inbox/abc-r.pdf' }); // D-044：不再出现 error: undefined 键
});

test('工具输出必须是无损 JSON：没有 re／subject／pointer 的信封不能产生 undefined 键（D-044，汤圆机 0.2.2-rc.5 实测）', async (t) => {
  const { byName, daemon } = await setup(t);
  daemon.receive({ mid: 'gamma-1', from: 'gamma', to: 'alpha', to_role: 'general', type: 'note', ts: '2026-12-30T20:36:26+08:00', body: 'probe 1' });
  const list = await byName.starling_inbox.execute({}, { signal: new AbortController().signal });
  assert.equal(list.count, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(list)), list); // 往返无损
  const walk = (v, path = '$') => { if (v === undefined) throw new Error('undefined at ' + path); if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path + '.' + k); };
  walk(list);
  assert.equal('re' in list.items[0], false); assert.equal('subject' in list.items[0], false); assert.equal('pointer' in list.items[0], false); assert.equal('task' in list.items[0], false);
  const status = await byName.starling_status.execute({}, { signal: new AbortController().signal });
  assert.deepEqual(JSON.parse(JSON.stringify(status)), status); walk(status);
  const sent = await byName.starling_send.execute({ to: 'gamma', body: 'x' }, { signal: new AbortController().signal });
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), sent); walk(sent);
});
