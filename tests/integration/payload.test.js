import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, freePort, ident, peerEntry, startNode, waitFor, waitUntil, fakeAdapter, writePeers } from './harness.js';

// T14：data 指针的文件本体经 SL/1 链路分块拉取（D-023）
let A, B, idA, idB, portA, portB, tmp;
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
before(async () => {
  idA = ident('nuomi'); idB = ident('tangyuan'); portA = await freePort(); portB = await freePort(); tmp = mkdtempSync(join(tmpdir(), 'starling-payload-'));
  writePeers(idA.home, { tangyuan: peerEntry({ pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + portB], roles: ['room'] }) });
  writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + portA], roles: ['lead'] }) });
  A = await startNode({ name: 'nuomi', role: 'lead', port: portA, home: idA.home });
  B = await startNode({ name: 'tangyuan', role: 'room', port: portB, home: idB.home });
});
after(async () => { await A?.stop(); await B?.stop(); cleanup(); });

test('T14 文件本体：sendFile→data 指针→对端自动分块拉取→sha256 一致、payload.ready、收件箱带 local_path', async () => {
  const buf = randomBytes(1_500_000); const path = join(tmp, '报告 v1.bin'); writeFileSync(path, buf);
  const r = await A.sendFile({ to: 'tangyuan', file: path, body: '附件见指针' });
  assert.equal(r.state, 'queued'); assert.equal(A.store.bundleGet(r.mid).envelope.type, 'data'); assert.equal(A.store.bundleGet(r.mid).envelope.pointer.sha256, sha(buf));
  const [ready] = await waitFor(B, 'payload.ready', 10000, (x) => x.mid === r.mid);
  assert.equal(ready.sha256, sha(buf)); assert.equal(ready.bytes, buf.length);
  assert.equal(sha(readFileSync(ready.local_path)), sha(buf));
  assert.equal(B.store.payloadByMid(r.mid).state, 'ready');
  // 发送侧副本落在出站载荷区，指针指向副本
  const b = A.store.bundleGet(r.mid);
  assert.ok(b.envelope.pointer.path.includes('outbox')); assert.ok(existsSync(b.envelope.pointer.path));
  await waitUntil(() => A.store.bundleGet(r.mid)?.state === 'custody', 5000, 30, 'A custody');
});

test('T14b 安全：指针指向发送方出站载荷区之外的文件 → 拒绝 REFUSED，不入载荷区', async () => {
  const secret = join(tmp, 'secret.txt'); writeFileSync(secret, 'top-secret');
  const s = sha(readFileSync(secret));
  const r = A.send({ to: 'tangyuan', type: 'data', subject: 'bad pointer', body: 'x', pointer: { path: secret, sha256: s, bytes: 10 } });
  const [ev] = await waitFor(B, 'payload.failed', 8000, (x) => x.mid === r.mid);
  assert.equal(ev.error, 'REFUSED');
  assert.equal(B.store.payloadByMid(r.mid).state, 'failed');
  assert.ok(A.store.eventTail(50).some((e) => e.kind === 'payload.refused' && e.detail.reason === 'OUTSIDE_SHARE_ROOTS'));
});

test('T14c 关自动拉取：入站 data 留 pending，手动 payload.pull 后 ready', async () => {
  B.cfg.payload.autoPull = false;
  try {
    const buf = randomBytes(300_000); const path = join(tmp, 'manual.bin'); writeFileSync(path, buf);
    const r = await A.sendFile({ to: 'tangyuan', file: path });
    await waitFor(B, 'inbound', 8000, (env) => env.mid === r.mid);
    assert.equal(B.store.payloadByMid(r.mid), null, '自动拉取关闭时不应有载荷行');
    const row = await B.payload.pull(B.store.inboxGet(r.mid).envelope);
    assert.equal(row.state, 'ready'); assert.equal(sha(readFileSync(row.local_path)), sha(buf));
  } finally { B.cfg.payload.autoPull = true; }
});

test('T14e 去重：同一文件再次发送→对端已有同 sha256 文件→仍发 payload.ready(deduped)（D-028）', async () => {
  const buf = randomBytes(70000); const path = join(tmp, 'dup.bin'); writeFileSync(path, buf);
  const r1 = await A.sendFile({ to: 'tangyuan', file: path });
  const [e1] = await waitFor(B, 'payload.ready', 10000, (x) => x.mid === r1.mid); assert.equal(e1.deduped, false);
  const r2 = await A.sendFile({ to: 'tangyuan', file: path, subject: '再发一次' });
  const [e2] = await waitFor(B, 'payload.ready', 10000, (x) => x.mid === r2.mid);
  assert.equal(e2.deduped, true); assert.equal(e2.ms, 0); assert.equal(e2.local_path, e1.local_path);
  const listed = B.store.inboxGet(r2.mid); assert.ok(listed, '第二条也入箱');
  const viaApi = { envelope: listed.envelope, id: r2.mid }; assert.equal(B.store.payloadByMid(r2.mid) || B.store.payloadGet(listed.envelope.pointer.sha256)?.state, 'ready');
});

test('T14d 吞吐：20MB 随机文件回环分块拉取并校验（耗时记录到 stderr）', async () => {
  const buf = randomBytes(20 * 1024 * 1024); const path = join(tmp, 'big.bin'); writeFileSync(path, buf);
  const t0 = Date.now();
  const r = await A.sendFile({ to: 'tangyuan', file: path });
  const [ready] = await waitFor(B, 'payload.ready', 60000, (x) => x.mid === r.mid);
  const ms = Date.now() - t0;
  assert.equal(sha(readFileSync(ready.local_path)), sha(buf));
  process.stderr.write(`T14d 20MB loopback pull ${ms}ms (${(20 * 1024 / ms * 1000).toFixed(0)} MB/s)\n`);
});
