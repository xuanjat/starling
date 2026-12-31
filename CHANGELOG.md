# 变更记录

格式照 Keep a Changelog，版本号照语义化版本。

## [Unreleased]

- DSH 侧面板：看链路、队列、收件箱。
- 公网节点不经 SSH 转发的直连方案（docs/PUBLIC-NETWORK.md）。

## [0.1.0] - 2026-12-30

首个可用版本。三台真机（nuomi、fantuan、tangyuan）在线运行，97 个测试全绿。

### 新增
- 核心库：Ed25519 身份、信封与签名、SL/1 握手（X25519＋Ed25519，ChaCha20-Poly1305，±300 s 时间窗与 nonce 防重放）、sqlite 存储和路由估计。
- 守护进程 starlingd：unix socket JSON 行 API、持久发件箱（queued→sending→custody→acked→done，退避 5 s→1 h）、逐跳 custody 与端到端 ack、按 ETA＋代价选路（直连／SSH 转发／中继／房间镜像）、keepalive 15 s、custody 超时改路、多播信标与 /24 握手扫描发现、房间文件镜像、节点卡同步。
- 文件传输：分块拉取（512 KB，停等），对端落 `~/.starling/payload/inbox/`，`payload` 子命令查看（D-023）。
- DSH Host 插件 `@starling/dsh-plugin`：全会话可见的六个工具 starling_send／request／task／inbox／bind／status；会话绑定落盘 `~/.starling/plugin-binds.json`，插件重载后自动重放（D-047）；入站投递 followup／steer／inject 三种模式；task 自动建会话。
- MCP 适配器 `@starling/mcp`：stdio 服务器，给 Claude Code、Codex、Gemini CLI、Cursor 用。
- CLI：init／start／status／send／inbox／queue／events／peers／card／discover／scan／payload／pull／log。
- systemd 单元（系统级 starling@、用户级 starling.service）与部署说明。
- 实验 E1–E10 脚本与数据（experiments/），论文 paper/main.pdf 与证据管线（numbers.tex 由 CSV 生成，claims.csv 追溯）。
- 调研报告 research/R0–R4；设计决策 docs/DECISIONS.md（D-001…D-047）。

### 变更
- peers.json 每 10 s 热加载，改白名单不用重启（D-045）。
- 没有直达路由时把在线且带 relay 能力的白名单对端当兜底中继，`policy.fallbackRelay` 可关（D-043）。
- 被限流推迟的消息在 `limits.deferredRetryS`（默认 60 s）后自动二次分发（D-042）。
- 地址写法支持 `tcp://[fe80::…%iface]:4820`；只有 IPv6 的节点监听 `::`（D-038、D-041）。

### 修复
- 100 MB 文件读取放大，9.56 s→2.6 s（D-040）。
- 工具输出丢掉值为 undefined 的键导致 JSON 失真（D-044）。
- CLI 每次调用泄漏一个 error 监听（D-046）。
- 直达链路 custody 重发在超时后反复触发（D-021）。
- card 命令不再驻留拨号造成 link.up 事件刷屏（D-022）。

### 安全
- 正文与附件发送前拦截凭据形态内容（token／key／password）。
- `policy.unknownPeers=closed`，非白名单节点不能建链。
