import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StarlingClient, resolveSocket } from './client.js';
import { TOOLS, TOOL_NAMES, describeError } from './tools.js';

export const VERSION = '0.1.0';
export const SERVER_NAME = 'starling-mcp';
export const INSTRUCTIONS = 'starling：跨设备、跨 harness 的 agent 协作数据传输层，本机守护进程 starlingd 是唯一状态持有者。' +
  '用法：先 starling_status 查看 peers（machine/roles/caps/是否在线）；starling_send 发消息（对端离线则排队等待接触窗口），starling_request 发送并等 ack/reply，starling_task 派发任务；' +
  '定期 starling_inbox 拉取发给本机的消息，处理完再用 ack=true 确认。to 支持 machine | role:R | cap:C。边界：MCP 适配器只能拉取（pull），守护进程不会向它推送。';

/** 日志只写 stderr：stdout 是 MCP stdio 通道，绝不能写别的东西。STARLING_MCP_DEBUG=1 时输出 debug 级。 */
export function makeLogger(level = process.env.STARLING_MCP_DEBUG ? 'debug' : 'warn') {
  const lv = { debug: 10, info: 20, warn: 30, error: 40 };
  const cur = lv[level] ?? 20;
  return (name, msg, extra) => {
    if ((lv[name] ?? 20) < cur) return;
    const line = '[' + new Date().toISOString() + '] ' + name.toUpperCase() + ' ' + SERVER_NAME + ' ' + msg + (extra === undefined ? '' : ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)));
    process.stderr.write(line + '\n');
  };
}
const publicTool = ({ run, ...t }) => t;
const toolError = (text) => ({ isError: true, content: [{ type: 'text', text }] });
function checkArgs(tool, args) {
  if (tool.name === 'starling_status' || tool.name === 'starling_inbox') return null;
  if (typeof args.to !== 'string' || !args.to.trim()) return '参数错误：to 必填，写法 machine | role:R | cap:C（例如 tangyuan、role:room、cap:relay）';
  if (tool.name === 'starling_task') {
    if (typeof args.title !== 'string' || !args.title.trim()) return '参数错误：title 必填（任务标题）';
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) return '参数错误：prompt 必填（任务说明）';
  }
  if (args.type === 'reply' && typeof args.re !== 'string') return '参数错误：type=reply 时必须提供 re（被回复消息的 mid）';
  return null;
}

/** 组装 MCP Server：注册 tools/list 与 tools/call，工具异常统一转 isError 文本（含修复指引）。 */
export function createMcpServer({ client, log = makeLogger() } = {}) {
  if (!client) throw new Error('createMcpServer: 缺少 client（StarlingClient）');
  const server = new Server({ name: SERVER_NAME, version: VERSION }, { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS.map(publicTool) }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) return toolError('未知工具：' + name + '（可用：' + TOOL_NAMES.join('、') + '）');
    const args = req.params.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {};
    const bad = checkArgs(tool, args);
    if (bad) return toolError(bad);
    const t0 = Date.now();
    try {
      const out = await tool.run(client, args);
      log('debug', 'tool ok', name + ' ' + (Date.now() - t0) + 'ms');
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    } catch (e) {
      log('warn', 'tool failed', name + ' ' + (e && e.message));
      return toolError(describeError(e));
    }
  });
  return server;
}

export const USAGE = [
  'starling-mcp：把本机 starlingd 暴露为 MCP（stdio）工具：' + TOOL_NAMES.join(' / '),
  '用法：starling-mcp [--socket PATH|tcp://host:port] [--machine NAME] [--version] [--help]',
  '环境变量：STARLING_SOCKET（本地 API 地址）| STARLING_MACHINE（机器名，决定默认 socket）| STARLING_HOME（~/.starling 默认）| STARLING_MCP_DEBUG=1（stderr 日志）',
  '默认 socket：unix $XDG_RUNTIME_DIR/starling/<machine>.sock（无 XDG_RUNTIME_DIR 时 /tmp/starling/）；Windows 为 tcp://127.0.0.1:4819',
].join('\n');
function parseFlags(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--socket' || t === '--machine') o[t.slice(2)] = argv[++i];
    else if (t === '--help' || t === '-h') o.help = true;
    else if (t === '--version' || t === '-v') o.version = true;
    else o._.push(t);
  }
  return o;
}

/** 启动 stdio MCP server（供 bin/starling-mcp.js 调用）。stdio 通道关闭或收到 SIGINT/SIGTERM 时结束，返回的 Promise 随之 resolve。 */
export async function main({ argv = process.argv.slice(2), stdin = process.stdin, stdout = process.stdout } = {}) {
  const flags = parseFlags(argv);
  if (flags.help) { stdout.write(USAGE + '\n'); return; }
  if (flags.version) { stdout.write(VERSION + '\n'); return; }
  if (flags.machine) process.env.STARLING_MACHINE = flags.machine;
  const log = makeLogger();
  const client = new StarlingClient({ socket: resolveSocket(flags.socket), log });
  client.on('event', (ev) => log('debug', 'daemon event', ev.event));
  client.on('bad_line', (line) => log('warn', 'daemon 发来无法解析的行', line.slice(0, 200)));
  client.on('notice', (e) => log('warn', 'daemon 通知', e.message));
  const server = createMcpServer({ client, log });
  const transport = new StdioServerTransport(stdin, stdout);
  await server.connect(transport);
  log('info', 'ready', { socket: client.socketPath, tools: TOOL_NAMES });
  const upstreamOnClose = transport.onclose;
  await new Promise((resolve) => {
    transport.onclose = () => { try { upstreamOnClose && upstreamOnClose(); } finally { client.close().catch(() => {}); resolve(); } };
    const shutdown = () => { client.close().catch(() => {}); resolve(); process.exit(0); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}
