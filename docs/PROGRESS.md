# 进度日志（starling）

## 2026-12-29
- 20:32 调研 R1–R4 落盘（协议框架 / 激光星间链路 / LAN·WAN 传输方案 / DSH 插件机制）。
- 20:40 规格 SPEC-starling-v0.1 与工程计划 ENGINEERING-PLAN 落盘；项目代号 starling（SL/1）。
- 20:50 M1 核心库 packages/core：util / identity / envelope / linkcrypto / store / router，单测 13/13。
- 21:05 M2 守护进程 packages/daemon：StarlingNode（发件箱/收件箱/决策器/中继）、LinkManager（建链、常驻重连）、ApiServer（unix socket JSON 行）、CLI starling。集成测试 9/9（直连、问答、离线退避、去重、未知对端拒绝、中继、中继拒绝、role 寻址、节点卡）。
- 21:13 CLI 端到端 tests/e2e/cli_e2e.sh PASS（两个真实守护进程、ask→inbox→ack→acked、离线 task→重启→custody、card.publish→peers/events）。
- 21:16 **跨机部署**：nuomi（Ubuntu 26.04 / Node 24，系统级 `starling@dsh`）⇄ a30（Node 22，用户级 `starling.service`＋linger），地址 `ssh://a30` 复用既有 SSH 通道；链路 RTT 10–21 ms，rss 77 MB。
- 21:18 tests/e2e/wan_a30.sh PASS：在线往返 acked、a30 宕机→退避→恢复→自动送达 custody、nuomi 重启后链路自愈。
- 21:21 子代理交付：R0 调研总报告（25 281 B，9 节）；MCP 适配器 packages/mcp（18 测试全过，官方 sdk，5 工具）。
- 21:28 **LAN 发现与房间兜底**：discovery.js（签名多播信标＋主动握手扫描）、roommirror.js（同步夹镜像）；node 接入（beacon/scan→peers 补地址；attempts≥3 不可达→room；sweep()）。集成测试 +3（T11 多播、T11b 扫描、T-room 房间）→ 全套 25/25。
- 21:28 nuomi 实测：ufw 拦多播（D-012）→ 加扫描兜底；`starling scan --subnet 192.168.50` 3.5s 扫完 /24，无邻居（当前 LAN 无第二节点）。
- 进行中：DSH Host 插件（plugin-impl 写域 packages/dsh-plugin）。
- 21:34 **MCP 适配器真实守护进程 e2e** tests/e2e/mcp_real.mjs PASS：spawn starling-mcp（stdio）→ listTools 5 工具 → starling_status（machine nuomi，peer a30 link up）→ starling_send 到 a30 → 1.2s 后 custody → starling_inbox。证明任意 MCP 客户端（Claude Code / Codex / Gemini CLI / Cursor）在本机即可复用守护进程。
- 22:02 **DSH Host 插件实机安装**：plugin_manager install_bundle（本地目录链接）→ application:applied；本会话 PTC SDK 即刻刷新出 starling_send/request/status/inbox/bind/task 六工具（无需新会话）。
- 22:03 实机出站：starling_bind（本会话绑 general）→ starling_send note 到 a30 → 4s 内 custody（经 ssh://a30 链路）。
- 22:03–22:04 实机入站：a30 CLI 回 reply → 推送到本插件 → 投递到本会话（followup，source.kind=starling）；a30 发 to_role=worker 的 task（无绑定）→ 插件 createSession 新建会话 session-e6c61a1f（cwd /home/dsh）→ 新会话 agent 执行并 starling_send reply → a30 收件箱收到「Re:starling首个跨机task」。跨 harness 任务闭环 ≈31s（含 LLM 推理）。
- 22:08 实机 starling_request：CLI 直连 4.4s 得 result:ack；插件路径 4s 得 {result:"ack",by:"a30"}（D-017 修复后用后台任务确认）。注意：同一 run_code 内 tool 调用串行执行，等待型工具不能用同一程序里的 bash 做对端动作（已记手册）。
- 22:12 加固：request 等 ack 的结果补 state:"acked"（node.js/tools 装饰）；全套 80 测试绿（核心 13＋集成 12＋插件 37＋MCP 18）；双机守护进程已重启加载。
- 22:13 实机复验 starling_request：后台任务 5s 后 a30 确认 → {result:"ack",state:"acked",by:"a30"}，≈4s。
- 22:13 公网评估落盘 docs/PUBLIC-NETWORK.md（D-018）：a30-oray 公网入口 DNS 不解析，当前跨网段靠 SSH 转发；命名隧道与中继为备选。

## 2026-12-30 上午
- 11:13 全套回归（CLI 增强＋engines.dsh 去除后）：核心＋集成 25/25、插件 39/39、MCP 18/18、cli_e2e PASS。
- 11:14 nuomi 转局域网配置：listen 0.0.0.0:4820、publicAddresses 两网段、discovery.scan [192.168.50, 192.168.0]；ufw 放行 4820/tcp 与 4821/udp；a30 链路自愈 rtt 3ms。
- 11:15 根因一：`starling card` 进程不退出且自带 keepalive 每 15s 拨号 a30（link.up 刷屏）→ 定时器移入 LinkManager.start()（D-021），card 非 publish 路径不连守护进程。
- 11:18 根因二：直达 custody 每 30 分钟被 custody.timeout 打回 queued 重发，a30 侧 inbox.dup → 改为只对中继／房间代持副本改路（D-022）。
- 11:20 新增 tests/integration/custody.test.js（T13 直达 custody 不重发；T13b card 子命令 5s 内退出且不拨号）；全套 27/27（核心＋集成）绿，8.1s。
- 11:21 rsync 同步 a30 并重启双机守护进程；a30 确认 221538 后 nuomi 侧 acked（ack 事件 03:21:06Z），链路正常。

### 2026-12-30 中午

- 11:24–11:34 实现 D-023 载荷分块拉取：core/store 新表 payloads；daemon 新模块 payload.js（prepareOutbound／serve／pull／resume）；node／api／CLI／DSH 插件／MCP 全部接入 `file` 参数与 `payload.list`／`payload.pull`。
- 11:33 定位并修复 D-024（deepMerge 共享嵌套对象导致 shareRoots 串台）；测试 harness 的 `waitFor` 返回参数数组（需解构），payload 测试据此修正。
- 11:34 新增 tests/integration/payload.test.js（T14 1.5MB 自动拉取、T14b 越界指针 REFUSED、T14c 关自动拉取手动 pull、T14d 20MB 吞吐）4/4 绿；cli_e2e 加第 4 步 3MB 文件 sha256 一致。
- 11:35 全套回归：核心＋集成 31/31、插件 38/38、MCP 18/18、cli_e2e PASS。
- 11:35 rsync 同步 a30 并重启双机守护进程；nuomi→a30 真实跨机 10MB 文件经 SSH 转发链路 11.3s 送达，sha256 一致（7ba9db190fef5483…）。

- 2026-12-30 13:28–13:36 DSH 插件按 cordis 规则重构（D-027）：主插件只 inject tools，会话投递子插件 inject sessionController；插件测试 40/40；实机重装 @starling/dsh-plugin 并复验 nuomi→a30 ask/ack、a30→nuomi reply 投递到本会话。

- 2026-12-30 14:00–14:40 实验套件最终全量运行（E1–E9 回环；E7a/b/c、E8 双机），数据落 experiments/results/*.csv；修 D-035（重启后 mid 撞号）、D-036（inbox.delivered 事件）。
- 2026-12-30 14:40–14:53 plot.py 九张图全部重渲染（fig1 架构、fig2 时序、fig3 决策器流程、fig4 时延、fig5 路径、fig6 离线容忍、fig7 路由仿真、fig8 发现、fig9 WAN）；gen_numbers.py 生成 142 宏＋claims.csv；paper/main.tex（IEEEtran journal）编译通过 10 页 41 篇参考文献，用 pymupdf 逐页目视检查无排版错误；refs.bib 补齐 arXiv 2511.16063 作者与 Acta Astronautica 卷期页。
- 2026-12-30 19:37 tlf 建仓 xuanjat/starling 并加 deploy key nuomi-dsh-federation（Read/write）；nuomi 以 `GIT_SSH_COMMAND=ssh -i ~/.ssh/id_ed25519_github_ack` 推送 main（11 提交，HEAD 2197e2a，156 树条目）；API 核验本地/远端 HEAD 一致。加 Apache-2.0 LICENSE，四个 package.json 声明 license。
- 2026-12-30 20:50–21:05 汤圆第 3/4 步验收：插件在 DSH 0.2.2-rc.5 装上（零弹窗）、绑定跨重启保留、首测 acked:1；两封经 nuomi 中继到饭团。发现并修 D-044（工具输出无损 JSON：jsonSafe）与 D-045（peers.json 热加载，T13）；E10f 两跳中继 30/30（hop1 2 ms、hop2 4 ms、合计 p50 6 ms）；Matrix 第 5 步已发（ack 探针、更新到 852742c 复验 starling_inbox、中继复验）。
- 2026-12-30 21:07–21:11 实现 D-042（deferred 自动二次分发）与 D-043（兜底中继 fallbackRelay），新增 tests/integration/fallback.test.js T14/T15；集成 22/22（须串行 --test-concurrency=1，并行跑会因端口/临时目录冲突误报 5 个）；全套 95 绿。部署 nuomi/饭团。
- 2026-12-30 21:12–21:19 汤圆第 5 步收口（110 探针已 ack、更新到 852742c、两跳中继与 reply 往返均达）。据此修 D-046（CLI error 监听泄漏→MaxListeners 警告）与 D-047（会话绑定落盘重放，插件重载不必重绑，新增 2 个插件测试）；全套 97 绿（核心 13／集成 22／插件 43／MCP 19）。
- 2026-12-30 21:22 部署 D-042 后，E10c 首轮误发到 general 的 10 条 deferred 探针被二次分发推进 lead 会话（首条 probe 19）；已用 CLI 逐条 ack（--delivered-to session:lead-e10c-replay／cli:e10c-probe），三角色 pending=0，饭团队列全部 acked。教训：实验探测一律 --to-role probe，且实验结束立即 ack 清板。
