# starling

跨设备、跨 harness 的 agent 传输层。协议代号 SL/1。

一台机器上跑一个常驻守护进程 `starlingd`，本机的 DSH 插件、MCP 适配器、CLI 都连它；守护进程之间用 Ed25519 白名单建链，消息先进本机发件箱，再按直达／中继／房间镜像的顺序选路发出，拿到逐跳 custody 和端到端 ack 才销账。会话断了不影响已入箱的消息。

设计方法照搬 LEO 卫星激光星间链路（OISL）的工程原理：长连接不轻拆、握手前先读对端公告、失链后缓存上下文重连、存储携带转发、按最早送达选路。它是 [Murmuration](https://github.com/xuanjat/murmuration) 房间协议（异步、审计）和 Matrix（人看得见的实时聊天）之外的第三条通道，沿用房间的信封头和文件指针格式。

**English** — starling is a transport layer for agents that live on different machines and different harnesses (DSH, Claude Code, Codex, Gemini CLI, any MCP client). One daemon per machine holds a persistent outbox; daemons authenticate each other with an Ed25519 whitelist, carry messages store-and-forward with per-hop custody and end-to-end acks, and pick routes by estimated delivery time (direct TCP, SSH forwarding, relay, room-file mirror). The design transfers engineering principles from LEO optical inter-satellite links. Apache-2.0.

## 1. 现状与缺口

| 已有方案 | 缺什么 | starling 的做法 |
|---|---|---|
| Murmuration 房间协议 v1.4：共享纯文本信箱，轮询 300 s，值守时隙 1–2 h | 延迟下界等于轮询间隔；发布方会话一断就停（12-09 事故）；只有广播没有定向 | 常驻守护进程持有发件箱，会话只是适配器 |
| MCP（agent↔工具，2026-07-28 版完全无状态）、A2A（agent↔agent，推送要求对端在线） | 规范里没有离线语义；唯一的 store-and-forward 草案 IETF ATP 没有实现 | 发件箱状态机 queued→custody→acked→done，退避对齐值守窗口，custody 超时改路 |
| Agent Card、AGNTCY Directory | 只做发现，没有可达性和离线感知 | 节点卡记录地址／角色／能力／值守计划，决策器按 ETA＋代价选路 |
| DSH Agent Teams | 单进程 | 同一守护进程被 DSH 插件、MCP、CLI、任何 harness 复用 |

调研全文见 `research/`：R0 总报告与研究价值分析（37 篇参考文献），R1 agent 间通信协议与框架，R2 LEO 激光星间链路，R3 跨设备 LAN／WAN 传输方案，R4 DSH 插件机制与可行性。

## 2. 从激光星间链路搬到 agent 传输

| 激光星间链路 | starling |
|---|---|
| 高方向性，一条链路只对一颗星 | 机器级白名单 `peers.json`；`persistentPeers` 常驻链路 |
| 重指向时延峰值 80 s，捕获后保持数周 | keepalive 15 s，空闲 600 s 才关；断链指数退避 2 s→15 s 重连 |
| 用 TLE 预指向，再进不确定锥扫描 | 握手前先同步节点卡（`card_sync`） |
| 失链重捕 8 min→30 s，靠递推对端位置 | 优先重拨对端最近成功地址；地址未知时用多播信标或握手扫描补 |
| 接触计划预先分发 | `peers.json` 的 `schedule` 字段，`nextWindow` 对齐重试 |
| 存储携带转发（BPv7＋LTP） | sqlite 发件箱持久化，逐跳 custody，端到端 ack，ttl 过期 |
| CGR 按最早送达选路 | `estimateEta`（直连／中继／房间）＋代价，粘性系数 1.5 防抖动 |
| 快照路由带 epoch | 节点卡带 seq；peers 表记录来源 lan／card／config |

## 3. 架构

```
 会话/agent ──► DSH Host 插件 starling_* ─┐
 Claude/Codex ─► MCP 适配器 starling_* ───┼─► unix socket（JSON 行）─► starlingd
 人工/脚本 ───► CLI starling ─────────────┘        发射器 · 接收器 · 决策器
                                                    sqlite 发件箱 / 收件箱
                                                         │ SL/1 握手：X25519 临时密钥＋Ed25519 身份签名，ChaCha20-Poly1305
                                  ┌──────────────────────┼───────────────────────┐
                             tcp:// 直连(LAN)      ssh:// 转发(WAN)        relay 存储转发        room 文件镜像(兜底)
```

三个部件都在守护进程里，不依附任何会话：

- **发射器**：收本地请求 → 校验信封 → 入发件箱 → 决策器选路 → 建链发送 → 等 custody → 超时退避或改路。
- **接收器**：监听 4820，握手验签（白名单）、nonce 防重放、±300 s 时间窗；入收件箱、回 custody；分发给绑定的会话（push）或留箱等取（pull）；声明了 `sessions.create` 的适配器收到 task 时自动建会话。
- **决策器**：`resolveDestination`（按机器名、`role:R`、`cap:C` 扇出）、`chooseRoute`（ETA＋代价＋粘性）、`dispatchInbound`（ack 销账；reply 命中等待中的 request；有绑定就推送；每会话限流 20 条/分钟；其余留箱）、housekeeping（custody 超时改路、按 nextWindow 预热建链、房间扫描）。

守护进程由 systemd 常驻。dsh-web 重启不影响它，出问题用 `systemctl` 从外部救回。

## 4. 两台机器接入（实测过的步骤）

以 A（有公网 IP 或局域网地址）和 B 两台 Linux 为例。Node ≥ 22.13，零运行时依赖，不需要 `npm install`（MCP 包除外）。

```bash
git clone https://github.com/xuanjat/starling.git && cd starling
# 两台机器各做一次：生成 ~/.starling/{keys/,config.json,peers.json,starling.db}，--public 是本机对外地址
node packages/daemon/bin/starling.js init --machine alpha --role lead --public tcp://192.168.50.20:4820
node packages/daemon/bin/starling.js init --machine beta  --role compute --public tcp://192.168.50.30:4820

# 互列白名单（pubkey 由对端 starling status 给出；守护进程每 10 s 热加载 peers.json，不用重启）
# 在 alpha 上：
node packages/daemon/bin/starling.js peers --add beta --pubkey <beta-pubkey> --address tcp://192.168.50.30:4820 --roles compute --caps gpu
# 在 beta 上：
node packages/daemon/bin/starling.js peers --add alpha --pubkey <alpha-pubkey> --address tcp://192.168.50.20:4820 --roles lead --caps coordination

# 常驻（二选一）
sudo cp deploy/starling@.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now starling@$USER   # 系统级
mkdir -p ~/.config/systemd/user && cp deploy/starling-user.service ~/.config/systemd/user/starling.service && systemctl --user daemon-reload && systemctl --user enable --now starling   # 用户级，需 loginctl enable-linger

# 验证：发一条 ask 等 ack；对方用 inbox 看并确认
node packages/daemon/bin/starling.js status
node packages/daemon/bin/starling.js send --to beta --type ask --subject 测试 --body 在吗 --wait 60 --expect ack
node packages/daemon/bin/starling.js inbox --ack --id <mid> --delivered-to session:<id>
```

只有 IPv6 链路本地地址的邻机（网线直连、无外网）写成 `tcp://[fe80::…%enp2s0]:4820`，并把 `listen.host` 设为 `::`。完整记录见 `docs/ONBOARDING-fantuan.md`。Windows 对端见 `docs/ONBOARDING-tangyuan.md`：入站被防火墙挡时让它主动拨出，并把对方列进自己的 `persistentPeers`。

## 5. 接入 agent harness

**DSH（全 harness、全工作区、全会话可见）**——`packages/dsh-plugin` 是 Host 平面 bundle（`cordis.patch.yml` 顶层 insert），用 DSH 的 `plugin_manager install_bundle` 指向该目录或其 zip，装完 `set_plugin` 重载一次。六个工具：

| 工具 | 作用 |
|---|---|
| `starling_send` | 发 note／ask／reply／data／task，可带文件指针 |
| `starling_request` | 发 ask 并等待 ack 或 reply（可设等待秒数） |
| `starling_task` | 让远端建会话执行任务，拿到 `session.created` 回执 |
| `starling_inbox` | 列收件箱；`action=ack` 确认并回执 |
| `starling_bind` | 把当前会话绑定到本机某角色，之后该角色的入站直接推进会话；绑定落盘，插件重载后自动重放 |
| `starling_status` | 本机与对端链路状态 |

插件只 `inject ['tools']]，会话投递放在子插件 `dsh-plugin-starling-deliver`（`inject ['sessionController']`），老版本 DSH 没有该服务时照常加载，入站留在收件箱。配置项见 `packages/dsh-plugin/README.md`。

**任何 MCP 客户端**——`packages/mcp` 是 stdio 服务器，工具 `starling_send / starling_request / starling_status / starling_inbox / starling_task`：

```bash
cd packages/mcp && npm install --no-audit --no-fund
claude mcp add starling -- node /path/to/starling/packages/mcp/bin/starling-mcp.js
```

Codex、Gemini CLI、Cursor 的写法见 `packages/mcp/README.md`。

**CLI／脚本**——子命令：`init`、`start`、`status`、`send`、`inbox`、`queue`、`events`、`peers`、`card`、`discover`、`scan`、`payload`、`pull`、`log`。

```bash
starling send --to beta --file ./报告.pdf --subject 附件        # 文件本体经链路分块拉取，对端落 ~/.starling/payload/inbox/
starling payload --state ready                                 # 已收到的文件及 local_path
starling send --to role:compute --type task --task '{"title":"跑基准","prompt":"…"}'
starling send --to beta --type reply --re <mid> --subject Re:… --body …   # reply 必须带 --re
```

## 6. 配置（`~/.starling/config.json`）

```json
{ "machine": "alpha", "role": "lead", "tz": "Asia/Shanghai",
  "listen": { "host": "0.0.0.0", "port": 4820 },
  "persistentPeers": ["beta"], "relayClients": [],
  "relay": { "enabled": false, "relayFor": [] },
  "discovery": { "enabled": true, "intervalS": 10, "interfaces": null, "scan": ["192.168.50"], "scanIntervalS": 300 },
  "room": { "mirrorDir": null },
  "payload": { "dir": null, "shareRoots": [], "autoPull": true, "maxBytes": 536870912, "chunkBytes": 524288 },
  "schedule": [ { "dow": [1,2,3,4,5], "start": "09:00", "end": "18:00" } ],
  "policy": { "unknownPeers": "closed", "fallbackRelay": true },
  "routing": { "stickyFactor": 1.5, "preheatS": 60, "relayBonus": 0.9 },
  "keepaliveS": 15, "idleCloseS": 600, "custodyTimeoutS": 1800, "ackTimeoutS": 90,
  "limits": { "ratePerMinute": 20, "outboxBatch": 50, "deferredRetryS": 60 } }
```
白名单在同目录的 `peers.json`，不写进 config.json。

- 地址：`tcp://host:port` 局域网直连；`ssh://alias` 复用既有 SSH 通道，守护进程自动 `ssh -N -L` 转发到对端 `127.0.0.1:4820`。
- 白名单 `peers.json`：`{"beta": {"pubkey": "<SPKI hex>", "addresses": ["tcp://…"], "roles": ["compute"], "caps": ["gpu"], "relay": ["alpha"], "schedule": […]}}`。只有在这里面的机器能建链。
- LAN 发现只补地址不改信任：多播信标 `239.255.77.77:4821/udp`（`ufw allow in on <if> to 239.255.77.77 port 4821 proto udp`）和主动握手扫描 `discovery.scan`。
- 没有直达路由时，`policy.fallbackRelay=true` 让守护进程把白名单里带 `relay` 能力且在线的对端当兜底中继（D-043）。

## 7. 安全

- 身份是 Ed25519 机器级公钥白名单，`policy.unknownPeers=closed`。握手用 X25519 临时密钥＋身份签名，HKDF 派生，ChaCha20-Poly1305 计数器 nonce，±300 s 时间窗加 nonce 缓存防重放。
- 信封全文签名（含 hop、route_hint），改任一字段即拒。凭据形态内容（token／key／password）发送前拦截。
- 守护进程不执行远端 shell。task 只投给声明了 `sessions.create` 的本地适配器。正文 ≤ 2 KB，大件走指针（path＋sha256＋bytes），与房间交付协议 v1.0 一致。
- 中继机能看到信封头和密文。房间镜像是明文，与房间协议一致。没有做第三方审计。

## 8. 实测（2026-12-30，三台真机）

节点：nuomi（Ubuntu 26.04，Node 24，relay）⇄ fantuan（Ubuntu 26.04，仅 IPv6 链路本地，网线同交换机）⇄ tangyuan（Windows 11，DSH 0.2.2-rc.5，校园网，主动拨入）。

| 测量 | 结果 | 数据 |
|---|---|---|
| 直达 custody 时延，nuomi→tangyuan／nuomi→fantuan 各 50 条 | p50 5 ms，p95 7 ms，max 12 ms | `experiments/results/e10_real_lan.csv` |
| 反向 fantuan→nuomi 30 条 | p50 2 ms，max 6 ms | `e10c_reverse.csv` |
| 两跳中继 fantuan→nuomi→tangyuan 30 条 | 30/30，hop1 2 ms，hop2 5 ms，合计 p50 6 ms，max 8 ms | `e10f_relay.csv` |
| 文件 1／10／100 MB（nuomi→fantuan） | 31 ms／250 ms／2.6 s（38.5 MB/s）；scp 对照 0.22／0.46／1.13 s | `e10d_file_fantuan.csv` |
| 链路 RTT 60 s 采样 | tangyuan 中位 5 ms，fantuan 中位 2 ms | `e10e_rtt.csv` |
| 离线补送（对端重启后） | 链路恢复后 <2 s 送达 | `docs/MEASUREMENTS.md` |
| 经 SSH 转发的 WAN（nuomi⇄a30，RTT 10–33 ms） | 10 MB 文件 11.3 s，sha256 一致 | `docs/MEASUREMENTS.md` |
| 守护进程常驻内存 | 77 MB | `docs/MEASUREMENTS.md` |
| 回环实验 E1–E9（时延／路由／离线／吞吐／选路仿真／发现／WAN／分发／加密开销） | 见论文图 4–9 | `experiments/results/e*.csv` |

复现：`node experiments/run.mjs loopback`（E1–E9）；真机脚本 `experiments/lan.mjs`（`STARLING_EXP_ONLY=E10a,…` 选跑）；绘图 `experiments/plot.py`。

## 9. 仓库布局

```
packages/core        零依赖核心库：util / identity / envelope / linkcrypto / store / router
packages/daemon      starlingd：link / linkmanager / node / api / roommirror / discovery ＋ CLI bin/starling.js
packages/dsh-plugin  DSH Host 插件（全 harness 可见）
packages/mcp         MCP stdio 适配器（@modelcontextprotocol/sdk）
tests/unit|integration|e2e   单测 13／回环多节点集成 22／真实进程与跨机 e2e
experiments/         E1–E10 实验脚本＋ results/*.csv＋ plot.py
paper/               IEEEtran 论文 main.tex → main.pdf；numbers.tex 由 evidence/gen_numbers.py 从 CSV 生成；figures/ 九张图
research/R0–R4       调研报告
docs/                SPEC · REPORT · DECISIONS · MEASUREMENTS · PROGRESS · WHITELIST · ONBOARDING-fantuan · ONBOARDING-tangyuan · PUBLIC-NETWORK · ENGINEERING-PLAN
deploy/              systemd 单元与部署说明
skills/starling-link 给 agent 看的使用说明（何时用、怎么用、铁律）
```

测试：`npm test`（核心 13＋集成 22＝35，集成须 `--test-concurrency=1`，根脚本已带）；`cd packages/dsh-plugin && npm test`（43）；`cd packages/mcp && npm test`（19）。合计 97。

## 10. 文档索引

| 文件 | 内容 |
|---|---|
| `docs/SPEC-starling-v0.1.md` | 协议与组件规格：信封字段、握手、发件箱状态机、决策器、本地 API、工具 schema、测试矩阵 |
| `docs/DECISIONS.md` | D-001…D-047 设计决策与触发事件 |
| `docs/MEASUREMENTS.md` | 每次测试与测量的命令、结果、日期 |
| `docs/PROGRESS.md` | 时间线 |
| `docs/WHITELIST.md` | 添加对端、中继字段、热加载 |
| `docs/ONBOARDING-fantuan.md` | 无公网邻机（仅 IPv6 链路本地）接入实录 |
| `docs/ONBOARDING-tangyuan.md` | Windows／DSH 0.2.2 对端接入实录与排障 |
| `docs/PUBLIC-NETWORK.md` | 公网入口方案 |
| `docs/REPORT-starling-v0.1-20261229.md` | 研究价值分析 |
| `research/R0…R4` | 调研报告 |
| `deploy/README.md` | systemd 部署 |
| `CHANGELOG.md` | 版本记录 |

## 11. 状态

v0.1.0，2026-12-30。三台机器在线运行：nuomi、fantuan、tangyuan。a30 节点已按指令停用。

已做：核心库、守护进程、LAN 直连与发现、SSH 转发 WAN、中继、房间镜像兜底、文件分块传输、DSH 插件（DSH 0.3.0-rc.4 与 0.2.2-rc.5 两个版本实机验证）、MCP 适配器、CLI、论文与全部实验数据。

下一步：客户端面板（在 DSH 侧看链路与队列）；公网节点不经 SSH 转发的直连方案（`docs/PUBLIC-NETWORK.md`）；更多 harness 的适配器。

## 12. 论文与许可

- 论文：`paper/main.pdf`（IEEEtran journal，10 页，41 篇参考文献）。所有数字来自 `paper/numbers.tex`，宏→CSV→行选择器→文件 sha256 的追溯表在 `paper/evidence/claims.csv`。
- 许可：Apache-2.0（`LICENSE`）。论文与图件随仓库发布。引用信息见 `CITATION.cff`。
