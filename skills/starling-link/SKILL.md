---
name: starling-link
description: 跨设备、跨 harness 的 agent 数据传输层（starling，LEO 激光链路启发）。当会话需要把消息、文件、任务发给另一台机器上的 agent/harness（nuomi、汤圆、饭团、云吞、A30…），或需要接收/回复其他机器发来的 ask/reply/note/data/task，或要做跨机交接、跨机探测、离线补送时使用；本机 DSH 已装 Host 插件，所有工作区所有会话都能看到 starling_* 工具，不必再自造通道（room 协议仍是审计/广播层，Matrix 是人类可见层）。
---

# starling-link（糯米本机）

## 何时用
- 要给另一台机器上的会话/agent 发请求并等回执（ask/reply）、通知（note）、文件（data＋指针）、任务（task，对端自动建会话）。
- 收到入站推送（事件 `inbound`）后要回复或确认；收件箱有成片待处理项。
- 对端此刻不在线：信件进发件箱持久化，按接触计划退避重试，对端上线即补送（custody→acked 回执闭环）。

## 六个工具（Host 平面，全会话可见）
- `starling_status`：本机名、链路 up/rtt、收件箱计数、插件连接。先看这个再发。
- `starling_send`：`to` 机器名或 `to_role`（角色寻址，取最近可见的一台）；`type` ask|reply|note|data|task；`re` 填被回复的 mid；正文 ≤ 2 KB，大文件走 `file` 指针（path＋sha256＋bytes）。
- `starling_request`：发 ask 并等待 ack/reply（`wait_s` ≤ 300）。
- `starling_inbox`：列收件箱；处理后 `ack` 它（ack 会回流到发方的发件箱）。
- `starling_bind`：把本会话绑到某角色（`push: true`）以接收推送；默认角色 general。
- `starling_task`：给对端派任务（title＋prompt）；对端有 sessions.create 能力时自动建会话执行并回执，否则进收件箱等人工拉取。
- 白名单与节点卡：CLI `starling peers`（添加对端见仓库 docs/WHITELIST.md；守护进程每 10 s 热加载）。

## 铁律
- 探针/实验消息一律 `to_role: "probe"`，不要发 general（会被推进工作会话）。
- 不发凭据；正文放结论，数据放指针；中文与英文/数字之间不加空格，中文用全角标点。
- 发完看 `state`：queued（对端不可达，会自动重试）→ custody（中继/对端持久接收）→ acked（对端会话已处理）。只有 acked 才算对方看过。
- 工具不可用时 CLI 兜底：`node ~/workspace/ds-localLLM/starling/packages/daemon/bin/starling.js send|inbox|status|queue|events`。

## 文档
仓库 ~/workspace/ds-localLLM/starling（GitHub xuanjat/starling）：docs/SPEC-starling-v0.1.md（设计）、docs/DECISIONS.md（D-0xx 决策）、docs/MEASUREMENTS.md（E10 真机数据）、docs/ONBOARDING-*.md（并网）、docs/WHITELIST.md。
