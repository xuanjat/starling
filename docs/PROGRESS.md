# 进度日志（leo-link）

## 2026-12-29
- 20:32 调研 R1–R4 落盘（协议框架 / 激光星间链路 / LAN·WAN 传输方案 / DSH 插件机制）。
- 20:40 规格 SPEC-leolink-v0.1 与工程计划 ENGINEERING-PLAN 落盘；项目代号 leo-link（LL/1）。
- 20:50 M1 核心库 packages/core：util / identity / envelope / linkcrypto / store / router，单测 13/13。
- 21:05 M2 守护进程 packages/daemon：LeolinkNode（发件箱/收件箱/决策器/中继）、LinkManager（建链、常驻重连）、ApiServer（unix socket JSON 行）、CLI leolink。集成测试 9/9（直连、问答、离线退避、去重、未知对端拒绝、中继、中继拒绝、role 寻址、节点卡）。
- 21:13 CLI 端到端 tests/e2e/cli_e2e.sh PASS（两个真实守护进程、ask→inbox→ack→acked、离线 task→重启→custody、card.publish→peers/events）。
- 21:16 **跨机部署**：nuomi（Ubuntu 26.04 / Node 24，系统级 `leolink@dsh`）⇄ a30（Node 22，用户级 `leolink.service`＋linger），地址 `ssh://a30` 复用既有 SSH 通道；链路 RTT 10–21 ms，rss 77 MB。
- 21:18 tests/e2e/wan_a30.sh PASS：在线往返 acked、a30 宕机→退避→恢复→自动送达 custody、nuomi 重启后链路自愈。
- 21:21 子代理交付：R0 调研总报告（25 281 B，9 节）；MCP 适配器 packages/mcp（18 测试全过，官方 sdk，5 工具）。
- 21:28 **LAN 发现与房间兜底**：discovery.js（签名多播信标＋主动握手扫描）、roommirror.js（同步夹镜像）；node 接入（beacon/scan→peers 补地址；attempts≥3 不可达→room；sweep()）。集成测试 +3（T11 多播、T11b 扫描、T-room 房间）→ 全套 25/25。
- 21:28 nuomi 实测：ufw 拦多播（D-012）→ 加扫描兜底；`leolink scan --subnet 192.168.50` 3.5s 扫完 /24，无邻居（当前 LAN 无第二节点）。
- 进行中：DSH Host 插件（plugin-impl 写域 packages/dsh-plugin）。
