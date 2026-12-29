import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../../packages/core/src/store.js';
import { makeEnvelope, MidAllocator, signEnvelope } from '../../packages/core/src/envelope.js';
import { generateIdentity } from '../../packages/core/src/identity.js';

const mk = () => openStore(':memory:');
const env = (type, to, t0) => makeEnvelope({ from: 'nuomi', role: 'lead', to, to_role: 'general', type, body: 'b' }, new MidAllocator(), t0);

test('T3 store bundles: put, update, due ordering by priority then age', () => {
  const s = mk(); const now = Date.now();
  s.bundlePut({ id: 'm-note', envelope: env('note', 'a30', now), to: 'a30', type: 'note', priority: 4, created_ts: now - 5000, updated_ts: now, expires_ts: now + 1e6 });
  s.bundlePut({ id: 'm-ask', envelope: env('ask', 'a30', now + 1000), to: 'a30', type: 'ask', priority: 2, created_ts: now, updated_ts: now, expires_ts: now + 1e6 });
  s.bundlePut({ id: 'm-later', envelope: env('note', 'a30', now + 2000), to: 'a30', type: 'note', priority: 4, created_ts: now, updated_ts: now, expires_ts: now + 1e6, next_try_ts: now + 60000 });
  s.bundlePut({ id: 'm-exp', envelope: env('note', 'a30', now + 3000), to: 'a30', type: 'note', priority: 1, created_ts: now, updated_ts: now, expires_ts: now - 1 });
  const due = s.bundleDue(now, 10).map((r) => r.id);
  assert.deepEqual(due, ['m-ask', 'm-note']);
  assert.equal(s.bundleUpdate('m-ask', { state: 'sending', attempts: 1 }), true);
  assert.equal(s.bundleGet('m-ask').state, 'sending');
  assert.equal(s.bundleGet('m-ask').attempts, 1);
  assert.equal(s.bundleUpdate('nope', { state: 'x' }), false);
  assert.deepEqual(s.bundleList({ state: 'sending' }).map((r) => r.id), ['m-ask']);
  assert.deepEqual(s.bundleList({ to: 'a30', limit: 2 }).length, 2);
  assert.deepEqual(s.bundleCounts(), { queued: 3, sending: 1 });
});
test('T3 store inbox idempotent by mid; peers upsert preserves fields; nonces unique; meta', () => {
  const s = mk(); const now = Date.now();
  assert.equal(s.inboxPut(env('note', 'nuomi', now), 'general'), 1);
  assert.equal(s.inboxPut(env('note', 'nuomi', now), 'general'), 0);
  s.inboxUpdate(s.inboxList()[0].id, { state: 'delivered', delivered_to: 'session-1' });
  assert.equal(s.inboxList({ state: 'delivered' })[0].delivered_to, 'session-1');
  s.peerUpsert({ machine: 'a30', pubkey: 'aa', addresses: ['tcp://1.2.3.4:4820'], roles: ['relay'] });
  s.peerUpsert({ machine: 'a30', card: { caps: ['gpu'] } });
  const p = s.peerGet('a30');
  assert.equal(p.pubkey, 'aa'); assert.deepEqual(p.addresses, ['tcp://1.2.3.4:4820']); assert.deepEqual(p.card, { caps: ['gpu'] });
  s.peerSeen('a30', 123, 45); assert.equal(s.peerGet('a30').last_rtt_ms, 45);
  assert.equal(s.nonceAdd('n1', now), true); assert.equal(s.nonceAdd('n1', now), false);
  s.metaSet('k', { a: 1 }); assert.deepEqual(s.metaGet('k'), { a: 1 });
  s.eventPut('link.up', { machine: 'a30' }); assert.equal(s.eventTail(1)[0].kind, 'link.up'); assert.deepEqual(s.eventTail(1)[0].detail, { machine: 'a30' });
});
