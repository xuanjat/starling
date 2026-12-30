import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS bundles (
  id TEXT PRIMARY KEY, envelope TEXT NOT NULL, state TEXT NOT NULL, to_machine TEXT NOT NULL, type TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 1, created_ts INTEGER NOT NULL, updated_ts INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  next_try_ts INTEGER NOT NULL DEFAULT 0, last_error TEXT, route TEXT, custody_by TEXT, ack_by TEXT, expires_ts INTEGER NOT NULL,
  session TEXT, meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_bundles_due ON bundles(state, next_try_ts);
CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY, envelope TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', role TEXT NOT NULL DEFAULT 'general',
  received_ts INTEGER NOT NULL, delivered_to TEXT, delivered_ts INTEGER, acked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_inbox_state ON inbox(state, role);
CREATE TABLE IF NOT EXISTS peers (
  machine TEXT PRIMARY KEY, pubkey TEXT, card TEXT, addresses TEXT, roles TEXT, caps TEXT, relay TEXT, schedule TEXT,
  last_seen_ts INTEGER NOT NULL DEFAULT 0, last_rtt_ms INTEGER, source TEXT, updated_ts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS payloads (
  sha256 TEXT PRIMARY KEY, mid TEXT, bytes INTEGER NOT NULL, local_path TEXT, state TEXT NOT NULL,
  error TEXT, ts INTEGER NOT NULL, updated_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payloads_mid ON payloads(mid);
`;

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;');
    this.db.exec(SCHEMA);
    this.q = {
      bundlePut: this.db.prepare('INSERT OR REPLACE INTO bundles (id,envelope,state,to_machine,type,priority,created_ts,updated_ts,attempts,next_try_ts,last_error,route,custody_by,ack_by,expires_ts,session,meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),
      bundleGet: this.db.prepare('SELECT * FROM bundles WHERE id=?'),
      bundleUpdate: this.db.prepare('UPDATE bundles SET state=?, updated_ts=?, attempts=?, next_try_ts=?, last_error=?, route=?, custody_by=?, ack_by=?, session=?, meta=? WHERE id=?'),
      bundleDue: this.db.prepare("SELECT * FROM bundles WHERE state='queued' AND next_try_ts<=? AND expires_ts>? ORDER BY priority ASC, created_ts ASC LIMIT ?"),
      bundleList: this.db.prepare('SELECT * FROM bundles WHERE (? IS NULL OR state=?) AND (? IS NULL OR to_machine=?) ORDER BY created_ts DESC LIMIT ?'),
      bundleCounts: this.db.prepare('SELECT state, COUNT(*) n FROM bundles GROUP BY state'),
      bundleAckable: this.db.prepare("SELECT id FROM bundles WHERE state IN ('custody','sending') AND id=?"),
      inboxPut: this.db.prepare('INSERT OR IGNORE INTO inbox (id,envelope,state,role,received_ts) VALUES (?,?,?,?,?)'),
      inboxGet: this.db.prepare('SELECT * FROM inbox WHERE id=?'),
      inboxList: this.db.prepare("SELECT * FROM inbox WHERE (? IS NULL OR state=?) AND (? IS NULL OR role=?) ORDER BY received_ts ASC LIMIT ?"),
      inboxUpdate: this.db.prepare('UPDATE inbox SET state=?, delivered_to=?, delivered_ts=?, acked=? WHERE id=?'),
      inboxCounts: this.db.prepare('SELECT state, COUNT(*) n FROM inbox GROUP BY state'),
      peerUpsert: this.db.prepare('INSERT INTO peers (machine,pubkey,card,addresses,roles,caps,relay,schedule,source,updated_ts) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(machine) DO UPDATE SET pubkey=COALESCE(excluded.pubkey,pubkey), card=COALESCE(excluded.card,card), addresses=COALESCE(excluded.addresses,addresses), roles=COALESCE(excluded.roles,roles), caps=COALESCE(excluded.caps,caps), relay=COALESCE(excluded.relay,relay), schedule=COALESCE(excluded.schedule,schedule), source=COALESCE(excluded.source,source), updated_ts=excluded.updated_ts'),
      peerSeen: this.db.prepare('UPDATE peers SET last_seen_ts=?, last_rtt_ms=? WHERE machine=?'),
      peerGet: this.db.prepare('SELECT * FROM peers WHERE machine=?'),
      peerAll: this.db.prepare('SELECT * FROM peers ORDER BY machine'),
      noncePut: this.db.prepare('INSERT OR IGNORE INTO nonces (nonce,ts) VALUES (?,?)'),
      noncePurge: this.db.prepare('DELETE FROM nonces WHERE ts<?'),
      eventPut: this.db.prepare('INSERT INTO events (ts,kind,detail) VALUES (?,?,?)'),
      eventTail: this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?'),
      metaGet: this.db.prepare('SELECT value FROM meta WHERE key=?'),
      metaSet: this.db.prepare('INSERT OR REPLACE INTO meta (key,value) VALUES (?,?)'),
      payloadPut: this.db.prepare('INSERT OR REPLACE INTO payloads (sha256,mid,bytes,local_path,state,error,ts,updated_ts) VALUES (?,?,?,?,?,?,?,?)'),
      payloadGet: this.db.prepare('SELECT * FROM payloads WHERE sha256=?'),
      payloadByMid: this.db.prepare('SELECT * FROM payloads WHERE mid=? ORDER BY ts DESC LIMIT 1'),
      payloadList: this.db.prepare("SELECT * FROM payloads WHERE (? IS NULL OR state=?) ORDER BY ts DESC LIMIT ?"),
      payloadUpdate: this.db.prepare('UPDATE payloads SET state=?, local_path=COALESCE(?,local_path), error=?, updated_ts=? WHERE sha256=?'),
      payloadCounts: this.db.prepare('SELECT state, COUNT(*) n FROM payloads GROUP BY state'),
    };
  }
  close() { try { this.db.close(); } catch {} }

  bundlePut(row) { this.q.bundlePut.run(row.id, JSON.stringify(row.envelope), row.state || 'queued', row.to, row.type, row.priority ?? 1, row.created_ts, row.updated_ts, row.attempts || 0, row.next_try_ts || 0, row.last_error || null, row.route || null, row.custody_by || null, row.ack_by || null, row.expires_ts, row.session || null, row.meta ? JSON.stringify(row.meta) : null); }
  bundleGet(id) { return rowToEnv(this.q.bundleGet.get(id)); }
  bundleUpdate(id, patch) {
    const cur = this.bundleGet(id); if (!cur) return false;
    const n = { ...cur, ...patch, updated_ts: Date.now() };
    this.q.bundleUpdate.run(n.state, n.updated_ts, n.attempts, n.next_try_ts, n.last_error ?? null, n.route ?? null, n.custody_by ?? null, n.ack_by ?? null, n.session ?? null, n.meta ? JSON.stringify(n.meta) : null, id);
    return true;
  }
  bundleDue(nowMs, limit = 50) { return this.q.bundleDue.all(nowMs, nowMs, limit).map(rowToEnv); }
  bundleList({ state, to, limit = 50 } = {}) { return this.q.bundleList.all(state ?? null, state ?? null, to ?? null, to ?? null, limit).map(rowToEnv); }
  bundleCounts() { return Object.fromEntries(this.q.bundleCounts.all().map((r) => [r.state, r.n])); }

  inboxPut(env, role = env.to_role || 'general') { return Number(this.q.inboxPut.run(env.mid, JSON.stringify(env), 'pending', role, Date.now()).changes); }
  inboxGet(id) { return rowToEnv(this.q.inboxGet.get(id)); }
  inboxList({ state, role, limit = 50 } = {}) { return this.q.inboxList.all(state ?? null, state ?? null, role ?? null, role ?? null, limit).map(rowToEnv); }
  inboxUpdate(id, patch) { const c = this.inboxGet(id); if (!c) return false; this.q.inboxUpdate.run(patch.state ?? c.state, 'delivered_to' in patch ? patch.delivered_to : (c.delivered_to ?? null), 'delivered_ts' in patch ? patch.delivered_ts : (c.delivered_ts ?? null), patch.acked ?? c.acked ?? 0, id); return true; }
  inboxCounts() { return Object.fromEntries(this.q.inboxCounts.all().map((r) => [r.state, r.n])); }

  peerUpsert(p) {
    const j = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
    this.q.peerUpsert.run(p.machine, p.pubkey ?? null, j(p.card), j(p.addresses), j(p.roles), j(p.caps), j(p.relay), j(p.schedule), p.source ?? 'config', Date.now());
    return this.peerGet(p.machine);
  }
  peerSeen(machine, ts, rtt) { this.q.peerSeen.run(ts, rtt ?? null, machine); }
  peerGet(machine) { const r = this.q.peerGet.get(machine); return r ? peerRow(r) : null; }
  peerAll() { return this.q.peerAll.all().map(peerRow); }
  nonceAdd(nonce, ts) { return Number(this.q.noncePut.run(nonce, ts).changes) === 1; }
  noncePurge(beforeMs) { this.q.noncePurge.run(beforeMs); }
  eventPut(kind, detail) { this.q.eventPut.run(Date.now(), kind, typeof detail === 'string' ? detail : JSON.stringify(detail)); }
  eventTail(limit = 50) { return this.q.eventTail.all(limit).map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, detail: safeParse(r.detail) })); }
  metaGet(k) { const r = this.q.metaGet.get(k); return r ? safeParse(r.value) : undefined; }
  metaSet(k, v) { this.q.metaSet.run(k, JSON.stringify(v)); }
  payloadPut(row) { this.q.payloadPut.run(row.sha256, row.mid || null, row.bytes, row.local_path || null, row.state || 'pending', row.error || null, row.ts || Date.now(), Date.now()); return row; }
  payloadGet(sha256) { return this.q.payloadGet.get(sha256) || null; }
  payloadByMid(mid) { return this.q.payloadByMid.get(mid) || null; }
  payloadList({ state = null, limit = 50 } = {}) { return this.q.payloadList.all(state, state, limit); }
  payloadUpdate(sha256, patch) { this.q.payloadUpdate.run(patch.state, patch.local_path ?? null, patch.error ?? null, Date.now(), sha256); }
  payloadCounts() { return Object.fromEntries(this.q.payloadCounts.all().map((r) => [r.state, r.n])); }
}
function safeParse(s) { if (s == null) return s; try { return JSON.parse(s); } catch { return s; } }
function rowToEnv(r) { if (!r) return null; return { ...r, envelope: safeParse(r.envelope), meta: safeParse(r.meta) }; }
function peerRow(r) { if (!r) return null; const o = { ...r }; for (const k of ['card', 'addresses', 'roles', 'caps', 'relay', 'schedule']) o[k] = safeParse(o[k]); return o; }
export const openStore = (path) => new Store(path);
