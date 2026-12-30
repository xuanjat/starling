import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderInboundText, makeRelayMessage, deliverToSession, createSessionForTask, SOURCE_KIND } from '../lib/deliver.js';

const payload = {
  event: 'inbound', id: 'beta-1', raw_type: 'note', session: 's-1', action: 'deliver',
  envelope: { mid: 'beta-1', from: 'beta', role: 'researcher', to: 'alpha', to_role: 'general', type: 'note', subject: '周报', body: '正文', re: 'alpha-9', ts: '2026-12-29T12:00:00Z', pointer: { path: '/tmp/x.csv', sha256: 'ab', bytes: 12 } },
};

test('renderInboundText：全角模板、字段缺省即省略、正文截断、自动回执提示', () => {
  const text = renderInboundText(payload);
  assert.ok(text.startsWith('【starling·入站 note】mid=beta-1'));
  assert.match(text, /来源：beta，role=researcher → alpha／general，ts=2026-12-29T12:00:00Z，re=alpha-9/);
  assert.match(text, /主题：周报/); assert.match(text, /正文：\n正文/);
  assert.match(text, /指针：\/tmp\/x\.csv（sha256=ab，12 字节）/);
  assert.match(text, /处理要求：.*starling_send 发送 type=reply、re=beta-1、to=beta/);
  assert.doesNotMatch(text, /starling_inbox/, '自动回执模式下不提示手动 ack');
  const manual = renderInboundText(payload, { autoAck: false });
  assert.match(manual, /starling_inbox（action=ack，id=beta-1）/);
  const task = renderInboundText({ raw_type: 'task', envelope: { mid: 't-1', from: 'beta', type: 'task', task: { title: '跑实验', prompt: '执行 A', priority: 'high', reply_by: '2026-12-30' } } }, { autoAck: false });
  assert.match(task, /任务：跑实验（优先级 high，reply_by 2026-12-30）/); assert.match(task, /提示词：\n执行 A/);
  const minimal = renderInboundText({ envelope: { mid: 'x', from: 'y' } });
  assert.match(minimal, /【starling·入站 note】mid=x/); assert.match(minimal, /来源：y → \?／general/); assert.doesNotMatch(minimal, /主题：|正文：|指针：|任务：/);
  const long = renderInboundText({ envelope: { mid: 'x', from: 'y', body: '字'.repeat(50) } }, { maxBodyChars: 10 });
  assert.match(long, /字{10}…（截断，原文 50 字）/);
  assert.equal(SOURCE_KIND, 'starling');
});

test('makeRelayMessage：role=user、文本块、自定义 source、冻结且每次新 id', () => {
  const m = makeRelayMessage('hello', { machine: 'beta', role: 'researcher', mid: 'beta-1', type: 'note' });
  assert.equal(m.role, 'user');
  assert.deepEqual(m.content, [{ type: 'text', text: 'hello' }]);
  assert.deepEqual(m.source, { kind: 'starling', form: 'relay', machine: 'beta', role: 'researcher', mid: 'beta-1', type: 'note' });
  assert.ok(Object.isFrozen(m));
  assert.notEqual(m.id, makeRelayMessage('x').id);
  assert.deepEqual(makeRelayMessage('x', { machine: undefined, role: null }).source, { kind: 'starling', form: 'relay' });
});

function makeAgent(id, status = 'idle') {
  const calls = [];
  const agent = { id, session: { id }, status, calls };
  for (const m of ['followup', 'steer', 'inject']) agent[m] = (msg) => { calls.push([m, msg]); agent.status = 'running'; };
  return agent;
}
function makeCtx({ agents = {}, createError } = {}) {
  const flushes = [];
  const created = [];
  const attached = [];
  let seq = 0;
  const ctx = {
    get: (name) => (name === 'sessions' ? { flush: async (s) => { flushes.push(s); return true; } } : name === 'workspaceRegistry' ? { resolveByPath: async (cwd) => ({ attachSession: (id) => attached.push([cwd, id]) }) } : undefined),
    logger: () => ({ warn: () => {} }),
    sessionController: {
      resolveAgent: async (id) => (agents[id] ? { agent: agents[id] } : { error: createError || { code: 'session/not-found', message: 'not found' } }),
      create: async (params = {}) => { const id = 'new-' + (++seq); created.push({ ...params, id }); agents[id] = makeAgent(id); return { sessionId: id }; },
    },
  };
  return { ctx, flushes, created, attached };
}

test('deliverToSession：followup／steer／inject 三种模式；idle 会话补 flush；不可达会话抛带 code 的错误', async () => {
  const a = makeAgent('s-1', 'idle');
  const { ctx, flushes } = makeCtx({ agents: { 's-1': a, 's-2': makeAgent('s-2', 'running') } });
  const m = makeRelayMessage('hi');
  const r = await deliverToSession(ctx, 's-1', m, { mode: 'followup' });
  assert.deepEqual(r, { sessionId: 's-1', wasIdle: true, status: 'idle→turn' });
  assert.deepEqual(a.calls, [['followup', m]]);
  assert.deepEqual(flushes, [a.session]);
  await deliverToSession(ctx, 's-2', m, { mode: 'steer' });
  assert.equal(ctx.sessionController.resolveAgent && (await ctx.sessionController.resolveAgent('s-2')).agent.calls[0][0], 'steer');
  assert.equal(flushes.length, 1, 'running 会话不 flush');
  await deliverToSession(ctx, 's-1', m, { mode: 'inject' });
  assert.equal(a.calls.at(-1)[0], 'inject');
  await assert.rejects(deliverToSession(ctx, 'nope', m), (e) => e.code === 'session/not-found' && /会话不可达：nope/.test(e.message));
  await assert.rejects(deliverToSession({ sessionController: {} }, 'x', m), /sessionController 不可用/);
  await assert.rejects(deliverToSession(makeCtx({ createError: { code: 'session/archived' } }).ctx, 'x', m), (e) => e.code === 'session/archived');
});

test('createSessionForTask：create 参数、挂工作区（可关）、异常不致命', async () => {
  const { ctx, created, attached } = makeCtx();
  assert.equal(await createSessionForTask(ctx, { cwd: '/w', agentPreset: 'researcher', joinWorkspace: true }), 'new-1');
  assert.deepEqual(created, [{ cwd: '/w', agentPreset: 'researcher', id: 'new-1' }]);
  assert.deepEqual(attached, [['/w', 'new-1']]);
  assert.equal(await createSessionForTask(ctx, { joinWorkspace: false, cwd: '/w' }), 'new-2');
  assert.equal(attached.length, 1, 'joinWorkspace=false 不挂');
  assert.equal(await createSessionForTask(ctx, {}), 'new-3');
  assert.deepEqual(created.at(-1), { id: 'new-3' });
  await assert.rejects(createSessionForTask({ sessionController: {} }, {}), /sessionController.create 不可用/);
});
