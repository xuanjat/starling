import net from 'node:net';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, platform } from 'node:os';

/** 本地 API 地址解析。与 starlingd（daemon/src/config.js）的默认规则保持一致，但不 import daemon 内部文件。
 * 优先级：显式参数 > STARLING_SOCKET > win32 默认 tcp://127.0.0.1:<STARLING_API_PORT|4819>
 * > unix：<XDG_RUNTIME_DIR|/tmp>/starling/<machine>.sock；machine 取 STARLING_MACHINE > <STARLING_HOME|~/.starling>/config.json 的 machine > node。 */
export function resolveSocket(explicit) {
  if (explicit) return String(explicit);
  if (process.env.STARLING_SOCKET) return process.env.STARLING_SOCKET;
  if (platform() === 'win32') return 'tcp://127.0.0.1:' + (Number(process.env.STARLING_API_PORT) || 4819);
  const machine = process.env.STARLING_MACHINE || machineFromConfig() || 'node';
  return join(process.env.XDG_RUNTIME_DIR || '/tmp', 'starling', machine + '.sock');
}
function machineFromConfig() {
  try {
    const file = join(process.env.STARLING_HOME || join(homedir(), '.starling'), 'config.json');
    if (!existsSync(file)) return null;
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    return typeof cfg.machine === 'string' && cfg.machine ? cfg.machine : null;
  } catch { return null; }
}
/** tcp://host:port → {host, port}；其余按 unix socket 路径 → {path}。 */
export function parseAddress(socket) {
  if (socket.startsWith('tcp://')) {
    const hp = socket.slice('tcp://'.length);
    const i = hp.lastIndexOf(':');
    return { host: hp.slice(0, i) || '127.0.0.1', port: Number(hp.slice(i + 1)) };
  }
  return { path: socket };
}
const DISCONNECTED = 'DAEMON_DISCONNECTED: 与 starlingd 的连接已断开（守护进程退出或重启），请重试';
function clientClosedError() { const e = new Error('CLIENT_CLOSED: 客户端已关闭'); e.code = 'CLIENT_CLOSED'; return e; }

/** 最小 JSON 行客户端（starlingd 本地 API）。
 * 请求一行 {id, method, params}，响应一行 {id, ok, result|error[, code]}；服务端还会主动推送 {event, ...}
 * （inbound 事件自带 id 字段，所以必须先按 event 判别，再按 id 匹配响应）。连接断开后下一次 call 自动重连。
 * 事件：emit('event', msg) 与 emit(<event>, msg)；close 时 reject 全部未决请求（code=DAEMON_DISCONNECTED）。 */
export class StarlingClient extends EventEmitter {
  constructor({ socket = resolveSocket(), connectTimeoutMs = 3000, callTimeoutMs = 30000, log = () => {} } = {}) {
    super();
    this.socketPath = socket;
    this.connectTimeoutMs = connectTimeoutMs;
    this.callTimeoutMs = callTimeoutMs;
    this.log = log;
    this.sock = null;
    this.pending = new Map();
    this.seq = 0;
    this.buf = '';
    this.closed = false;
  }
  get connected() { return Boolean(this.sock && this.sock.writable && !this.sock.destroyed); }
  async connect() {
    if (this.closed) throw clientClosedError();
    if (this.connected) return this.sock;
    const { host, port, path } = parseAddress(this.socketPath);
    const sock = port != null ? net.connect({ host, port }) : net.connect(path);
    this.sock = sock;
    this.buf = '';
    sock.setNoDelay(true);
    sock.on('data', (chunk) => this.#onData(chunk));
    sock.on('error', (e) => this.log('debug', 'socket error', e.code || e.message));
    sock.on('close', () => {
      if (this.sock === sock) this.sock = null;
      this.#rejectAll('DAEMON_DISCONNECTED', DISCONNECTED);
      this.emit('close');
    });
    await new Promise((resolve, reject) => {
      const onConnect = () => { clearTimeout(timer); sock.off('error', onError); resolve(); };
      const onError = (e) => { clearTimeout(timer); sock.off('connect', onConnect); reject(this.#down(e)); };
      const timer = setTimeout(() => { sock.off('connect', onConnect); sock.off('error', onError); sock.destroy(); reject(this.#down({ code: 'ETIMEDOUT' })); }, this.connectTimeoutMs);
      sock.once('connect', onConnect);
      sock.once('error', onError);
    });
    this.emit('connect');
    return sock;
  }
  /** 发请求并等待响应。timeoutMs 默认 callTimeoutMs（request 方法请按 wait_s 放宽）。 */
  async call(method, params = {}, { timeoutMs = this.callTimeoutMs } = {}) {
    if (this.closed) throw clientClosedError();
    await this.connect();
    const sock = this.sock;
    const id = 'c' + (++this.seq);
    const line = JSON.stringify({ id, method, params }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        const e = new Error('CALL_TIMEOUT: ' + method + ' 超过 ' + timeoutMs + 'ms 无响应'); e.code = 'CALL_TIMEOUT'; reject(e);
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer, method });
      sock.write(line, (err) => {
        if (!err) return;
        if (this.pending.delete(id)) { clearTimeout(timer); const e = new Error(DISCONNECTED); e.code = 'DAEMON_DISCONNECTED'; reject(e); }
      });
    });
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.#rejectAll('CLIENT_CLOSED', 'CLIENT_CLOSED: 客户端已关闭');
    const s = this.sock;
    this.sock = null;
    if (s) s.destroy();
  }
  #onData(chunk) {
    this.buf += chunk.toString('utf8');
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { this.emit('bad_line', line); continue; }
      this.#onMessage(msg);
    }
  }
  #onMessage(msg) {
    if (msg && typeof msg === 'object' && typeof msg.event === 'string') { this.emit('event', msg); this.emit(msg.event, msg); return; }
    if (msg && msg.id != null && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else { const e = new Error(msg.error || 'DAEMON_ERROR'); e.code = msg.code || null; p.reject(e); }
      return;
    }
    if (msg && msg.ok === false) { const e = new Error(msg.error || 'DAEMON_ERROR'); e.code = msg.code || null; this.emit('notice', e); return; }
    this.emit('unmatched', msg);
  }
  #rejectAll(code, text) {
    for (const [id, p] of this.pending) { this.pending.delete(id); clearTimeout(p.timer); const e = new Error(text); e.code = code; p.reject(e); }
  }
  #down(e) {
    const code = (e && (e.code || e.message)) || 'ECONNREFUSED';
    const err = new Error('DAEMON_DOWN: ' + this.socketPath + ' (' + code + ')。starlingd 未运行或不可达：先执行 starling start；或用 STARLING_SOCKET（unix socket 路径或 tcp://127.0.0.1:4819）指定本地 API 地址');
    err.code = 'DAEMON_DOWN';
    err.cause = e;
    return err;
  }
}
