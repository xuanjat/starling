import { createHash, randomBytes } from 'node:crypto';

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const sha256Buf = (data) => createHash('sha256').update(data).digest();
export const randomHex = (n = 16) => randomBytes(n).toString('hex');
export const utf8len = (s) => Buffer.byteLength(String(s), 'utf8');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 规范化 JSON：按 key 字典序、无空白；非法值抛错以便尽早暴露协议错误。 */
export function sortKeys(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const out = {};
  for (const k of Object.keys(value).sort()) {
    const v = value[k];
    if (v === undefined) continue;
    out[k] = sortKeys(v);
  }
  return out;
}
export function canonical(value) {
  const s = JSON.stringify(sortKeys(value));
  if (s === undefined) throw new Error('canonical: not serializable');
  return s;
}
export function stableStringify(value) { return JSON.stringify(sortKeys(value)); }

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Buffer.isBuffer(v) === false;
}

/** 时区偏移（毫秒）：用 Intl 取 wall-clock，再与 UTC 比较。 */
export function tzOffsetMs(tz, ms) {
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(ms / 1000) * 1000;
}
export function partsInTz(ms, tz) {
  const off = tzOffsetMs(tz, ms);
  const d = new Date(ms + off);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay() === 0 ? 7 : d.getUTCDay(), hh: d.getUTCHours(), mm: d.getUTCMinutes(), ss: d.getUTCSeconds(), off };
}
const p2 = (n) => String(n).padStart(2, '0');
/** 房间协议定宽时间戳 YYYYMMDDTHHMMSS */
export function fmtStamp(ms, tz) {
  const p = partsInTz(ms, tz);
  return `${p.y}${p2(p.mo)}${p2(p.d)}T${p2(p.hh)}${p2(p.mm)}${p2(p.ss)}`;
}
export function parseStamp(stamp, tz) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  if (!m) return NaN;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return guess - tzOffsetMs(tz, guess);
}
/** ISO-8601 带时区偏移，如 2026-12-29T20:40:00+08:00 */
export function isoTz(ms, tz) {
  const p = partsInTz(ms, tz);
  const sign = p.off < 0 ? '-' : '+';
  const ao = Math.abs(p.off) / 60000;
  return `${p.y}-${p2(p.mo)}-${p2(p.d)}T${p2(p.hh)}:${p2(p.mm)}:${p2(p.ss)}${sign}${p2(Math.floor(ao / 60))}:${p2(ao % 60)}`;
}

/** 4 字节大端长度前缀帧编码（外部为 AEAD 密文）。 */
export class FrameCodec {
  constructor(maxFrame = 1 << 20) { this.maxFrame = maxFrame; this.buf = Buffer.alloc(0); }
  encode(payload) {
    const b = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const out = Buffer.allocUnsafe(4 + b.length);
    out.writeUInt32BE(b.length, 0);
    b.copy(out, 4);
    return out;
  }
  /** 送入一段字节，返回完整帧数组。超长帧抛错。 */
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames = [];
    for (;;) {
      if (this.buf.length < 4) break;
      const len = this.buf.readUInt32BE(0);
      if (len > this.maxFrame) throw new Error('FRAME_TOO_LARGE');
      if (this.buf.length < 4 + len) break;
      frames.push(this.buf.subarray(4, 4 + len));
      this.buf = this.buf.subarray(4 + len);
    }
    return frames;
  }
}

export function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
