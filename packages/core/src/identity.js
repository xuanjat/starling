import { generateKeyPairSync, sign, verify, createPublicKey, createPrivateKey } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './util.js';

export function generateIdentity() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey, publicKeyHex: publicKey.export({ type: 'spki', format: 'der' }).toString('hex') };
}
export const pubKeyFromHex = (hex) => createPublicKey({ key: Buffer.from(hex, 'hex'), format: 'der', type: 'spki' });
export const signHex = (identity, data) => sign(null, data, identity.privateKey).toString('hex');
export function verifyHex(publicKeyHex, data, sigHex) {
  try { return verify(null, data, pubKeyFromHex(publicKeyHex), Buffer.from(sigHex, 'hex')); } catch { return false; }
}
/** nodekey = sha256(SPKI DER) 前 16 字节 hex */
export const nodekey = (publicKeyHex) => sha256(Buffer.from(publicKeyHex, 'hex')).slice(0, 32);

export function identityPath(dir) { return { priv: join(dir, 'id_ed25519.pem'), pub: join(dir, 'id_ed25519.pub.hex') }; }
export function saveIdentity(dir, identity) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = identityPath(dir);
  writeFileSync(p.priv, identity.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(p.pub, identity.publicKeyHex + '\n', { mode: 0o644 });
  return p;
}
export function loadIdentity(dir) {
  const p = identityPath(dir);
  if (!existsSync(p.priv) || !existsSync(p.pub)) return null;
  const privateKey = createPrivateKey(readFileSync(p.priv, 'utf8'));
  const publicKey = createPublicKey(privateKey);
  const publicKeyHex = publicKey.export({ type: 'spki', format: 'der' }).toString('hex');
  if (publicKeyHex !== readFileSync(p.pub, 'utf8').trim()) throw new Error('identity: pub mismatch');
  return { privateKey, publicKey, publicKeyHex };
}
export function loadOrCreateIdentity(dir) { return loadIdentity(dir) || (saveIdentity(dir, (globalThis.__tmpId = generateIdentity())), globalThis.__tmpId); }
