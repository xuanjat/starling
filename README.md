# starling · 跨设备、跨 harness 的 agent 传输层（Murmuration 定向链路层）

> 代号 starling / 协议 SL/1。借鉴 LEO 卫星激光星间链路（OISL）的十二项可迁移原理，为分散在多台机器、多种 agent harness（DSH / Claude Code / Codex CLI / Gemini CLI / 任意 MCP 客户端）上的 agent 提供**定向、离线容忍、自动路由**的消息与数据传输。是 [Murmuration](https://github.com/xuanjat/murmuration) 房间协议（异步、审计）与 Matrix（人类可见实时聊天）之外的第三条通道，沿用房间信封头与指针格式，不重造轮子。

## 1. 它解决什么

| 现状 | 缺口 | starling |
|---|---|---|
| 房间协议 v1.4：共享纯文本信箱、轮询 300s、值守时隙 1–2h | 延迟下界＝轮询间隔；发布方会话中断即断线（12-09 事故）；无定向点对点 | 常驻守护进程持有发件箱；会话只是适配器，断了不影响已入箱消息 |
| MCP（agent↔工具，2026-07-28 版彻底无状态）、A2A（agent↔agent，推送须对端在线） | 规范层无离线语义；唯一 store-and-forward 草案（IETF ATP）无实现 | 存储携带转发：queued→custody→acked→done，退避对齐接触窗口，custody 超时改路 |
| Agent Card / AGNTCY Directory 只做发现 | 无可达性/离线感知的运行时路由 | 节点卡＝星历（地址/角色/能力/值守计划），决策器按 ETA＋代价选路（CGR 思想） |
| DSH Agent Teams「One process」 | 跨 harness 无协作 | 同一守护进程被 DSH 插件 / MCP / CLI / 任何 harness 复用 |

详见 `research/R0_调研总报告与研究价值分析_20261229.md`（37 篇参考文献）与 R1–R4。

## 2. LEO 激光链路 → agent 传输的映射（节选）

| 激光星间链路 | starling |
|---|---|
| 高方向性 → 具名 peer 定向链路、并发上限 | 机器级白名单 peers.json；常驻链路 persistentPeers |
| 捕获开销大（重指向峰值 80s）→ 长连接不轻拆 | keepalive 15s，空闲 600s 才关；断链指数退避 2s→15s 重连 |
| TLE 预指向 → 握手前先读对端公告 | 节点卡 card_sync；`starling status` 看 nextWindow |
| 失链重捕：8min→30s（递推对端位置） | 缓存对端最近成功地址优先重拨；未知地址时多播信标/握手扫描补地址 |
| 接触计划预分发 | peers.json 的 schedule（值守时隙）；nextWindow 对齐重试 |
| 存储携带转发 BPv7/LTP | 发件箱持久化（sqlite）、逐跳 custody、端到端 ack、ttl 过期 |
| CGR 最早送达 | estimateEta（直连/中继/房间）＋代价，粘性 1.5 防抖动 |
| 快照路由 epoch | 节点卡 seq；peers 表 source=lan/card/config 可追溯 |

## 3. 架构（架构 B：薄适配器 + 常驻守护进程）

```
 会话/agent ──► DSH Host 插件 link_*  ─┐
 Claude/Codex ─► MCP 适配器 starling_* ─┼─► unix socket JSON 行 ─► starlingd（starling daemon）
 人工/脚本 ───► CLI starling           ─┘        发射器 · 接收器 · 决策器（sqlite 发件箱/收件箱）
                                                          │ SL/1 握手（X25519 临时 + Ed25519 身份签名，ChaCha20-Poly1305）
                                   ┌──────────────────────┼───────────────────────┐
                               tcp:// 直连(LAN)      ssh:// 转发(WAN)         relay 存储转发       room 文件镜像(兜底)
```

- **发射器**：接本地会话/agent 请求 → 校验信封 → 入发件箱 → 决策器选路 → 建链发送 → 等 custody → 退避/改路。
- **接收器**：监听 4820，握手验签（白名单）、nonce 防重放、±300s 时间窗；入收件箱、回 custody；分发到绑定的会话（push）或留箱待取（pull）；可建会话的适配器（caps 含 sessions.create）收到 task 时自动建会话。
- **决策器**（最核心，全自动、轻量）：resolveDestination（machine | role:R | cap:C 扇出）、chooseRoute（ETA＋代价＋粘性）、dispatchInbound（ack→销账；reply→命中 pending request；绑定→推送；限流 20 条/分钟/会话；否则入箱）、housekeeping（custody 超时改路、preheat 建链、房间扫描）。

守护进程不依附任何会话（需求 4）：由 systemd 常驻，dsh-web 重启不影响，可从外部 `systemctl` 救回。

## 4. 快速开始

```bash
cd starling && npm test                 # 核心 13 ＋ 集成 22 ＝ 35 个测试，全绿（插件 43、MCP 19 在各自包内 npm test；集成须串行 --test-concurrency=1）
node packages/daemon/bin/starling.js init            # ~/.starling/{config.json,peers.json,keys/}
# 编辑 ~/.starling/peers.json：对端 {pubkey, addresses:[tcp://|ssh://], roles, caps}
node packages/daemon/bin/starling.js start           # 前台；或 deploy/ 下的 systemd 单元
node packages/daemon/bin/starling.js status
node packages/daemon/bin/starling.js send --to a30 --type ask --subject 标题 --body 正文 --wait 20 --expect ack
node packages/daemon/bin/starling.js send --to a30 --file ./报告.pdf --subject 附件   # 文件本体经链路分块拉取，对端落 ~/.starling/payload/inbox/
node packages/daemon/bin/starling.js payload --state ready                       # 查看已收到的载荷（local_path）
node packages/daemon/bin/starling.js send --to role:compute --type task --task '{"title":"跑基准","prompt":"…"}'
node packages/daemon/bin/starling.js inbox            # 列收件箱；--ack --delivered-to session:x 确认并回 ack（acked 是标志位：确认后仍显示 [delivered]，sqlite 列 acked=1）
node packages/daemon/bin/starling.js queue --state queued ; events ; peers ; card --publish ; discover ; scan --subnet 192.168.50
```

### 接入 agent harness
- **DSH（全 harness 全会话可见）**：`packages/dsh-plugin`——bundle 顶层 insert 落 Host 平面，工具 `starling_send / starling_request / starling_status / starling_inbox / starling_bind / starling_task` 对所有工作区、所有会话、所有 preset 可见；适配器经 unix socket 连本机 starlingd；`starling_bind` 后入站消息推送到该会话；`starling_task` 可在远端建会话执行任务。
- **任何 MCP 客户端**（Claude Code / Codex / Gemini CLI / Cursor / DSH 的 mcp-manager）：`packages/mcp`——`starling-mcp` stdio 服务器，工具 `starling_send / starling_request / starling_status / starling_inbox / starling_task`。
- **CLI / 脚本**：`starling` 子命令齐全，可被 cron、skill、任何 shell 调用。

## 5. 配置（`~/.starling/config.json`）

```json
{ "machine": "nuomi", "role": "lead", "tz": "Asia/Shanghai",
  "listen": { "host": "127.0.0.1", "port": 4820 },
  "persistentPeers": ["a30"], "relayClients": [],
  "relay": { "enabled": false, "relayFor": [] },
  "peers": "peers.json",
  "discovery": { "enabled": true, "intervalS": 10, "interfaces": null, "scan": ["192.168.50"], "scanIntervalS": 300 },
  "room": { "mirrorDir": null },
  "schedule": [ { "dow": [1,2,3,4,5], "start": "09:00", "end": "18:00" } ],
  "policy": { "unknownPeers": "closed" },
  "keepaliveS": 15, "idleCloseS": 600, "custodyTimeoutS": 1800, "ackTimeoutS": 90,
  "limits": { "ratePerMinute": 20, "outboxBatch": 50 } }
```

- 地址形态：`tcp://host:port`（LAN 直连）、`ssh://alias`（复用既有 SSH 通道，守护进程自动 `ssh -N -L` 转发到对端 127.0.0.1:4820）。
- 白名单 `peers.json`：`{"<machine>": {"pubkey": "<SPKI hex>", "addresses": [...], "roles": [...], "caps": [...], "relay": [...], "schedule": [...]}}`；公钥由对端 `starling status` 给出。
- LAN 发现只补地址不改信任：多播信标（需放行 `ufw allow in on <if> to 239.255.77.77 port 4821 proto udp`）与主动握手扫描（`discovery.scan`，加固主机可用）。

## 6. 部署

- Linux 系统级（nuomi，有 sudo，无 systemd --user）：`deploy/starling@.service` → `starling@dsh`，`~/.starling/starling.env` 可覆盖 `STARLING_BIN`。
- Linux 用户级（a30，linger）：`deploy/starling-user.service`。
- 步骤见 `deploy/README.md`。已部署：nuomi（Ubuntu 26.04 / Node 24）⇄ a30（Node 22.22.1），RTT 10–21 ms，rss 77 MB。
- 邻机只有 IPv6 link-local 时地址写成 `tcp://[fe80::…%enp2s0]:4820`（D-038），`listen.host` 用 `"::"`（D-041）；示例见 `docs/ONBOARDING-fantuan.md`。
- Windows 对端（DSH 0.2.2-rc.5）：`docs/ONBOARDING-tangyuan.md`（主动拨出＋`persistentPeers`，入站防火墙可后补）。

## 7. 安全与红线

- 身份＝Ed25519 机器级公钥白名单，`policy.unknownPeers=closed`；握手 X25519 临时密钥＋身份签名，HKDF 派生，ChaCha20-Poly1305 计数器 nonce，±300s 时间窗＋nonce 缓存防重放。
- 信封全文签名（含 hop/route_hint），篡改任一字段即拒；凭据形态内容（token/key/password）在发送前拦截（CREDENTIAL_LIKE_CONTENT）。
- 守护进程不执行远端 shell；task 只投递给明确声明 `sessions.create` 的本地适配器；正文 ≤2 KB，大件走指针（path+sha256+bytes）沿用交付协议 v1.0。
- 未做第三方审计；中继机可见信封头与密文；房间镜像为明文（与房间协议一致）。

## 8. 仓库布局

```
packages/core      零依赖核心库：util/identity/envelope/linkcrypto/store/router
packages/daemon    starlingd：link/linkmanager/node/api/roommirror/discovery + CLI bin/starling.js
packages/dsh-plugin DSH Host 插件（全 harness 可见）
packages/mcp       MCP stdio 适配器（@modelcontextprotocol/sdk）
tests/unit|integration|e2e   单测 / 回环多节点集成 / 真实进程与跨机 e2e
experiments/       E1–E9 实验脚本（run.mjs 回环、wan.mjs 双机）＋ results/*.csv ＋ plot.py 绘图
paper/             IEEEtran 论文 main.tex → main.pdf；numbers.tex 由 evidence/gen_numbers.py 从 CSV 生成；figures/ 九张图
research/R0–R4     调研报告；docs/ SPEC · ENGINEERING-PLAN · DECISIONS · PROGRESS · MEASUREMENTS · WHITELIST · ONBOARDING-tangyuan
deploy/            systemd 单元与部署说明
```

## 9. 状态（2026-12-30）

M0–M5 全部完成：核心库、守护进程（systemd）、跨机 WAN（nuomi⇄a30 经 SSH 转发，含离线补送与链路自愈）、LAN 发现（多播信标＋握手扫描）、房间镜像兜底、MCP 适配器（官方 SDK，对真实守护进程 e2e 通过）、**DSH Host 插件已在真实 DSH 0.3.0-rc.4 上安装并实机验证**（出站、入站投递到本会话、跨机 task 自动建会话并回执、starling_request 等待 ack）。测试：核心 13 ＋ 集成 22 ＋ 插件 41 ＋ MCP 19 ＝ 95 全绿；CLI e2e（含 3MB 文件）与跨机 e2e 通过。2026-12-30 午间增补（D-023）：`send --file` 文件本体经同一链路分块拉取（发送方只给 shareRoots 内且被已投递信封引用的文件），真实跨机 nuomi→a30 10MB 经 SSH 转发 11.3s 送达、sha256 一致；顺手修掉 deepMerge 嵌套配置共享缺陷（D-024）。2026-12-30 增补：nuomi 已切到局域网配置（listen 0.0.0.0:4820，ufw 放行 4820/tcp 与 4821/udp，每 5 分钟扫描 192.168.50／192.168.0）；修掉两处实机才暴露的问题——`starling card` 驻留进程每 15s 拨号（D-021）、直达 custody 每 30 分钟重发（D-022）；CLI 新增 `init --public/--scan`、`peers --add/--remove`（文件级）、`start --detach`；插件去掉 engines.dsh 以兼容汤圆 0.2.2-rc.5；Windows 并网指南 docs/ONBOARDING-tangyuan.md。测试：核心 13 ＋ 集成 14 ＋ 插件 38 ＋ MCP 18 ＝ 83 全绿。2026-12-30 晚：GitHub 独立仓已建立并推送——https://github.com/xuanjat/starling（公开，Apache-2.0，main=2197e2a，156 个树条目，nuomi 经 deploy key 推送）。待办：汤圆并网（用户已拍板稍后开机）、客户端面板。

三节点真局域网（2026-12-30 晚）：nuomi（lead）⇄ fantuan（provider，IPv6 link-local，custody p50 5 ms、RTT 1 ms）⇄ tangyuan（Windows 11／DSH 0.2.2-rc.5，校园网，custody p50 5 ms、RTT 2 ms），100 MB 文件 2.6 s（38.5 MB/s，D-040 后）。a30 节点按指令停用（他人占用）。

## 10. 论文与实验（2026-12-30）

- 论文：`paper/main.pdf`（IEEEtran journal，10 页，41 篇参考文献）；源码 `paper/main.tex`，所有测量值来自 `paper/numbers.tex`（142 个宏），宏→CSV→行选择器→文件 sha256 的追溯表在 `paper/evidence/claims.csv`，不手写任何数字。
- 图：`paper/figures/fig1_architecture`（架构）、`fig2_sequence`（请求／custody／离线分支时序）、`fig3_decision`（发射器与接收器决策流程）、`fig4_latency`、`fig5_routes`、`fig6_offline`、`fig7_routing`、`fig8_discovery`、`fig9_wan`（各 .pdf＋.png）。
- 实验数据：`experiments/results/e1_latency_payload.csv`（330 行）、`e2_routes.csv`（320）、`e3_offline_tolerance.csv`、`e4_throughput.csv`、`e5_routing_sim.csv`（1159）、`e6_discovery.csv`、`e7a_wan.csv`／`e7b_wan.csv`／`e7c_rss.csv`、`e8_dispatch_wan.csv`、`e9_crypto_cost.csv`。
- 复现：`node experiments/run.mjs loopback`（E1–E9，串行）→ 双机在线时 `node experiments/wan.mjs` → `~/miniconda3/envs/plot/bin/python experiments/plot.py` → `python3 paper/evidence/gen_numbers.py` → `cd paper && pdflatex main && bibtex main && pdflatex main && pdflatex main`。
- 白名单（添加对端）操作指南：`docs/WHITELIST.md`。
- 真机 LAN：`experiments/results/e10_real_lan.csv`、`e10c_reverse.csv`、`e10d_file_fantuan.csv`、`e10e_rtt.csv`、`e10f_relay.csv`（两跳中继）（脚本 `experiments/lan.mjs`，`STARLING_EXP_ONLY=E10a,…` 选跑）。

## 11. 许可证

Apache-2.0（见 LICENSE）。论文与图件随仓库一并发布。
