import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync, copyFileSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream';

const pipe = promisify(pipeline);

function fileSha256(path) {
  return new Promise((res, rej) => { const h = createHash('sha256'); const s = createReadStream(path); s.on('error', rej); s.on('data', (d) => h.update(d)); s.on('end', () => res(h.digest('hex'))); });
}

/**
 * 载荷管理（D-023）：语义信道只走指针，文件本体在 SL/1 链路上按块拉取（stop-and-wait）。
 * 发送侧：prepareOutbound(path) 把文件复制进 payload.dir/outbox/<sha256>-<name>，指针指向该副本；只允许分享 shareRoots 内的文件。
 * 接收侧：pull(env) 向 env.from 逐块拉取 → 落 payload.dir/inbox/<sha256>.part → 校验 sha256 → 改名 <sha256>-<name>。
 */
export class PayloadManager {
  constructor({ node, cfg, store, log }) {
    this.node = node; this.cfg = cfg; this.store = store; this.log = log;
    this.dir = cfg.payload.dir; this.inboxDir = join(this.dir, 'inbox'); this.outboxDir = join(this.dir, 'outbox');
    for (const d of [this.inboxDir, this.outboxDir]) mkdirSync(d, { recursive: true });
    this.active = new Map(); // sha256 → Promise
    this.waiters = new Map(); // pull id → {resolve, reject, timer}
    this.handles = new Map(); // path → {fd, size, ts}（D-040：按块 readSync，句柄复用，120 s 闲置后重开）
  }

  /** 关闭全部出站文件句柄（节点 stop 时调用）。 */
  closeHandles() { for (const h of this.handles.values()) { try { closeSync(h.fd); } catch {} } this.handles.clear(); }

  /** 本机路径是否在允许分享的根目录内（解析后的真实路径）。 */
  shareable(path) {
    const abs = resolvePath(path);
    return this.cfg.payload.shareRoots.some((root) => abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep));
  }

  /** 发送侧：把本机文件纳入出站载荷区并生成指针。 */
  async prepareOutbound(path) {
    const abs = resolvePath(path);
    const st = statSync(abs);
    if (!st.isFile()) throw new Error('PAYLOAD_NOT_FILE:' + abs);
    if (st.size > this.cfg.payload.maxBytes) throw new Error('PAYLOAD_TOO_LARGE:' + st.size);
    const sha256 = await fileSha256(abs);
    const name = basename(abs).replace(/[^\w.\-() \u4e00-\u9fff]/g, '_').slice(0, 120) || 'file';
    let local = abs;
    if (!this.shareable(abs)) {
      local = join(this.outboxDir, sha256.slice(0, 16) + '-' + name);
      if (!existsSync(local)) { const tmp = local + '.part'; copyFileSync(abs, tmp); renameSync(tmp, local); }
    }
    this.store.payloadPut({ sha256, bytes: st.size, local_path: local, state: 'shared' });
    return { pointer: { path: local, sha256, bytes: st.size, name }, local_path: local };
  }

  /** 发送侧：应答 pull 帧。只给「已投递信封所引用且在 shareRoots 内」的文件。 */
  async serve(link, req) {
    const fail = (error) => { try { link.send({ op: 'pull_err', id: req.id, error }); } catch {} };
    if (!req || typeof req.sha256 !== 'string' || typeof req.path !== 'string') return fail('BAD_REQUEST');
    if (!this.shareable(req.path)) { this.store.eventPut('payload.refused', { sha256: req.sha256, path: req.path, by: link.remoteMachine, reason: 'OUTSIDE_SHARE_ROOTS' }); return fail('REFUSED'); }
    const row = this.store.bundleGet(req.mid) || this.store.inboxGet(req.mid);
    if (!row || !row.envelope || !row.envelope.pointer || row.envelope.pointer.sha256 !== req.sha256) { this.store.eventPut('payload.refused', { sha256: req.sha256, mid: req.mid, by: link.remoteMachine, reason: 'NOT_REFERENCED' }); return fail('NOT_REFERENCED'); }
    let st; try { st = statSync(req.path); } catch { return fail('NOT_FOUND'); }
    if (!st.isFile()) return fail('NOT_FILE');
    const offset = Number(req.offset) || 0, len = Math.min(Number(req.len) || this.cfg.payload.chunkBytes, this.cfg.payload.chunkBytes);
    if (offset >= st.size) { try { link.send({ op: 'pull_ok', id: req.id, offset, data: '', total: st.size, eof: true }); } catch {} return; }
    const n = Math.min(len, st.size - offset);
    // D-040：每块只读 n 字节。原先每块 readFileSync 整文件再 subarray，100 MB×200 块＝20 GB 读放大，1 GbE 实测只有 10.5 MB/s。
    let h = this.handles.get(req.path);
    if (h && (h.size !== st.size || Date.now() - h.ts > 120000)) { try { closeSync(h.fd); } catch {} this.handles.delete(req.path); h = null; }
    if (!h) { h = { fd: openSync(req.path, 'r'), size: st.size, ts: Date.now() }; this.handles.set(req.path, h); }
    h.ts = Date.now();
    const buf = Buffer.allocUnsafe(n); const read = readSync(h.fd, buf, 0, n, offset);
    const data = read === n ? buf : buf.subarray(0, read);
    try { link.send({ op: 'pull_ok', id: req.id, offset, data: data.toString('base64'), total: st.size, eof: offset + read >= st.size }); } catch (e) { this.log('debug', 'pull_ok send failed', e.message); }
  }

  onChunk(obj) { const w = this.waiters.get(obj.id); if (!w) return; this.waiters.delete(obj.id); clearTimeout(w.timer); if (obj.op === 'pull_err') w.reject(new Error(obj.error || 'PULL_ERR')); else w.resolve(obj); }

  #ask(link, req, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = randomBytes(8).toString('hex');
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error('CHUNK_TIMEOUT')); }, timeoutMs);
      this.waiters.set(id, { resolve, reject, timer });
      try { link.send({ op: 'pull', id, ...req }); } catch (e) { clearTimeout(timer); this.waiters.delete(id); reject(e); }
    });
  }

  /** 接收侧：为一条 data 信封拉取载荷（幂等；并发只跑一次）。 */
  pull(env, { link = null } = {}) {
    const ptr = env && env.pointer; if (!ptr || !ptr.sha256) return Promise.resolve(null);
    const sha256 = ptr.sha256;
    const done = this.store.payloadGet(sha256);
    if (done && done.state === 'ready') { this.#announce(env, done, 0, true); return Promise.resolve(done); } // 内容寻址去重：同文件再次送达也要发 payload.ready（D-028）
    if (this.active.has(sha256)) return this.active.get(sha256).then((row) => { if (row && row.state === 'ready') this.#announce(env, row, 0, true); return row; });
    const p = this.#pull(env, link).finally(() => this.active.delete(sha256));
    this.active.set(sha256, p);
    return p;
  }

  /** 发 payload.ready（事件表 + 日志 + 节点事件）。deduped=true 表示本地已有同 sha256 文件，未走网络。 */
  #announce(env, row, ms, deduped) {
    const sha256 = row.sha256, total = row.bytes, local = row.local_path, from = env.from;
    this.store.eventPut('payload.ready', { mid: env.mid, sha256, bytes: total, local_path: local, from, ms, deduped });
    this.log('info', 'payload ready' + (deduped ? ' (deduped)' : ''), { mid: env.mid, sha256: sha256.slice(0, 12), bytes: total, ms });
    this.node.emit('payload.ready', { mid: env.mid, sha256, bytes: total, local_path: local, from, ms, deduped });
  }

  async #pull(env, link) {
    const ptr = env.pointer; const sha256 = ptr.sha256; const from = env.from;
    this.store.payloadPut({ sha256, mid: env.mid, bytes: ptr.bytes, state: 'pulling', ts: this.store.payloadGet(sha256)?.ts });
    const started = Date.now();
    let total = Number(ptr.bytes) || 0;
    try {
      if (total > this.cfg.payload.maxBytes) throw new Error('PAYLOAD_TOO_LARGE:' + total);
      if (!link || link.state !== 'up') link = this.node.links.up(from) || (await this.node.links.acquire(from, { reason: 'payload' }));
      const part = join(this.inboxDir, sha256 + '.part');
      const out = createWriteStream(part, { flags: 'w' });
      let offset = 0; const chunk = this.cfg.payload.chunkBytes;
      while (true) {
        if (Date.now() - started > this.cfg.payload.timeoutS * 1000) throw new Error('PULL_TIMEOUT');
        const r = await this.#ask(link, { mid: env.mid, sha256, path: ptr.path, offset, len: chunk }, this.cfg.payload.perChunkTimeoutMs);
        const buf = Buffer.from(r.data || '', 'base64');
        if (buf.length) { await new Promise((res, rej) => out.write(buf, (e) => (e ? rej(e) : res()))); offset += buf.length; }
        if (typeof r.total === 'number') total = r.total;
        if (r.eof || (r.data === '' && offset >= total)) break;
      }
      await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
      if (offset !== total) throw new Error('SIZE_MISMATCH:' + offset + '/' + total);
      const got = await fileSha256(part);
      if (got !== sha256) { unlinkSync(part); throw new Error('SHA256_MISMATCH'); }
      const name = (ptr.name || basename(ptr.path || 'file')).replace(/[^\w.\-() \u4e00-\u9fff]/g, '_').slice(0, 120) || 'file';
      const local = join(this.inboxDir, sha256.slice(0, 16) + '-' + name);
      renameSync(part, local);
      this.store.payloadPut({ sha256, mid: env.mid, bytes: total, local_path: local, state: 'ready', ts: this.store.payloadGet(sha256)?.ts });
      const row = this.store.payloadGet(sha256);
      this.#announce(env, row, Date.now() - started, false);
      return row;
    } catch (e) {
      const retriable = /CHUNK_TIMEOUT|LINK_DOWN|ECONN|PULL_TIMEOUT|NO_ROUTE|ETIMEDOUT/.test(e.message);
      this.store.payloadPut({ sha256, mid: env.mid, bytes: ptr.bytes, state: retriable ? 'pending' : 'failed', error: e.message, ts: this.store.payloadGet(sha256)?.ts });
      this.store.eventPut('payload.' + (retriable ? 'pending' : 'failed'), { mid: env.mid, sha256, from, error: e.message });
      this.node.emit('payload.failed', { mid: env.mid, sha256, from, error: e.message, retriable });
      this.log('warn', 'payload ' + (retriable ? 'pending' : 'failed'), { mid: env.mid, error: e.message });
      return this.store.payloadGet(sha256);
    }
  }

  /** 入站 data 信封：自动拉取（不阻塞分发）。 */
  schedulePull(env) { if (!this.cfg.payload.autoPull) return; this.pull(env).catch((e) => this.log('warn', 'payload pull', e.message)); }

  /** 守护进程巡检：对 pending 载荷在源机可达时重试。 */
  resume() {
    for (const row of this.store.payloadList({ state: 'pending', limit: 50 })) {
      if (this.active.has(row.sha256)) continue;
      const inbox = row.mid ? this.store.inboxGet(row.mid) : null; const env = inbox && inbox.envelope;
      if (!env || !this.node.links.up(env.from)) continue;
      this.schedulePull(env);
    }
  }
}
