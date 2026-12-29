import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity, verifyHex } from '../../packages/core/src/identity.js';
import { makeEphemeral, exportPubHex, x25519Shared, makeHello, verifyHello, helloSignPayload, deriveKeys, Cipher, PROTO } from '../../packages/core/src/linkcrypto.js';
import { FrameCodec } from '../../packages/core/src/util.js';

test('T1b handshake: shared secret, key derivation, signatures', () => {
  const A = generateIdentity(), B = generateIdentity();
  const ea = makeEphemeral(), eb = makeEphemeral();
  const ha = makeHello({ machine: 'nuomi', role: 'lead', identityPubHex: A.publicKeyHex, ephKp: ea }, (d) => signWith(A, d));
  const hb = makeHello({ machine: 'a30', role: 'relay', identityPubHex: B.publicKeyHex, ephKp: eb }, (d) => signWith(B, d));
  assert.equal(verifyHello(ha, A.publicKeyHex), null);
  assert.equal(verifyHello(ha, B.publicKeyHex), 'KEY_MISMATCH');
  assert.equal(verifyHello({ ...ha, proto: 'LL/0' }, A.publicKeyHex), 'BAD_PROTO');
  assert.equal(verifyHello({ ...ha, ts: Date.now() - 400_000 }, A.publicKeyHex), 'TIME_WINDOW');
  assert.equal(verifyHello(ha, null), 'UNKNOWN_PEER');
  assert.equal(verifyHex(A.publicKeyHex, helloSignPayload(ha), ha.sig), true);
  const sa = x25519Shared(ea, exportPubHex(eb)), sb = x25519Shared(eb, exportPubHex(ea));
  assert.deepEqual(sa, sb);
  const ka = deriveKeys(ha, hb, sa), kb = deriveKeys(ha, hb, sb);
  assert.deepEqual(ka.c2s, kb.c2s); assert.deepEqual(ka.s2c, kb.s2c); assert.equal(ka.transcriptHash, kb.transcriptHash);
  const tx = new Cipher(ka.c2s), rx = new Cipher(kb.c2s);
  const sealed = tx.seal(Buffer.from('hello 汤圆'));
  assert.deepEqual(rx.open(sealed).toString(), 'hello 汤圆');
  const bad = Buffer.from(sealed); bad[0] ^= 1;
  assert.throws(() => new Cipher(kb.c2s).open(bad));
  assert.throws(() => new Cipher(kb.s2c).open(sealed));
});
function signWith(id, digest) { const { sign } = process.getBuiltinModule('node:crypto'); return sign(null, digest, id.privateKey).toString('hex'); }

test('T1b frame codec across arbitrary chunk boundaries', () => {
  const fc = new FrameCodec(1024);
  const enc = new FrameCodec();
  const stream = Buffer.concat([enc.encode('{"a":1}'), enc.encode(Buffer.alloc(300, 7)), enc.encode('x')]);
  for (const size of [1, 3, 7, 64, 4096]) {
    const out = []; const dec = new FrameCodec(1024);
    for (let i = 0; i < stream.length; i += size) out.push(...dec.push(stream.subarray(i, i + size)));
    assert.equal(out.length, 3); assert.equal(out[0].toString(), '{"a":1}'); assert.equal(out[1].length, 300); assert.equal(out[2].toString(), 'x');
  }
  assert.throws(() => new FrameCodec(16).push(enc.encode('aaaaaaaaaaaaaaaaaaaaaaaaaaaaa')));
});
