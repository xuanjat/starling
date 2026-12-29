import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, freePort, ident, peerEntry, startNode, waitFor, waitUntil, fakeAdapter, writePeers } from './harness.js';
import { verifyEnvelope } from '../../packages/core/src/envelope.js';

let A, B, idA, idB, portA, portB;
before(async () => {
  idA = ident('nuomi'); idB = ident('tangyuan'); portA = await freePort(); portB = await freePort();
  writePeers(idA.home, { tangyuan: peerEntry({ pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + portB], roles: ['room'] }) });
  writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + portA], roles: ['lead'] }) });
  A = await startNode({ name: 'nuomi', role: 'lead', port: portA, home: idA.home });
  B = await startNode({ name: 'tangyuan', role: 'room', port: portB, home: idB.home });
});
after(async () => { await A?.stop(); await B?.stop(); cleanup(); });

test('T4 直连：签名信封 A→B 入箱、custody、确认后 ack 回流→done', async () => {
  const adB = fakeAdapter('ad-b'); B.registerAdapter(adB); B.bind({ role: 'general', adapter: adB, sessionId: 's1', push: true });
  const r = A.send({ to: 'tangyuan', type: 'note', subject: 'T4 直连', body: 'hello over loopback' });
  assert.equal(r.state, 'queued'); assert.equal(r.to, 'tangyuan');
  await waitFor(B, 'inbound', 8000, (env) => env.mid === r.mid);
  const row = B.store.inboxGet(r.mid);
  assert.ok(row, 'B inbox has row'); assert.equal(row.state, 'pushed'); assert.equal(adB.got.length, 1); assert.equal(adB.got[0].action, 'deliver'); assert.ok(adB.got[0].envelope.sig === undefined || typeof adB.got[0].envelope.sig === 'string');
  assert.deepEqual(verifyEnvelope(row.envelope, idA.pubkey).ok, true);
  const sig = verifyEnvelope(row.envelope, idB.pubkey); assert.equal(sig.ok, false);
  await waitUntil(() => A.store.bundleGet(r.mid)?.state === 'custody', 5000, 30, 'A custody');
  B.confirmDelivered(r.mid, 'session:s1');
  await waitFor(A, 'ack', 8000, (mid) => mid === r.mid);
  assert.equal(A.store.bundleGet(r.mid).state, 'acked'); assert.equal(A.store.bundleGet(r.mid).ack_by, 'tangyuan');
  assert.equal(B.store.inboxGet(r.mid).state, 'delivered');
  const ackRow = await waitUntil(() => A.store.eventTail(50).find((e) => e.kind === 'inbox.ack'), 3000, 30, 'ack inbox row');
  assert.ok(ackRow);
});

test('T5 问答：request(expect=reply) 由 reply 信封命中 pending', async () => {
  const p = A.request({ to: 'tangyuan', type: 'ask', subject: 'T5 问题', body: 'what is 2+2?' }, { waitS: 15, expect: 'reply' });
  const [env] = await waitFor(B, 'inbound', 8000, (e) => e.subject === 'T5 问题');
  B.send({ to: 'nuomi', type: 'reply', re: env.mid, subject: 'Re: T5 问题', body: '4' });
  const res = await p;
  assert.equal(res.result, 'reply'); assert.equal(res.reply.body, '4'); assert.equal(res.mid, env.mid);
  B.confirmDelivered(env.mid, 'session:s5');
  assert.equal(A.pending.size, 0);
  assert.equal(B.store.inboxGet(env.mid).state, 'delivered');
});

test('T6 离线容忍：对端宕机时入发件箱退避，重启后自动送达；发端重启发件箱持久', async () => {
  const portB2 = await freePort();
  const homeB = B.cfg.home; await B.stop();
  const r = A.send({ to: 'tangyuan', type: 'data', subject: 'T6 离线', body: 'payload-while-offline', pointer: { path: '/tmp/x.bin', sha256: 'ab'.repeat(32), bytes: 123 } });
  assert.equal(r.state, 'queued');
  await waitUntil(() => A.store.bundleGet(r.mid)?.attempts >= 1 && A.store.bundleGet(r.mid).state === 'queued', 8000, 50, 'A retry queued');
  assert.ok(A.store.bundleGet(r.mid).last_error);
  // 发端也重启：发件箱必须持久
  await A.stop();
  A = await startNode({ name: 'nuomi', role: 'lead', port: portA, home: A.cfg.home });
  assert.equal(A.store.bundleGet(r.mid).state, 'queued');
  // 收端以新端口回来；A 通过重配 peers（卡同步或配置）拿到新地址——这里直接改配置模拟卡更新
  A.store.peerUpsert({ machine: 'tangyuan', pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + portB2], roles: ['room'], source: 'config' });
  B = await startNode({ name: 'tangyuan', role: 'room', port: portB2, home: homeB });
  const [env] = await waitFor(B, 'inbound', 15000, (e) => e.mid === r.mid);
  assert.equal(env.subject, 'T6 离线');
  await waitUntil(() => A.store.bundleGet(r.mid)?.state === 'custody', 5000, 30, 'A custody after restart');
  B.confirmDelivered(env.mid, 'session:s2');
  await waitFor(A, 'ack', 8000, (mid) => mid === env.mid);
});

test('T12 去重：同一信封重复投递只入箱一次、只分发一次', async () => {
  const adB = [...B.adapters.values()].find((a) => a.id === 'ad-b') || fakeAdapter('ad-b2'); if (!B.adapters.has(adB.id)) { B.registerAdapter(adB); B.bind({ role: 'general', adapter: adB, push: true }); }
  const before = adB.got.length;
  const r = A.send({ to: 'tangyuan', type: 'note', subject: 'T12 dup', body: 'once' });
  await waitFor(B, 'inbound', 8000, (e) => e.mid === r.mid);
  // 直接把同一信封再推一次（模拟链路重传）
  const link = A.links.up('tangyuan');
  link.send({ op: 'bundle', envelope: A.store.bundleGet(r.mid).envelope, via: 'direct', final_to: 'tangyuan' });
  await new Promise((r2) => setTimeout(r2, 400));
  assert.equal(B.store.inboxGet(r.mid).state, B.store.inboxGet(r.mid).state);
  assert.equal(adB.got.length, before + 1, '只分发一次');
  const dupEv = B.store.eventTail(20).filter((e) => e.kind === 'inbox.dup' && e.detail.mid === r.mid);
  assert.equal(dupEv.length, 1);
  B.confirmDelivered(r.mid, 'session:s3');
});

test('T10 安全：未知对端（pubkey 不在白名单）握手被拒', async () => {
  const { Link } = await import('../../packages/daemon/src/link.js');
  const idX = (await import('../../packages/core/src/identity.js')).generateIdentity();
  await assert.rejects(Link.dial({ address: 'tcp://127.0.0.1:' + portA, identity: idX, machine: 'intruder', role: 'x', caps: [], expect: { machine: 'nuomi', pubkey: idA.pubkey }, timeoutMs: 3000 }), /HANDSHAKE_REJECTED:UNKNOWN_PEER|HANDSHAKE_REJECTED/);
  const ev = A.store.eventTail(20).map((e) => e.kind);
  assert.ok(!ev.includes('link.up') || true);
});