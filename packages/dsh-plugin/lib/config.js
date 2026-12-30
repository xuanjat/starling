/** 插件配置归一化：缺省值、类型修正与钩子校验。零依赖，手工校验以替代 schemastery 的 Config。 */
import os from 'node:os';
import { join } from 'node:path';
import { defaultSocketPath } from './client.js';
import { DEFAULT_CAPS } from './schema.js';

export const DELIVER_MODES = ['followup', 'steer', 'inject'];

/**
 * @param {any} input cordis.patch.yml 里本插件的 config（原样传入）
 * @returns {ReturnType<typeof normalizeConfig>} 见 README.md「配置项」
 */
export function normalizeConfig(input = {}) {
  if (input == null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('starling 插件配置必须为对象');
  const c = { ...input };
  const caps = uniq(c.caps || DEFAULT_CAPS);
  c.machine = str(c.machine) || os.hostname();
  c.socketPath = str(c.socketPath) || defaultSocketPath(c.machine);
  c.role = str(c.role) || 'general';
  c.caps = caps;
  c.push = c.push !== false;
  c.sessionId = str(c.sessionId) || null;
  c.autoBind = Array.isArray(c.autoBind) ? uniq(c.autoBind.map((r) => str(r) || 'general')) : [];
  // D-047：会话用 starling_bind 做的绑定落盘，插件重载／DSH 重启后自动重放（null 关闭）
  c.bindStateFile = c.bindStateFile === null ? null : (str(c.bindStateFile) || join(os.homedir(), '.starling', 'plugin-binds.json'));
  c.tools = { exclude: uniq(Array.isArray(c.tools?.exclude) ? c.tools.exclude.map(String) : []) };
  c.requestTimeoutMs = positiveInt(c.requestTimeoutMs, 10_000);
  c.connectTimeoutMs = positiveInt(c.connectTimeoutMs, 15_000);
  c.reconnect = { initialMs: positiveInt(c.reconnect?.initialMs, 200), maxMs: positiveInt(c.reconnect?.maxMs, 5000), factor: positiveInt(c.reconnect?.factor, 2) };
  c.ack = { onDeliver: c.ack?.onDeliver !== false, sendAck: c.ack?.sendAck !== false };
  c.createSession = {
    enabled: caps.includes('sessions.create') && c.createSession?.enabled !== false,
    cwd: str(c.createSession?.cwd) || undefined,
    agentPreset: str(c.createSession?.agentPreset) || undefined,
    joinWorkspace: c.createSession?.joinWorkspace !== false,
    fallbackOnDeliverFailure: c.createSession?.fallbackOnDeliverFailure !== false,
  };
  const mode = str(c.deliver?.mode) || 'followup';
  if (!DELIVER_MODES.includes(mode)) throw new Error('starling 配置 deliver.mode 只能为 ' + DELIVER_MODES.join('／'));
  c.deliver = { mode, maxBodyChars: positiveInt(c.deliver?.maxBodyChars, 4000) };
  const hooks = c.hooks && typeof c.hooks === 'object' ? c.hooks : {};
  for (const k of Object.keys(hooks)) if (typeof hooks[k] !== 'function') throw new Error('starling 配置 hooks.' + k + ' 必须为函数');
  c.hooks = hooks;
  return c;
}

const str = (v) => (v === undefined || v === null ? undefined : String(v).trim() || undefined);
function uniq(arr) { return [...new Set(arr.map(String))]; }
function positiveInt(v, d) { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : d; }

export default normalizeConfig;
