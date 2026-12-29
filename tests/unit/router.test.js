import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffDelay, nextWindowMs, withinWindow, nearWindow, estimateEta, chooseRoute, resolveDestination, sortOutbox, DEFAULT_ROUTING } from '../../packages/core/src/router.js';

const TZ = 'Asia/Shanghai';
const at = (s) => Date.parse(s);
const sched = [{ dow: [1, 2, 3, 4, 5], start: '09:00', end: '10:00', tz: TZ }];

test('T3 backoff sequence caps at 1h', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(backoffDelay), [5000, 15000, 60000, 300000, 900000, 3600000, 3600000]);
});
test('T3 contact plan: next window before/after/inside; weekly; none', () => {
  assert.equal(nextWindowMs(sched, at('2026-12-29T08:00:00+08:00')), at('2026-12-29T09:00:00+08:00')); // 周二
  assert.equal(nextWindowMs(sched, at('2026-12-29T12:00:00+08:00')), at('2026-12-30T09:00:00+08:00'));
  assert.equal(nextWindowMs(sched, at('2026-12-26T12:00:00+08:00')), at('2026-12-28T09:00:00+08:00')); // 周六→周一
  assert.equal(nextWindowMs([], at('2026-12-29T08:00:00+08:00')), null);
  assert.equal(withinWindow(sched, at('2026-12-29T09:30:00+08:00')), true);
  assert.equal(withinWindow(sched, at('2026-12-29T10:00:00+08:00')), false);
  assert.equal(withinWindow([{ dow: [7], start: '23:00', end: '01:00', tz: TZ }], at('2026-12-27T00:30:00+08:00')), true);
  assert.equal(nearWindow(sched, at('2026-12-29T08:59:30+08:00'), 60), true);
  assert.equal(nearWindow(sched, at('2026-12-29T08:30:00+08:00'), 60), false);
});
test('T3 eta estimates and route choice with stickiness', () => {
  const now = at('2026-12-29T12:00:00+08:00');
  const peerOffline = { lastSeenMs: now - 3600_000, online: false, linkUp: false, schedule: sched };
  assert.equal(estimateEta({ kind: 'direct' }, { online: true, linkUp: false, lastSeenMs: now - 1000, rttMs: 5 }, now).etaMs, DEFAULT_ROUTING.connectMs);
  assert.equal(estimateEta({ kind: 'direct' }, { online: true, linkUp: true, lastSeenMs: now, rttMs: 7 }, now).etaMs, 7);
  assert.equal(estimateEta({ kind: 'direct' }, peerOffline, now).etaMs, at('2026-12-30T09:00:00+08:00') - now);
  assert.equal(estimateEta({ kind: 'relay', relayUp: false }, peerOffline, now).feasible, false);
  assert.equal(estimateEta({ kind: 'room' }, peerOffline, now).etaMs, at('2026-12-30T09:00:00+08:00') - now + 300_000);
  // 在线：direct 300ms vs relay 100ms → 选 relay；但当前已是 direct 且 300 ≤ 100*1.5? 否 → 切换到 relay
  const online = { online: true, linkUp: false, lastSeenMs: now, rttMs: 5, schedule: sched };
  const cands = [{ kind: 'direct' }, { kind: 'relay', relayUp: true, relayRttMs: 50 }].map((c) => ({ ...c, ...estimateEta(c, online, now) }));
  const r1 = chooseRoute(cands, { current: null }); assert.equal(r1.kind, 'relay');
  const r2 = chooseRoute(cands, { current: 'direct' }); assert.equal(r2.kind, 'relay'); assert.equal(r2.switched, true);
  // 粘性：direct 在线链路 5ms vs relay 100ms*... current=direct → 保持
  const cands2 = [{ kind: 'direct' }, { kind: 'relay', relayUp: true, relayRttMs: 2 }].map((c) => ({ ...c, ...estimateEta(c, { ...online, linkUp: true, rttMs: 5 }, now) }));
  assert.equal(chooseRoute(cands2, { current: 'direct' }).switched, false);
  // 全不可行
  assert.equal(chooseRoute([{ kind: 'relay', relayUp: false, etaMs: Infinity, feasible: false }]).kind, null);
});
test('T3 destination resolution and outbox ordering', () => {
  const peers = [{ machine: 'a30', roles: ['relay'], caps: ['gpu'], last_seen_ts: 2 }, { machine: 'yuntun', roles: ['diplomat'], caps: [], last_seen_ts: 1 }, { machine: 'nuomi', roles: ['lead'], caps: ['gpu'], last_seen_ts: 3 }];
  assert.deepEqual(resolveDestination('role:diplomat', peers), { mode: 'role', machines: ['yuntun'] });
  assert.deepEqual(resolveDestination('cap:gpu', peers).machines, ['nuomi', 'a30']);
  assert.deepEqual(resolveDestination('a30', peers), { mode: 'machine', machines: ['a30'] });
  const rows = [{ id: 'a', priority: 3, created_ts: 1 }, { id: 'b', priority: 0, created_ts: 9 }, { id: 'c', priority: 3, created_ts: 0 }];
  assert.deepEqual(sortOutbox(rows).map((r) => r.id), ['b', 'c', 'a']);
});
