import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply, name, inject, TOOL_NAMES } from '../index.js';
import { DEFAULT_CAPS } from '../lib/schema.js';
import { startFakeDaemon, sleep } from './helpers/fake-daemon.js';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const env = (over = {}) => ({ mid: 'beta-1', from: 'beta', role: 'researcher', to: 'alpha', to_role: 'general', type: 'note', subject: '周报', body: '正文', ts: '2026-12-29T12:00:00Z', ...over });
const inbound = (e, over = {}) => ({ event: 'inbound', id: e.mid, envelope: e, raw_type: e.type, session: 's-1', action: 'deliver', ...over });

function makeAgent(id, status = 'idle') {
  const calls = [];
  const agent = { id, session: { id }, status, calls };
  for (const m of ['followup', 'steer', 'inject']) agent[m] = (msg) => { calls.push([m, msg]); agent.status = 'running'; };
  return agent;
}

/** 仿 DSH 宿主 ctx：effect 立即执行并在 disposeAll 时逆序收尾；tools.register 返回 disposer。 */
function makeCtx({ agents = {}, createError, noController = false, noCreate = false, cordis = false } = {}) {
  const fx = { agents, log: [], registered: new Map(), effects: [], flushes: [], created: [], attached: [], resolves: 0, seq: 0, plugins: [] };
  const mkAgent = (id, status) => (fx.agents[id] = makeAgent(id, status));
  for (const [id, status] of Object.entries(agents)) mkAgent(id, status);
  const ctx = {
    logger: (n) => ({ info: (...a) => fx.log.push([n, 'info', a.join(' ')]), warn: (...a) => fx.log.push([n, 'warn', a.join(' ')]), error: (...a) => fx.log.push([n, 'error', a.join(' ')]) }),
    effect: (fn, label) => { const d = fn(); assert.equal(typeof d, 'function', 'effect 须返回 disposer：' + label); fx.effects.push({ d, label }); return d; },
    tools: { register: (t) => { fx.registered.set(t.name, t); return () => fx.registered.delete(t.name); } },
    get: (n) => (n === 'sessions' ? { flush: async (s) => { fx.flushes.push(s); return true; } } : n === 'workspaceRegistry' ? { resolveByPath: async (cwd) => ({ attachSession: (id) => fx.attached.push([cwd, id]) }) } : undefined),
    sessionController: noController ? undefined : {
      resolveAgent: async (id) => { fx.resolves++; return fx.agents[id] ? { agent: fx.agents[id] } : { error: createError || { code: 'session/not-found', message: '会话不存在：' + id } }; },
      create: noCreate ? undefined : async (params = {}) => { const id = 'new-' + (++fx.seq); fx.created.push({ ...params, id }); mkAgent(id); return { sessionId: id }; },
    },
  };
  fx.ctx = ctx;
  if (cordis) {
    // 仿 cordis：sessionController 只能经子插件 inject 取得；主插件直接访问即抛错
    const controller = ctx.sessionController;
    delete ctx.sessionController;
    ctx.plugin = (p) => { fx.plugins.push(p); return { state: 'pending' }; };
    fx.activateDeliver = () => { const p = fx.plugins.at(-1); p.apply({ sessionController: controller, effect: ctx.effect }); return p; };
  }
  fx.disposeAll = () => { for (const e of fx.effects.reverse()) e.d(); };
  return fx;
}

async function waitFor(fn, { timeout = 4000, interval = 10 } = {}) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error('waitFor 超时'); await sleep(interval); }
}

async function setup(t, { config = {}, ctxOpts = {}, daemonOpts = {} } = {}) {
  const daemon = await startFakeDaemon(daemonOpts);
  const fx = makeCtx(ctxOpts);
  let resolveReady;
  const ready = new Promise((r) => { resolveReady = r; });
  const cfg = { socketPath: daemon.socketPath, machine: 'alpha', ...config, hooks: { onReady: resolveReady, ...(config.hooks || {}) } };
  assert.equal(apply(fx.ctx, cfg), undefined, 'apply 不得返回值（宿主会把它当 disposer）');
  const handle = await ready;
  await waitFor(() => handle.client.state === 'connected' && daemon.state.adapters.length === 1);
  t.after(async () => { fx.disposeAll(); await daemon.destroy(); });
  return { daemon, fx, handle };
}

test('导出形状：name／inject／TOOL_NAMES；apply 注册六个工具、登记 caps、重放 autoBind 绑定，onReady 给出 handle', async (t) => {
  assert.equal(name, 'dsh-plugin-starling'); assert.deepEqual(inject, ['tools']); assert.equal(TOOL_NAMES.length, 6);
  const { daemon, fx, handle } = await setup(t, { config: { sessionId: 's-1', autoBind: ['general', 'researcher'], role: 'ops', caps: ['sessions.deliver', 'sessions.create', 'custom.cap'] } });
  assert.deepEqual([...fx.registered.keys()].sort(), [...TOOL_NAMES].sort());
  assert.deepEqual(daemon.state.requests.map((r) => r.method), ['adapter.caps', 'bind', 'bind']);
  assert.deepEqual(daemon.calls('adapter.caps')[0], { caps: ['sessions.deliver', 'sessions.create', 'custom.cap'] });
  assert.deepEqual(daemon.calls('bind'), [{ role: 'general', sessionId: 's-1', push: true }, { role: 'researcher', sessionId: 's-1', push: true }]);
  assert.deepEqual(fx.effects.map((e) => e.label), ['starling:client', 'starling:tools', 'starling:events']);
  assert.equal(handle.name, name); assert.deepEqual(handle.toolNames, [...TOOL_NAMES]); assert.equal(handle.config.role, 'ops'); assert.equal(handle.client.state, 'connected');
  assert.deepEqual(handle.stats, { inbound: 0, delivered: 0, created: 0, failed: 0, acked: 0 });
  assert.ok(fx.log.some(([, lvl, m]) => lvl === 'info' && /已注册工具：starling_send/.test(m)));
});

test('cordis 宿主：主插件只 inject tools，会话投递经子插件 inject sessionController 挂接；子插件激活前 caps 不含 sessions.*，激活后补登记并重发 adapter.caps', async (t) => {
  const { daemon, fx, handle } = await setup(t, { ctxOpts: { cordis: true, agents: { 's-1': 'idle' } }, config: { sessionId: 's-1', autoBind: ['general'] } });
  assert.equal(fx.plugins.length, 1);
  assert.equal(fx.plugins[0].inject.join(','), 'sessionController');
  assert.equal(handle.delivery.controller, null);
  assert.deepEqual(daemon.calls('adapter.caps')[0], { caps: [] });
  const before = daemon.calls('adapter.caps').length;
  fx.activateDeliver();
  assert.equal(typeof handle.delivery.controller.resolveAgent, 'function');
  assert.deepEqual([...handle.client.caps].sort(), ['sessions.create', 'sessions.deliver']);
  await waitFor(() => daemon.calls('adapter.caps').length > before);
  assert.deepEqual([...daemon.calls('adapter.caps').at(-1).caps].sort(), ['sessions.create', 'sessions.deliver']);
  daemon.push(inbound(env({ to_role: 'general' })));
  await waitFor(() => fx.agents['s-1'].calls.length === 1);
  assert.equal(handle.stats.delivered, 1);
});

test('宿主无 sessionController（老版本 DSH）：插件照常加载并注册六工具，caps 为空，入站留在收件箱不投递', async (t) => {
  const { daemon, fx, handle } = await setup(t, { ctxOpts: { noController: true }, config: { sessionId: 's-1', autoBind: ['general'] } });
  assert.deepEqual([...fx.registered.keys()].sort(), [...TOOL_NAMES].sort());
  assert.deepEqual(daemon.calls('adapter.caps')[0], { caps: [] });
  assert.ok(fx.log.some(([, lvl, m]) => lvl === 'info' && /会话投递待 sessionController 就绪/.test(m)));
  assert.equal(handle.delivery.controller, null);
  daemon.push(inbound(env()));
  await waitFor(() => handle.stats.inbound === 1);
  await sleep(50);
  assert.equal(handle.stats.delivered, 0); assert.equal(daemon.calls('inbox.ack').length, 0); assert.equal(daemon.calls('session.created').length, 0);
  assert.ok(fx.log.some(([, , m]) => /留在收件箱等待 starling_inbox/.test(m)));
});

test('sessionController 无 create：caps 去掉 sessions.create，task 无绑定时不建会话', async (t) => {
  const { daemon, fx, handle } = await setup(t, { ctxOpts: { noCreate: true }, config: { sessionId: 's-1' } });
  assert.deepEqual(daemon.calls('adapter.caps')[0], { caps: ['sessions.deliver'] });
  daemon.push(inbound(env({ type: 'task', task: { title: 't' } }), { session: null, action: 'create_session' }));
  await waitFor(() => handle.stats.inbound === 1);
  await sleep(50);
  assert.equal(fx.created.length, 0); assert.equal(handle.stats.created, 0);
});

test('inbound note 投递到绑定会话：followup 中继消息、idle 会话 flush、inbox.ack 回执', async (t) => {
  const { daemon, fx, handle } = await setup(t, { ctxOpts: { agents: { 's-1': 'idle' } } });
  const events = [];
  handle.client.on('delivered', (e) => events.push(e));
  daemon.receive(env());
  daemon.push(inbound(env()));
  await waitFor(() => handle.stats.delivered === 1);
  const agent = fx.agents['s-1'];
  assert.equal(agent.calls.length, 1); assert.equal(agent.calls[0][0], 'followup');
  const msg = agent.calls[0][1];
  assert.equal(msg.role, 'user'); assert.ok(msg.content[0].text.startsWith('【starling·入站 note】mid=beta-1')); assert.match(msg.content[0].text, /主题：周报/);
  assert.deepEqual(msg.source, { kind: 'starling', form: 'relay', machine: 'beta', role: 'researcher', mid: 'beta-1', type: 'note' });
  assert.deepEqual(fx.flushes, [agent.session]);
  assert.deepEqual(daemon.calls('inbox.ack'), [{ id: 'beta-1', delivered_to: 'session:s-1', ack: true }]);
  assert.equal(daemon.state.inbox[0].state, 'delivered'); assert.equal(handle.stats.acked, 1); assert.equal(handle.stats.inbound, 1);
  assert.deepEqual(events, [{ id: 'beta-1', type: 'note', sessionId: 's-1', created: false }]);
});

test('task 无绑定会话：创建新会话（cwd／agentPreset／挂工作区）、投递提示词、session.created 回执', async (t) => {
  const { daemon, fx, handle } = await setup(t, { config: { createSession: { cwd: '/w/leo', agentPreset: 'researcher' } } });
  const e = env({ mid: 'task-1', type: 'task', subject: '跑实验', task: { title: '跑实验', prompt: '执行 A 并回报', priority: 'high' } });
  daemon.receive(e);
  daemon.push(inbound(e, { session: null, action: 'create_session' }));
  await waitFor(() => handle.stats.delivered === 1);
  assert.deepEqual(fx.created, [{ cwd: '/w/leo', agentPreset: 'researcher', id: 'new-1' }]);
  assert.deepEqual(fx.attached, [['/w/leo', 'new-1']]);
  const msg = fx.agents['new-1'].calls[0][1];
  assert.match(msg.content[0].text, /【starling·入站 task】mid=task-1/); assert.match(msg.content[0].text, /任务：跑实验（优先级 high）/); assert.match(msg.content[0].text, /提示词：\n执行 A 并回报/);
  assert.equal(msg.source.type, 'task');
  assert.deepEqual(daemon.calls('session.created'), [{ task_id: 'task-1', sessionId: 'new-1' }]);
  assert.deepEqual(daemon.calls('inbox.ack'), [], 'task 新建会话不走 inbox.ack');
  assert.equal(handle.stats.created, 1); assert.equal(handle.stats.acked, 1);
});

test('绑定会话不可达：默认新建会话重投；关闭 fallback 时 emit deliver-failed 且不回执', async (t) => {
  const a = await setup(t, { config: { sessionId: 's-gone' } });
  a.daemon.receive(env({ mid: 'm-1' }));
  a.daemon.push(inbound(env({ mid: 'm-1' }), { session: null }), 'payload.session 为空时回退到配置的 sessionId');
  await waitFor(() => a.handle.stats.delivered === 1);
  assert.equal(a.fx.created.length, 1); assert.equal(a.handle.stats.failed, 1);
  assert.deepEqual(a.daemon.calls('session.created'), [{ task_id: 'm-1', sessionId: 'new-1' }], '新建会话后回执走 session.created');
  assert.deepEqual(a.daemon.calls('inbox.ack'), []);

  const b = await setup(t, { config: { sessionId: 's-gone', createSession: { fallbackOnDeliverFailure: false } } });
  const failed = [];
  b.handle.client.on('deliver-failed', (e) => failed.push(e));
  b.daemon.receive(env({ mid: 'm-2' }));
  b.daemon.push(inbound(env({ mid: 'm-2' }), { session: null }));
  await waitFor(() => b.handle.stats.failed === 1);
  assert.equal(b.handle.stats.delivered, 0); assert.equal(b.fx.created.length, 0); assert.deepEqual(b.daemon.calls('inbox.ack'), []);
  assert.equal(failed.length, 1); assert.equal(failed[0].id, 'm-2'); assert.equal(failed[0].sessionId, 's-gone'); assert.match(failed[0].error, /会话不可达/);
  assert.ok(b.fx.log.some(([, lvl, m]) => lvl === 'warn' && /投递到会话 s-gone 失败/.test(m)));
});

test('createSession 关闭（caps 不含 sessions.create）：无绑定即 deliver-skipped，不投递不回执', async (t) => {
  const { daemon, fx, handle } = await setup(t, { config: { caps: ['sessions.deliver'] } });
  assert.equal(handle.config.createSession.enabled, false);
  const skipped = [];
  handle.client.on('deliver-skipped', (e) => skipped.push(e));
  daemon.push(inbound(env({ mid: 'm-3' }), { session: null }));
  await waitFor(() => handle.stats.inbound === 1);
  await sleep(30);
  assert.deepEqual(skipped, [{ id: 'm-3', type: 'note', reason: 'no-session' }]);
  assert.equal(handle.stats.delivered, 0); assert.equal(fx.created.length, 0); assert.deepEqual(daemon.calls('inbox.ack'), []); assert.equal(fx.resolves, 0);
  assert.deepEqual(daemon.state.adapters[0].caps, ['sessions.deliver']);
});

test('hooks：inbound 返回 false 止步；renderText／deliver／createSession 覆盖默认行为', async (t) => {
  const seen = [];
  const a = await setup(t, {
    ctxOpts: { agents: { 's-1': 'idle' } },
    config: { hooks: {
      inbound: (h) => { seen.push(['inbound', h.payload.id]); return h.payload.raw_type !== 'data'; },
      deliver: (h) => (h.payload.id === 'd-1' ? 's-hook' : undefined),
    } },
  });
  a.daemon.push(inbound(env({ mid: 'x-1', type: 'data' })));
  a.daemon.push(inbound(env({ mid: 'd-1' })));
  a.daemon.push(inbound(env({ mid: 'd-2' })));
  await waitFor(() => a.handle.stats.inbound === 3); await sleep(30);
  assert.deepEqual(seen, [['inbound', 'x-1'], ['inbound', 'd-1'], ['inbound', 'd-2']]);
  assert.equal(a.fx.agents['s-1'].calls.length, 0, 'inbound 返回 false 与 hooks.deliver 覆盖都不投递到默认会话');
  assert.deepEqual(a.daemon.calls('inbox.ack'), [{ id: 'd-1', delivered_to: 'session:s-hook', ack: true }], 'hooks.deliver 返回空即视为已自行处理、不回执');

  const b = await setup(t, {
    ctxOpts: { agents: { 's-custom': 'idle' } },
    config: { hooks: {
      renderText: (p) => '自定义文本<' + p.id + '>',
      createSession: (h) => { seen.push(['createSession', h.payload.id]); return { sessionId: 's-custom' }; },
    } },
  });
  b.daemon.push(inbound(env({ mid: 'c-1', type: 'task', task: { title: 'T', prompt: 'P' } }), { session: null }));
  await waitFor(() => b.handle.stats.delivered === 1);
  assert.deepEqual(seen.at(-1), ['createSession', 'c-1']);
  assert.equal(b.fx.agents['s-custom'].calls[0][1].content[0].text, '自定义文本<c-1>');
  assert.equal(b.fx.created.length, 0, 'hooks.createSession 覆盖时不调用 sessionController.create');
  assert.deepEqual(b.daemon.calls('session.created'), [{ task_id: 'c-1', sessionId: 's-custom' }]);
  assert.equal(b.handle.stats.created, 1);
});

test('ack 配置：onDeliver=false 不回执；sendAck=false 时 inbox.ack 携带 ack:false', async (t) => {
  const a = await setup(t, { ctxOpts: { agents: { 's-1': 'idle' } }, config: { ack: { onDeliver: false } } });
  a.daemon.push(inbound(env({ mid: 'a-1' })));
  await waitFor(() => a.handle.stats.delivered === 1); await sleep(30);
  assert.deepEqual(a.daemon.calls('inbox.ack'), []); assert.equal(a.handle.stats.acked, 0);

  const b = await setup(t, { ctxOpts: { agents: { 's-1': 'idle' } }, config: { ack: { sendAck: false } } });
  b.daemon.receive(env({ mid: 'a-2' }));
  b.daemon.push(inbound(env({ mid: 'a-2' })));
  await waitFor(() => b.handle.stats.acked === 1);
  assert.deepEqual(b.daemon.calls('inbox.ack'), [{ id: 'a-2', delivered_to: 'session:s-1', ack: false }]);
  assert.match(b.fx.agents['s-1'].calls[0][1].content[0].text, /starling_inbox（action=ack，id=a-2）/);
});

test('deliver.mode 透传；tools.exclude；dispose 收尾关闭客户端、注销工具与事件', async (t) => {
  const { fx, handle } = await setup(t, { ctxOpts: { agents: { 's-1': 'running' } }, config: { sessionId: 's-1', deliver: { mode: 'steer' }, tools: { exclude: ['starling_task', 'starling_bind'] } } });
  assert.equal(fx.registered.size, 4); assert.equal(handle.toolNames.length, 4); assert.equal(handle.toolNames.includes('starling_task'), false);
  handle.client.emit('inbound', inbound(env({ mid: 's-1' })));
  await waitFor(() => handle.stats.delivered === 1);
  assert.equal(fx.agents['s-1'].calls[0][0], 'steer'); assert.equal(fx.flushes.length, 0, 'running 会话不 flush');
  assert.ok(handle.client.listenerCount('inbound') >= 1);
  fx.disposeAll();
  assert.equal(fx.registered.size, 0); assert.equal(handle.client.state, 'closed'); assert.equal(handle.client.listenerCount('inbound'), 0); assert.equal(handle.client.listenerCount('link.up'), 0);
});

test('ack／card 类型不投递；多条入站按到达顺序串行投递', async (t) => {
  const { daemon, fx, handle } = await setup(t, { ctxOpts: { agents: { 's-1': 'idle' } } });
  daemon.push(inbound(env({ mid: 'k-1', type: 'ack', re: 'alpha-1' })));
  daemon.push(inbound(env({ mid: 'k-2', type: 'card', card: { title: 'x', body: 'y' } })));
  await waitFor(() => handle.stats.inbound === 2);
  const mids = ['m-1', 'm-2', 'm-3'];
  for (const mid of mids) { daemon.receive(env({ mid, body: '正文' + mid })); daemon.push(inbound(env({ mid, body: '正文' + mid }))); }
  await waitFor(() => handle.stats.delivered === 3);
  assert.deepEqual(fx.agents['s-1'].calls.map((c) => c[1].source.mid), mids);
  assert.deepEqual(daemon.calls('inbox.ack').map((p) => p.id), mids);
});

test('守护进程断开后自动重连并重放 adapter.caps 与绑定', async (t) => {
  const { daemon, handle } = await setup(t, { config: { sessionId: 's-1', autoBind: ['general'] } });
  await daemon.stop();
  await waitFor(() => handle.client.state !== 'connected');
  await sleep(50);
  await daemon.restart();
  await waitFor(() => handle.client.state === 'connected' && daemon.calls('adapter.caps').length === 2 && daemon.state.bindings.length === 1, { timeout: 8000 });
  assert.deepEqual(daemon.calls('adapter.caps').at(-1), { caps: DEFAULT_CAPS });
  assert.deepEqual(daemon.state.adapters.at(-1).caps, DEFAULT_CAPS);
  assert.deepEqual(daemon.calls('bind').at(-1), { role: 'general', sessionId: 's-1', push: true });
  assert.ok(handle.client.stats.disconnects >= 1);
});

test('D-047 绑定落盘：starling_bind 写 bindStateFile；插件重载（新 apply，不配 autoBind）后重放落盘绑定，不必重绑；解绑同步落盘', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'starling-binds-'));
  const file = join(dir, 'plugin-binds.json');
  const first = await setup(t, { config: { sessionId: 's-1', autoBind: ['general'], bindStateFile: file } });
  const res = await first.fx.registered.get('starling_bind').execute({ role: 'ops', session_id: 's-1' });
  assert.deepEqual(res.bindings.map((b) => [b.role, b.sessionId]), [['general', 's-1'], ['ops', 's-1']]);
  const saved = await waitFor(async () => { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; } });
  assert.deepEqual(saved.binds.map((b) => [b.role, b.sessionId, b.push]), [['general', 's-1', true], ['ops', 's-1', true]]);
  assert.equal(typeof saved.savedAt, 'string');
  // 模拟插件重载：旧 adapter 断开、守护进程清掉其绑定；新插件实例只靠落盘文件重放
  for (const e of [...first.fx.effects].reverse()) e.d();
  first.fx.effects.length = 0;
  await waitFor(() => first.daemon.state.bindings.length === 0);
  const fx2 = makeCtx({ agents: { 's-1': 'idle' } });
  t.after(() => { for (const e of [...fx2.effects].reverse()) e.d(); });
  let ready2;
  const readyP = new Promise((r) => { ready2 = r; });
  apply(fx2.ctx, { socketPath: first.daemon.socketPath, machine: 'alpha', bindStateFile: file, hooks: { onReady: ready2 } });
  const handle2 = await readyP;
  await waitFor(() => handle2.client.state === 'connected' && first.daemon.state.bindings.length === 2);
  assert.deepEqual(first.daemon.state.bindings.map((b) => [b.role, b.sessionId, b.push]), [['general', 's-1', true], ['ops', 's-1', true]]);
  await fx2.registered.get('starling_bind').execute({ role: 'ops', action: 'unbind' });
  const saved2 = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(saved2.binds.map((b) => b.role), ['general']);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
});

test('D-047 bindStateFile:null 关闭落盘：starling_bind 不写文件也不告警', async (t) => {
  const { fx } = await setup(t, { config: { sessionId: 's-1', bindStateFile: null } });
  await fx.registered.get('starling_bind').execute({ role: 'ops', session_id: 's-1' });
  assert.equal(fx.log.some(([, lvl]) => lvl === 'warn'), false);
});
