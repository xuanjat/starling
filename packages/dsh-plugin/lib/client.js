/**
 * starling 守护进程（starlingd）JSON 行协议客户端。
 *
 * 协议：每行一个 JSON 对象。请求 {id,method,params}，响应 {id,ok:true,result} 或 {id,ok:false,error,code}；
 * 服务端推送 {event:'inbound'|'link.up'|'link.down'|'ack'|'custody'|'delivered'|'card',...}。
 *
 * 零依赖，仅用 node:net／node:events。断线后按指数退避重连，重连成功自动重放 adapter.caps 与 bind，
 * 因为守护进程以「连接」为单位登记适配器，连接断开即丢失绑定。
 */
import net from 'node:net';
import os from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';

export class StarlingError extends Error {
  constructor(code, message, extra) {
    super(message || code);
    this.name = 'StarlingError';
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

export const METHODS = [
  'status', 'send', 'request', 'inbox.list', 'inbox.ack', 'session.created', 'bind', 'adapter.caps',
  'unbind', 'peers', 'card.publish', 'link.open', 'link.close', 'queue.list', 'events.tail', 'ping', 'payload.list', 'payload.pull',
];

/** 守护进程默认 socket 路径：$STARLING_SOCKET ＞ 配置 ＞ $XDG_RUNTIME_DIR/starling/<machine>.sock（Windows 为 tcp://127.0.0.1:4819）。 */
export function defaultSocketPath(machine = os.hostname()) {
  if (process.env.STARLING_SOCKET) return process.env.STARLING_SOCKET;
  if (process.platform === 'win32') return 'tcp://127.0.0.1:4819';
  return join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'starling', machine + '.sock');
}

/** 把 socketPath 解析为 net.connect 参数；支持 unix 路径与 tcp://host:port。 */
export function parseAddress(socketPath) {
  if (/^tcp:\/\//i.test(socketPath)) {
    const u = new URL(socketPath);
    return { host: u.hostname || '127.0.0.1', port: Number(u.port) || 4819 };
  }
  return { path: socketPath };
}

/** 逐行切分器：容忍 \n 与 \r\n，跨 chunk 的多字节字符由 StringDecoder 兜底。 */
export class LineSplitter {
  constructor(onLine) {
    this.decoder = new StringDecoder('utf8');
    this.rest = '';
    this.onLine = onLine;
  }
  write(buf) {
    this.rest += this.decoder.write(buf);
    return this.#drain(false);
  }
  end() {
    this.rest += this.decoder.end();
    return this.#drain(true);
  }
  #drain(flush) {
    const out = [];
    let i;
    while ((i = this.rest.indexOf('\n')) >= 0) {
      const line = this.rest.slice(0, i).replace(/\r$/, '');
      this.rest = this.rest.slice(i + 1);
      if (line.trim()) { out.push(line); this.onLine?.(line); }
    }
    if (flush && this.rest.trim()) { out.push(this.rest.replace(/\r$/, '')); this.onLine?.(this.rest.replace(/\r$/, '')); this.rest = ''; }
    return out;
  }
}

export class StarlingClient extends EventEmitter {
  #afterConnectChain = Promise.resolve();

  constructor(opts = {}) {
    super();
    this.socketPath = opts.socketPath || defaultSocketPath(opts.machine);
    this.address = parseAddress(this.socketPath);
    this.logger = opts.logger || null;
    this.requestTimeoutMs = intOr(opts.requestTimeoutMs, 10_000);
    this.connectTimeoutMs = intOr(opts.connectTimeoutMs, 15_000);
    this.reconnect = { initialMs: 200, maxMs: 5000, factor: 2, ...(opts.reconnect || {}) };
    this.maxLineBytes = intOr(opts.maxLineBytes, 16 * 1024 * 1024);
    this.state = 'idle';
    this.socket = null;
    this.pending = new Map();
    this.caps = [];
    this.binds = new Map();
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.connectStartedAt = 0;
    this.stats = { connects: 0, disconnects: 0, requests: 0, pushes: 0, protocolErrors: 0 };
  }

  get connected() { return this.state === 'connected'; }
  get closed() { return this.state === 'closed'; }

  log(level, ...args) { this.logger?.[level]?.(...args); }

  /** 开始连接（幂等）。断线后自动重连直到 close()。 */
  start() {
    if (this.state !== 'idle') return this;
    this.#connect();
    return this;
  }

  /** 停止重连、关闭连接，所有在途请求以 CLOSED 拒绝。 */
  async close() {
    this.state = 'closed';
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const err = new StarlingError('CLOSED', 'starling client closed');
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      sock.removeAllListeners();
      await new Promise((resolve) => { sock.once('close', resolve); sock.destroy(); });
    }
    this.emit('close');
  }

  #connect() {
    this.state = 'connecting';
    this.connectStartedAt = Date.now();
    let sock;
    try {
      sock = net.connect(this.address);
    } catch (e) {
      this.#scheduleReconnect(e);
      return;
    }
    this.socket = sock;
    sock.setNoDelay(true);
    const splitter = new LineSplitter((line) => this.#onLine(line, sock));
    let buffered = 0;
    sock.on('connect', () => {
      if (this.socket !== sock) return void sock.destroy();
      buffered = 0;
      this.state = 'connected';
      this.reconnectAttempts = 0;
      this.stats.connects++;
      this.emit('connected', { socketPath: this.socketPath });
      this.#afterConnectChain = this.#afterConnectChain.then(() => this.#replayRegistration()).catch((e) => this.log('warn', 'starling 重放注册失败：', e.message));
    });
    sock.on('data', (chunk) => {
      if (this.socket !== sock) return;
      buffered += chunk.length;
      if (buffered > this.maxLineBytes) { this.stats.protocolErrors++; this.log('error', 'starling 单行超过上限，断开重连'); sock.destroy(); return; }
      splitter.write(chunk);
    });
    sock.on('error', (e) => { if (this.socket === sock) this.log('warn', 'starling socket 错误：', e.message); });
    this.emit('connecting', { socketPath: this.socketPath, attempt: this.reconnectAttempts });
    sock.on('close', () => {
      if (this.socket !== sock) return;
      this.socket = null;
      splitter.end();
      this.#onDisconnected();
    });
    sock.on('end', () => { if (this.socket === sock) sock.destroy(); });
    // 守护进程长时间无响应（半开连接）兜底
    setTimeout(() => { if (this.socket === sock && this.state === 'connecting') sock.destroy(); }, this.connectTimeoutMs).unref?.();
  }

  #onDisconnected() {
    if (this.state === 'closed') return;
    const wasConnected = this.state === 'connected';
    this.state = 'connecting';
    this.stats.disconnects++;
    const err = new StarlingError('DISCONNECTED', 'starling daemon disconnected');
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
    if (wasConnected) this.emit('disconnected', { socketPath: this.socketPath });
    this.#scheduleReconnect();
  }

  #scheduleReconnect(e) {
    if (this.state === 'closed') return;
    clearTimeout(this.reconnectTimer);
    const delay = this.#backoffMs();
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; if (this.state !== 'closed') this.#connect(); }, delay);
    this.emit('reconnect-scheduled', { attempt: this.reconnectAttempts, delayMs: delay, error: e?.message });
  }

  #backoffMs() {
    const { initialMs, maxMs, factor } = this.reconnect;
    const base = Math.min(maxMs, initialMs * Math.pow(factor, this.reconnectAttempts));
    this.reconnectAttempts++;
    return Math.round(base * (0.75 + Math.random() * 0.5));
  }

  async #replayRegistration() {
    // 始终登记（caps 可为空：宿主无 sessionController 时只做收发与事件），让守护进程知道本适配器在线
    await this.request('adapter.caps', { caps: this.caps }, { timeoutMs: 5000 });
    for (const b of this.binds.values()) await this.request('bind', { role: b.role, sessionId: b.sessionId, push: b.push }, { timeoutMs: 5000 });
    this.emit('ready', { binds: this.binds.size, caps: this.caps.length });
  }

  #onLine(line, sock) {
    let obj;
    try { obj = JSON.parse(line); } catch (e) { this.stats.protocolErrors++; this.emit('protocol-error', { line: line.slice(0, 200), error: e.message }); return; }
    if (obj && typeof obj === 'object' && obj.event) {
      this.stats.pushes++;
      this.emit('event', obj.event, obj);
      this.emit(obj.event, obj);
      return;
    }
    if (obj && obj.id !== undefined && this.pending.has(obj.id)) {
      const p = this.pending.get(obj.id);
      this.pending.delete(obj.id);
      clearTimeout(p.timer);
      if (obj.ok) p.resolve(obj.result);
      else p.reject(new StarlingError(obj.code || 'DAEMON_ERROR', obj.error || 'daemon error', { method: p.method }));
      return;
    }
    this.emit('unmatched', obj);
  }

  /** 等待连接建立（或超时），供 request 在断线期间排队。 */
  #waitConnected(timeoutMs) {
    if (this.state === 'connected') return Promise.resolve();
    if (this.state === 'closed') return Promise.reject(new StarlingError('CLOSED', 'starling client closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new StarlingError('NOT_CONNECTED', 'starling daemon 未连接：' + this.socketPath)); }, timeoutMs);
      const onOk = () => { cleanup(); resolve(); };
      const onFail = () => { cleanup(); reject(new StarlingError('CLOSED', 'starling client closed')); };
      const cleanup = () => { clearTimeout(timer); this.off('connected', onOk); this.off('close', onFail); };
      this.once('connected', onOk);
      this.once('close', onFail);
    });
  }

  /**
   * 发起一次 API 调用，成功返回 result，失败抛 StarlingError（code 取自守护进程，如 NO_DESTINATION:x）。
   * @param {string} method 方法名，见 METHODS
   * @param {object} params 参数
   * @param {{timeoutMs?:number, signal?:AbortSignal}} opts timeoutMs 缺省 requestTimeoutMs；signal 中止时以 ABORTED 拒绝
   */
  async request(method, params = {}, opts = {}) {
    if (typeof method !== 'string' || !method) throw new StarlingError('BAD_METHOD', 'method 必填');
    const signal = opts.signal;
    if (signal?.aborted) throw new StarlingError('ABORTED', '请求已中止');
    await this.#waitConnected(opts.connectTimeoutMs ?? this.connectTimeoutMs);
    if (signal?.aborted) throw new StarlingError('ABORTED', '请求已中止');
    if (this.state === 'closed') throw new StarlingError('CLOSED', 'starling client closed');
    if (!this.socket || this.state !== 'connected') throw new StarlingError('NOT_CONNECTED', 'starling daemon 未连接：' + this.socketPath);
    const id = randomUUID();
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    this.stats.requests++;
    return new Promise((resolve, reject) => {
      const onAbort = () => { this.pending.delete(id); clearTimeout(timer); reject(new StarlingError('ABORTED', '请求已中止', { method })); };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        reject(new StarlingError('TIMEOUT', method + ' 超过 ' + timeoutMs + 'ms 未响应', { method }));
      }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { signal?.removeEventListener('abort', onAbort); resolve(v); }, reject: (e) => { signal?.removeEventListener('abort', onAbort); reject(e); }, timer, method });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.socket.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  // ---- 适配器登记（随连接重放） ----

  /** 声明本适配器能力（如 ['sessions.deliver','sessions.create']），守护进程据此派发 task。 */
  async setCaps(caps) {
    this.caps = [...new Set(caps)];
    await this.request('adapter.caps', { caps: this.caps }, { timeoutMs: 5000 });
    return this.caps;
  }

  /**
   * 把某个会话绑定到角色推送。sessionId 为 null 时守护进程按 action=create_session 派发。
   * @returns {Promise<{role:string,sessionId:string|null,push:boolean,caps:string[]}>}
   */
  async bind({ role = 'general', sessionId = null, push = true, caps } = {}) {
    const params = { role: String(role || 'general'), sessionId: sessionId || null, push: push !== false };
    if (Array.isArray(caps)) params.caps = caps;
    await this.request('bind', params, { timeoutMs: 5000 });
    this.binds.set(params.role, params);
    this.emit('binds-changed', this.bindings());
    return { ...params, caps: caps || this.caps };
  }

  /** 解除某角色的绑定；守护进程的 unbind 会清掉本连接全部绑定，因此随后重放其余角色。 */
  async unbind(role) {
    await this.request('unbind', {}, { timeoutMs: 5000 });
    this.binds.delete(role);
    for (const b of this.binds.values()) await this.request('bind', { role: b.role, sessionId: b.sessionId, push: b.push }, { timeoutMs: 5000 });
    this.emit('binds-changed', this.bindings());
  }

  bindings() { return [...this.binds.values()].map((b) => ({ ...b })); }

  /** 只登记、不发送：在 start() 之前预置 caps／绑定，连接建立后由重放逻辑统一发送。 */
  trackCaps(caps) { this.caps = [...new Set(caps.map(String))]; return this.caps; }
  trackBind({ role = 'general', sessionId = null, push = true } = {}) { const b = { role: String(role), sessionId: sessionId || null, push: push !== false }; this.binds.set(b.role, b); return b; }

  // ---- 便捷方法 ----

  ping() { return this.request('ping', {}, { timeoutMs: 5000 }); }
  status() { return this.request('status'); }
  send(params, opts) { return this.request('send', params, opts); }
  /** 守护进程侧等待 ack 或 reply；waitS ≤300。 */
  requestAndWait(params, { waitS = 60, expect = 'ack' } = {}, opts = {}) {
    const w = Math.max(0, Math.min(Number(waitS) || 60, 300));
    const timeoutMs = (opts.timeoutMs ?? Math.max(this.requestTimeoutMs, w * 1000 + 5000));
    return this.request('request', { ...params, wait_s: w, expect }, { ...opts, timeoutMs });
  }
  inboxList(params = {}) { return this.request('inbox.list', params); }
  /** 确认投递：ack=true 时守护进程向源端回 ack（re=mid）。 */
  inboxAck({ id, deliveredTo = null, ack = true } = {}) { return this.request('inbox.ack', { id, delivered_to: deliveredTo || null, ack }, { timeoutMs: 5000 }); }
  /** task 已创建会话：守护进程记 delivered 并回 ack。 */
  sessionCreated({ id, sessionId } = {}) { return this.request('session.created', { task_id: id, sessionId }, { timeoutMs: 5000 }); }
}

function intOr(v, d) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : d; }

export default StarlingClient;
