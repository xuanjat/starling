import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity } from '../../packages/core/src/identity.js';
import { makeEnvelope, signEnvelope, verifyEnvelope, validateEnvelope, MidAllocator, toRoomText, summaryForSession, LIMITS } from '../../packages/core/src/envelope.js';

const id = generateIdentity();
const alloc = () => new MidAllocator('Asia/Shanghai');
const base = (over = {}) => ({ from: 'nuomi', role: 'lead', to: 'tangyuan', to_role: 'diplomat', type: 'note', subject: 'hello', body: 'world', ...over });
const signed = (over) => signEnvelope(makeEnvelope(base(over), alloc()), id);

test('T1 sign/verify round trip', () => {
  const env = signed();
  assert.deepEqual(validateEnvelope(env), []);
  assert.equal(verifyEnvelope(env, id.publicKeyHex).ok, true);
  assert.equal(verifyEnvelope(env, generateIdentity().publicKeyHex).ok, false);
});
test('T1 tampering any header field breaks signature', () => {
  const env = signed();
  for (const k of ['to', 'body', 'subject', 'type', 'ts', 'ttl_s', 're']) {
    const t = { ...env, [k]: env[k] === undefined ? 'x' : (typeof env[k] === 'number' ? env[k] + 1 : env[k] + 'x') };
    assert.equal(verifyEnvelope(t, id.publicKeyHex).ok, false, 'tampered ' + k);
  }
  const t2 = { ...env, hop: [...env.hop, 'evil'] };
  assert.equal(verifyEnvelope(t2, id.publicKeyHex).ok, false, 'tampered hop');
});
test('T1 mid allocator is monotonic with fixed-width stamp tail', () => {
  const a = alloc();
  const t0 = Date.parse('2026-12-29T12:00:00+08:00');
  const m1 = a.next('nuomi', 'lead', t0), m2 = a.next('nuomi', 'lead', t0), m3 = a.next('nuomi', 'lead', t0 + 1500);
  assert.equal(m1.mid, 'nuomi-lead-20261229T120000');
  assert.equal(m2.mid, 'nuomi-lead-20261229T120001');
  assert.equal(m3.mid, 'nuomi-lead-20261229T120002');
  assert.match(m1.ts, /^2026-12-29T12:00:00\+08:00$/);
  // D-029：mid 尾部是单调逻辑钟，ts 头行始终是真实墙钟——同秒第二条的 ts 不前推
  assert.match(m2.ts, /^2026-12-29T12:00:00\+08:00$/); assert.equal(m2.tsMs, t0); assert.equal(m3.tsMs, t0 + 1500);
  // 持续高速发送时逻辑钟会领先墙钟（唯一性要求），但 ts 始终跟随真实时间
  let last = a; for (let i = 0; i < 500; i++) last = a.next('nuomi', 'lead', t0 + 3000 + i);
  assert.equal(last.tsMs, t0 + 3499); assert.ok(last.mid.endsWith('20261229T120822'), last.mid); // 逻辑钟领先 ≈499 s，ts 不受影响
});
test('T1 validation limits', () => {
  assert.ok(validateEnvelope(signed({ body: 'x'.repeat(LIMITS.bodyBytes + 1) })).includes('BODY_TOO_LARGE'));
  assert.ok(validateEnvelope(signed({ type: 'reply' })).includes('RE_REQUIRED'));
  assert.ok(validateEnvelope(signed({ body: 'my password: hunter2 please' })).some((s) => s.startsWith('CREDENTIAL_LIKE')));
  assert.ok(validateEnvelope(signed({ subject: 's'.repeat(121) })).includes('SUBJECT_TOO_LONG'));
  assert.ok(validateEnvelope({ ...signed(), hop: Array(9).fill('x') }).includes('HOP_LIMIT'));
  assert.ok(validateEnvelope({ ...signed(), ttl_s: 0 }).includes('BAD_TTL'));
  assert.ok(validateEnvelope(signed({ pointer: { path: '/x' } })).includes('POINTER_SHA256_REQUIRED'));
  assert.ok(validateEnvelope(signed({ task: { title: 't', prompt: 'p'.repeat(LIMITS.promptBytes + 1) }, type: 'task' })).includes('PROMPT_TOO_LARGE'));
});
test('T1 room text and session summary', () => {
  const env = signed({ pointer: { path: '/srv/x.md', sha256: 'ab'.repeat(32), bytes: 12 }, body: 'see file' });
  const txt = toRoomText(env);
  assert.match(txt, /^---\nmid: nuomi-lead-\d{8}T\d{6}\nfrom: nuomi\nrole: lead\nto: tangyuan\nts: [^\n]+\ntype: note\n---\n\n【hello】\nsee file\ndata: \/srv\/x.md  sha256=(ab){32}  bytes=12\n$/);
  const s = summaryForSession(signed({ body: 'y'.repeat(2048) }));
  assert.equal(typeof s, 'object');
  assert.ok(Buffer.byteLength(JSON.stringify(s)) <= 2560);
});
