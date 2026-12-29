import { generateKeyPairSync, diffieHellman, createCipheriv, createDecipheriv, hkdfSync, createPublicKey } from 'node:crypto';
import { canonical, sha256Buf, randomHex } from './util.js';

export const PROTO = 'LL/1';
export const HANDSHAKE_WINDOW_MS = 300_000;

export function makeEphemeral() { return generateKeyPairSync('x25519'); }
export const exportPubHex = (kp) => kp.publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
export const importPub = (hex) => createPublicKey({ key: Buffer.from(hex, 'hex'), format: 'der', type: 'spki' });
export const x25519Shared = (ephKp, peerEphPubHex) => diffieHellman({ privateKey: ephKp.privateKey, publicKey: importPub(peerEphPubHex) });

/** hello/hello_ack 结构；sig 覆盖除 sig 外全部字段。 */
export function makeHello({ op = 'hello', machine, role, identityPubHex, ephKp, caps = [], proto = PROTO }, signFn, nowMs = Date.now()) {
  const h = { op, proto, machine, role, idPub: identityPubHex, ephPub: exportPubHex(ephKp), ts: nowMs, nonce: randomHex(16), caps };
  return { ...h, sig: signFn(sha256Buf(canonical(h))) };
}
export function verifyHello(hello, allowPubHex) {
  if (!hello || hello.proto !== PROTO) return 'BAD_PROTO';
  if (Math.abs(Date.now() - hello.ts) > HANDSHAKE_WINDOW_MS) return 'TIME_WINDOW';
  const { sig, ...rest } = hello;
  if (!/^[0-9a-f]{128}$/.test(sig || '')) return 'BAD_SIG_FORMAT';
  const pub = allowPubHex;
  if (!pub) return 'UNKNOWN_PEER';
  if (hello.idPub !== pub) return 'KEY_MISMATCH';
  return null;
}
/** 返回签名是否匹配（供 verifyHello 之后调用）。 */
// 注：verifyHello 只做结构检查；签名校验在 daemon 中用 verifyHex 完成（需要身份公钥 hex）。
export { sha256Buf as helloDigest };
export const helloSignPayload = (hello) => { const { sig, ...rest } = hello; return sha256Buf(canonical(rest)); };

export function deriveKeys(initiatorHello, responderHello, shared) {
  const transcript = canonical({ i: pick(initiatorHello), r: pick(responderHello) });
  const salt = sha256Buf(transcript);
  const okm = Buffer.from(hkdfSync('sha256', shared, salt, 'leo-link LL/1', 64));
  return { c2s: okm.subarray(0, 32), s2c: okm.subarray(32, 64), transcriptHash: salt.toString('hex') };
}
function pick(h) { const { sig, ...rest } = h; return rest; }

/** 单方向 AEAD 流：ChaCha20-Poly1305，nonce = 4 字节 0 + 8 字节大端计数器。 */
export class Cipher {
  constructor(key) { this.key = key; this.counter = 0; this.tagLen = 16; }
  nonce() { const n = Buffer.alloc(12); n.writeBigUInt64BE(BigInt(this.counter++), 4); return n; }
  seal(plaintext) {
    const c = createCipheriv('chacha20-poly1305', this.key, this.nonce());
    const ct = Buffer.concat([c.update(plaintext), c.final()]);
    return Buffer.concat([ct, c.getAuthTag()]);
  }
  open(sealed) {
    if (sealed.length < this.tagLen) throw new Error('CIPHERTEXT_TOO_SHORT');
    const d = createDecipheriv('chacha20-poly1305', this.key, this.nonce());
    d.setAuthTag(sealed.subarray(sealed.length - this.tagLen));
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - this.tagLen)), d.final()]);
  }
}
