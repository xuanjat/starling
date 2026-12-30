import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { normalizeConfig, DELIVER_MODES } from '../lib/config.js';
import { DEFAULT_CAPS, TYPES } from '../lib/schema.js';

test('normalizeConfig：缺省值与来源顺序', () => {
  const c = normalizeConfig();
  assert.equal(c.machine, os.hostname());
  assert.equal(c.socketPath, process.env.STARLING_SOCKET || (process.env.XDG_RUNTIME_DIR || os.tmpdir()) + '/starling/' + os.hostname() + '.sock');
  assert.equal(c.role, 'general');
  assert.deepEqual(c.caps, DEFAULT_CAPS);
  assert.equal(c.push, true); assert.equal(c.sessionId, null); assert.deepEqual(c.autoBind, []); assert.deepEqual(c.tools, { exclude: [] });
  assert.equal(c.requestTimeoutMs, 10_000); assert.equal(c.connectTimeoutMs, 15_000);
  assert.deepEqual(c.reconnect, { initialMs: 200, maxMs: 5000, factor: 2 });
  assert.deepEqual(c.ack, { onDeliver: true, sendAck: true });
  assert.deepEqual(c.createSession, { enabled: true, cwd: undefined, agentPreset: undefined, joinWorkspace: true, fallbackOnDeliverFailure: true });
  assert.deepEqual(c.deliver, { mode: 'followup', maxBodyChars: 4000 });
  assert.deepEqual(c.hooks, {});
  assert.deepEqual(normalizeConfig(null).role, 'general');
  assert.deepEqual(normalizeConfig(undefined).caps, DEFAULT_CAPS);
});

test('normalizeConfig：显式配置、caps 决定 createSession.enabled、非法值', () => {
  const c = normalizeConfig({ machine: 'yuntun', socketPath: '/tmp/y.sock', role: 'ops', caps: ['sessions.deliver'], push: false, sessionId: 's-9', autoBind: ['a', 'a', 'b'], tools: { exclude: ['starling_task'] }, requestTimeoutMs: 3000, connectTimeoutMs: 0, reconnect: { initialMs: 5 }, ack: { sendAck: false }, createSession: { enabled: true, cwd: '/w', agentPreset: 'p', joinWorkspace: false }, deliver: { mode: 'steer', maxBodyChars: 100 }, hooks: { onReady: () => {} } });
  assert.equal(c.machine, 'yuntun'); assert.equal(c.socketPath, '/tmp/y.sock'); assert.equal(c.role, 'ops'); assert.equal(c.push, false); assert.equal(c.sessionId, 's-9');
  assert.deepEqual(c.autoBind, ['a', 'b']); assert.deepEqual(c.tools.exclude, ['starling_task']);
  assert.equal(c.requestTimeoutMs, 3000); assert.equal(c.connectTimeoutMs, 15_000, '非法值回退默认');
  assert.deepEqual(c.reconnect, { initialMs: 5, maxMs: 5000, factor: 2 });
  assert.deepEqual(c.ack, { onDeliver: true, sendAck: false });
  assert.equal(c.createSession.enabled, false, 'caps 不含 sessions.create 时强制关闭');
  assert.equal(c.createSession.cwd, '/w'); assert.equal(c.createSession.agentPreset, 'p'); assert.equal(c.createSession.joinWorkspace, false);
  assert.deepEqual(c.deliver, { mode: 'steer', maxBodyChars: 100 });
  assert.equal(typeof c.hooks.onReady, 'function');
  assert.equal(normalizeConfig({ caps: DEFAULT_CAPS, createSession: { enabled: false } }).createSession.enabled, false);
  assert.deepEqual(DELIVER_MODES, ['followup', 'steer', 'inject']);
  assert.deepEqual(TYPES, ['ask', 'reply', 'note', 'data', 'ack', 'task', 'card']);
});

test('normalizeConfig：非法输入报错', () => {
  assert.throws(() => normalizeConfig([]), /必须为对象/);
  assert.throws(() => normalizeConfig('x'), /必须为对象/);
  assert.throws(() => normalizeConfig({ deliver: { mode: 'teleport' } }), /deliver.mode 只能为 followup／steer／inject/);
  assert.throws(() => normalizeConfig({ hooks: { inbound: 'nope' } }), /hooks.inbound 必须为函数/);
});
