import { sha256Buf, canonical, utf8len, fmtStamp, isoTz, parseStamp } from './util.js';
import { signHex, verifyHex } from './identity.js';

export const VERSION = 1;
export const TYPES = ['ask', 'reply', 'note', 'data', 'ack', 'task', 'card'];
export const LIMITS = { bodyBytes: 2048, subjectChars: 120, promptBytes: 8192, hopMax: 8, cardBytes: 16384, defaultTtlS: 604800 };
const HEADER_KEYS = ['v', 'mid', 'from', 'role', 'to', 'to_role', 'ts', 'type', 're', 'subject', 'body', 'pointer', 'task', 'card', 'ttl_s', 'hop', 'route_hint'];

/** mid 分配器：房间格式 <machine>-<role>-<YYYYMMDDTHHMMSS>，同秒多条时单调前推（见 DECISIONS D-001）。 */
export class MidAllocator {
  constructor(tz = 'Asia/Shanghai') { this.tz = tz; this.last = 0; }
  next(machine, role, nowMs = Date.now()) {
    // mid 尾部时间戳是单调逻辑钟（同一秒内第 n 条 +n s，保证唯一且可比）；ts 头行始终是真实墙钟（D-029）。
    const stamp = Math.max(nowMs, this.last + 1000);
    this.last = stamp;
    return { mid: `${machine}-${role}-${fmtStamp(stamp, this.tz)}`, ts: isoTz(nowMs, this.tz), tsMs: nowMs };
  }
}
export const midStamp = (mid) => { const i = mid.lastIndexOf('-'); return i >= 0 ? mid.slice(i + 1) : mid; };
export const midTsMs = (mid, tz) => parseStamp(midStamp(mid), tz);

export function signPayload(env) { return sha256Buf(canonical(pick(env, HEADER_KEYS))); }
export function signEnvelope(env, identity) { return { ...pick(env, HEADER_KEYS), sig: signHex(identity, signPayload(env)) }; }
export function verifyEnvelope(env, publicKeyHex) {
  if (!env || typeof env !== 'object') return { ok: false, reason: 'NOT_OBJECT' };
  for (const k of ['v', 'mid', 'from', 'role', 'to', 'to_role', 'ts', 'type', 'hop', 'sig']) if (env[k] === undefined) return { ok: false, reason: 'MISSING_' + k.toUpperCase() };
  if (typeof env.sig !== 'string' || env.sig.length !== 128) return { ok: false, reason: 'BAD_SIG_FORMAT' };
  return verifyHex(publicKeyHex, signPayload(env), env.sig) ? { ok: true } : { ok: false, reason: 'BAD_SIG' };
}
function pick(obj, keys) { const o = {}; for (const k of keys) if (obj[k] !== undefined && obj[k] !== null) o[k] = obj[k]; return o; }

const CRED_PATTERNS = [
  /\b(token|password|passwd|secret|api[_-]?key|private[_-]?key)\s*[:=]\s*\S+/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9_-]{20,}/, /\bghp_[A-Za-z0-9]{30,}/, /\bxox[abp]-[A-Za-z0-9-]{10,}/, /\bAKIA[0-9A-Z]{16}\b/
];
export function scanCredentials(text) {
  if (!text) return null;
  for (const re of CRED_PATTERNS) { const m = re.exec(String(text)); if (m) return m[0].slice(0, 40); }
  return null;
}

/** 构造信封（未签名）。 */
export function makeEnvelope(fields, allocator, nowMs = Date.now()) {
  const { mid, ts } = allocator.next(fields.from, fields.role, nowMs);
  const env = {
    v: VERSION, mid, from: fields.from, role: fields.role, to: fields.to, to_role: fields.to_role || 'general', ts, type: fields.type,
    ttl_s: fields.ttl_s ?? LIMITS.defaultTtlS, hop: [fields.from],
  };
  for (const k of ['re', 'subject', 'body', 'pointer', 'task', 'card', 'route_hint']) if (fields[k] !== undefined && fields[k] !== null) env[k] = fields[k];
  return env;
}

export function validateEnvelope(env) {
  const issues = [];
  if (env.v !== VERSION) issues.push('BAD_VERSION');
  if (!TYPES.includes(env.type)) issues.push('BAD_TYPE');
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(env.from || '')) issues.push('BAD_FROM');
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(env.to || '') && env.to !== '*') issues.push('BAD_TO');
  if (!/^[a-z0-9*][a-z0-9_-]{0,31}$/i.test(env.to_role || '')) issues.push('BAD_TO_ROLE');
  if (!/^[A-Za-z0-9_-]+-\d{8}T\d{6}$/.test(env.mid || '')) issues.push('BAD_MID');
  if (!env.mid?.startsWith(`${env.from}-${env.role}-`)) issues.push('MID_PREFIX_MISMATCH');
  if ((env.type === 'reply' || env.type === 'ack') && !env.re) issues.push('RE_REQUIRED');
  if (env.body !== undefined && utf8len(env.body) > LIMITS.bodyBytes) issues.push('BODY_TOO_LARGE');
  if (env.subject !== undefined && String(env.subject).length > LIMITS.subjectChars) issues.push('SUBJECT_TOO_LONG');
  if (env.task) {
    if (utf8len(env.task.prompt || '') > LIMITS.promptBytes) issues.push('PROMPT_TOO_LARGE');
    if (!env.task.title) issues.push('TASK_TITLE_REQUIRED');
  }
  if (env.card && utf8len(JSON.stringify(env.card)) > LIMITS.cardBytes) issues.push('CARD_TOO_LARGE');
  if (env.pointer) { for (const k of ['path', 'sha256', 'bytes']) if (env.pointer[k] === undefined) issues.push('POINTER_' + k.toUpperCase() + '_REQUIRED'); }
  if (!Array.isArray(env.hop) || env.hop.length > LIMITS.hopMax) issues.push('HOP_LIMIT');
  if (!(env.ttl_s > 0 && env.ttl_s <= 30 * 86400)) issues.push('BAD_TTL');
  const cred = scanCredentials([env.subject, env.body, env.task?.prompt].filter(Boolean).join('\n'));
  if (cred) issues.push('CREDENTIAL_LIKE_CONTENT:' + cred.slice(0, 24));
  return issues;
}

/** 房间协议 v1.4 兼容文本（用于镜像到 OV 房间）。 */
export function toRoomText(env) {
  const head = ['---', `mid: ${env.mid}`, `from: ${env.from}`, `role: ${env.role}`, `to: ${env.to}`, `ts: ${env.ts}`, `type: ${env.type}`];
  if (env.re) head.push(`re: ${env.re}`);
  head.push('---');
  const body = [];
  if (env.subject) body.push(`【${env.subject}】`);
  if (env.body) body.push(env.body);
  if (env.pointer) body.push(`data: ${env.pointer.path}  sha256=${env.pointer.sha256}  bytes=${env.pointer.bytes}`);
  return head.join('\n') + '\n\n' + body.join('\n') + '\n';
}

/** 投递给会话的紧凑摘要（O(H)），不含 sig/hop 等机器字段。 */
export function summaryForSession(env, maxBytes = 2560) {
  const o = { mid: env.mid, from: env.from, role: env.role, to: env.to, to_role: env.to_role, ts: env.ts, type: env.type };
  if (env.re) o.re = env.re;
  if (env.subject) o.subject = env.subject;
  if (env.body) o.body = env.body;
  if (env.pointer) o.pointer = env.pointer;
  if (env.task) o.task = { title: env.task.title, priority: env.task.priority, reply_by: env.task.reply_by, prompt: env.task.prompt };
  let s = JSON.stringify(o);
  if (Buffer.byteLength(s) > maxBytes) { if (o.task) o.task.prompt = o.task.prompt.slice(0, 512) + '…(truncated)'; if (o.body) o.body = o.body.slice(0, 256) + '…(truncated)'; s = JSON.stringify(o); }
  return o;
}
