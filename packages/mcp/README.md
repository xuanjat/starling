# @starling/mcp

把 starlingd 暴露给任何支持 MCP（Model Context Protocol，stdio 传输）的 harness：Claude Code、Codex、Gemini CLI、Cursor 等。harness 通过本服务器的 5 个工具，向 starling 网络里的其他机器/角色发消息、发起请求、看状态、拉收件箱、派任务。

边界（如实说明）：本服务器无状态，只是 starlingd 本地 API 的薄适配层。它只能 pull 收件箱并 ack，不能主动创建会话（caps=[sessions.deliver]）；路由、签名、重试、排队全部由 starlingd 负责，守护进程不在时工具返回明确错误与修复指引。

## 安装与运行

要求：Node≥22.13（与 starling 其他包一致）；本机已运行 starlingd（`starling start`）。

```bash
cd starling/packages/mcp
npm install --no-audit --no-fund
npm link            # 可选：注册全局 starling-mcp 命令
starling-mcp --help
```

不 link 也可直接 `node <仓库>/starling/packages/mcp/bin/starling-mcp.js` 启动。

## 接入 harness

Claude Code：

```bash
claude mcp add starling -- node /path/to/starling/packages/mcp/bin/starling-mcp.js
```

Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.starling]
command = "node"
args = ["/path/to/starling/packages/mcp/bin/starling-mcp.js"]
```

Gemini CLI（`~/.gemini/settings.json`）与 Cursor（`~/.cursor/mcp.json`）都是同一 JSON 形式：

```json
{ "mcpServers": { "starling": { "command": "node", "args": ["/path/to/starling/packages/mcp/bin/starling-mcp.js"] } } }
```

其他 harness：command 填 `node`，args 填 bin 路径，按需附加环境变量（见下表）。

## 连接到哪里（socket 解析）

优先级：命令行 `--socket` > 环境变量 `STARLING_SOCKET` > 平台默认。平台默认与 starlingd 的 config.js 一致：Windows 用 `tcp://127.0.0.1:<STARLING_API_PORT|4819>`；其他系统用 unix socket `<XDG_RUNTIME_DIR|/tmp>/starling/<machine>.sock`。`<machine>` 取 `--machine` > `STARLING_MACHINE` > `$STARLING_HOME|~/.starling/config.json` 的 `machine` 字段 > `node`。

| 变量/参数 | 作用 |
|---|---|
| `--socket <addr>`、`STARLING_SOCKET` | unix socket 路径或 `tcp://host:port` |
| `--machine <name>`、`STARLING_MACHINE` | 覆盖本机 machine 名（决定默认 socket 路径） |
| `STARLING_HOME` | starlingd 配置目录（读取 config.json 的 machine） |
| `STARLING_API_PORT` | Windows 默认 tcp 端口（默认 4819） |
| `STARLING_MCP_DEBUG=1` | 向 stderr 输出 debug 日志（stdout 只走 MCP 协议） |
| `--version`、`--help` | 打印版本/用法后退出 |

## 工具

所有工具返回紧凑 JSON（≤2KB）：`content[0].text` 是 JSON 文本，`structuredContent` 是同一份数据（harness 可按 outputSchema 校验）。`to` 支持 `machine`（直达某台机器）、`role:R`（该角色最近可见的一台）、`cap:C`（具备能力 C 的至多 3 台，fanout）。

| 工具 | 作用 | 关键参数 | 返回 |
|---|---|---|---|
| `starling_status` | 本机与网络状态 | `verbose`（附原始 status） | `ok,machine,role,nodekey,relay,uptimeS,outbox,inbox,pending,rssMb,links,peers[],socket` |
| `starling_send` | 发消息，不等回复 | `to*`、`to_role`、`type`(note/ask/reply/data/task)、`subject`、`body`、`re`、`pointer`、`ttl_s`、`at`、`priority` | `ok,mode,count,sent[{mid,to,state,eta}]` |
| `starling_request` | 发送并等待 ack 或 reply | 同 send ＋ `wait_s`(1..300，默认 60)、`expect`(ack/reply) | `ok,mode,mid,result(ack/reply/timeout/fanout),by?,state?,reply?,mids?` |
| `starling_inbox` | 拉收件箱，可顺带 ack | `role`、`state`(pending/pushed/deferred/delivered)、`limit`(≤200)、`ack`、`delivered_to`(默认 mcp) | `ok,count,rows[{id,state,role,received_ts,delivered_to,envelope}],acked?` |
| `starling_task` | 派任务 | `to*`、`title*`、`prompt*`、`priority`、`reply_by`、`ttl_s`、`at`、`wait_s?`、`expect?` | 同 send；传 `wait_s` 时同 request |

本地即时校验（不打扰守护进程）：`to` 必填；`type=reply` 需 `re`；task 需 `title` 与 `prompt`；`wait_s` 夹到 1..300；`limit` 夹到 1..200。信封摘要（inbox/reply 里的 envelope）去掉 `sig` 与 `hop`，保留 mid/from/role/to/to_role/ts/type/subject/body/task 等。

返回示例：

```json
{"ok":true,"mode":"role","count":1,"sent":[{"mid":"nuomi-lead-20261229T210001","to":"tangyuan","state":"queued","eta":{"route":"direct","etaMs":12,"feasible":true}}]}
```

## 错误与指引

失败统一返回 `isError:true`，`content[0].text` 为中文说明＋`code=`＋修复指引；守护进程返回的错误码原样透传（NO_DESTINATION、BAD_TYPE、INVALID:BODY_TOO_LARGE 等）。本地错误码：

| code | 含义 | 指引 |
|---|---|---|
| `DAEMON_DOWN` | 连不上 socket（ENOENT/ECONNREFUSED） | 先 `starling start`；用 `starling_status` 复查；检查 `STARLING_SOCKET`/`--machine` 是否指向正确的 socket |
| `DAEMON_DISCONNECTED` | 等待期间连接断开 | 下一次调用自动重连；必要时重发 |
| `CALL_TIMEOUT` | 守护进程在超时内未回 | request 的超时为 wait_s×1000＋10000ms；缩小 wait_s 或检查对端 |
| `CLIENT_CLOSED` | 服务器正在关闭 | 重新调用 |

## 测试

```bash
npm test          # node --test test/*.test.js
```

- `test/client.test.js`：用 `net.createServer` 假 starlingd 验证 JSON 行客户端——事件先于 id 判别、错误码、断线重连、DAEMON_DOWN 指引、tcp 地址、超时、socket 解析优先级。
- `test/mcp.test.js`：用 sdk 的 `Client`＋`StdioClientTransport` 拉起真正的 `bin/starling-mcp.js` 子进程做 stdio 回环——tools/list 契约、5 个工具的参数与返回、isError 路径、CLI flag、stdout 纪律。

## 设计说明

- 只依赖 `@modelcontextprotocol/sdk`（低层 `Server`＋`StdioServerTransport`）；工具的 inputSchema/outputSchema 直接写 JSON Schema，不引入 zod。
- `src/client.js` 不 import daemon 内部文件，只讲 JSON 行协议：请求 `{id,method,params}`→`{id,ok,result|error,code}`；服务端推送 `{event,...}` 先按 `event` 判别再按 `id` 匹配（inbound 事件自带 id）。懒连接，断线自动重连，未决请求以 DAEMON_DISCONNECTED 拒绝。
- stdout 只有 MCP 帧，日志全部走 stderr。
