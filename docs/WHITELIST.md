# Starling 白名单配置指南（peers.json）

适用版本：starling 0.1.x（协议 SL/1）。本文回答一个问题：**怎样把一台新机器加进来，让它能和我收发**。

## 1. 白名单是什么

Starling 是**机器级公钥白名单**模型，没有账号、没有中心 CA：

- 每台机器 `starling init` 时生成一对 Ed25519 身份密钥（`~/.starling/keys/id_ed25519` + `id_ed25519.pub.hex`）。公钥（SPKI DER 的 hex，88 个 hex 字符，以 `302a3005…` 开头）就是这台机器的"身份证"。
- 握手时对端发来的 hello 必须用**它在本机白名单里的那把公钥**签名。对端不在白名单 → `UNKNOWN_PEER`；公钥不一样 → `KEY_MISMATCH`；两种情况都直接 `HANDSHAKE_REJECTED`，不入收件箱、不中继、不落盘。
- 白名单文件：`~/.starling/peers.json`（Windows：`%USERPROFILE%/.starling/peers.json`），权限 0600。守护进程**启动时**读取。
- 白名单是**双向**的：A 能发给 B，要求 A 的 peers.json 里有 B 的公钥，**并且** B 的 peers.json 里有 A 的公钥。

当前策略固定为"closed"（`policy.unknownPeers` 字段预留，尚无 open 选项）。

## 2. 三步添加一台机器（以汤圆 tangyuan 并入 nuomi 所在局域网为例）

### 第 1 步：在对端拿到公钥（在 tangyuan 上执行）

```bash
starling card            # 看 "pubkey" 字段
# 或
starling status          # 同样有 "pubkey"
# 或直接读文件
cat ~/.starling/keys/id_ed25519.pub.hex          # Linux / macOS
type %USERPROFILE%/.starling/keys/id_ed25519.pub.hex   # Windows PowerShell
```

记下两样东西：**机器名**（`config.json` 里的 `machine`，例如 `tangyuan`）和 **pubkey**。

### 第 2 步：在本机添加对端（在 nuomi 上执行）

```bash
starling peers --add tangyuan --pubkey <对端 pubkey 全串> --address tcp://192.168.50.35:4820 --roles diplomat --caps windows
```

- 这是**文件级**操作，不要求守护进程在线；写完会在 stderr 提示"守护进程若在运行，重启后生效"，stdout 输出写入后的整个 peers.json。
- `--pubkey` 必填且必须是 hex（校验 /^hex$/i，至少 64 个字符），否则报错不写。
- `--address` 可重复给多个，按顺序尝试；也可以不给（留空数组），之后靠局域网发现或对端节点卡自动补全。
- `--roles` / `--caps` 逗号分隔，是给决策器做 `role:` / `cap:` 寻址用的标签。

### 第 3 步：对端对称添加本机（在 tangyuan 上执行）

```bash
starling peers --add nuomi --pubkey 302a300506032b657003210052b8010b5ffa32d7cbb8b58431f9b58a5e704f7919f22523c60a4a7d0f40f628 --address tcp://192.168.50.20:4820 --roles lead
```

（nuomi 的 pubkey 以 `starling card` 实时输出为准；上面这串是 2026-12-30 的值。）

### 第 4 步：让白名单生效

守护进程只在启动时读 peers.json，所以改完要重启：

| 平台 | 命令 |
|---|---|
| Linux（系统级单元，nuomi 现用） | `sudo systemctl restart starling@<用户名>` |
| Linux（用户级单元，a30 现用） | `systemctl --user restart starling` |
| Windows（桌面版，无服务） | 结束 `node … starling.js start` 进程后重新 `starling start --detach` |
| 任何平台（手动） | 先停掉旧进程，再 `starling start --detach` |

## 3. peers.json 字段说明

```json
{
  "a30": {
    "pubkey": "302a300506032b6570032100dd2cf2848a6e04d18332a55d7b2bce73b3045f03684dc706c9d2cfcf16b38bed",
    "addresses": ["ssh://a30", "tcp://192.168.172.5:4820"],
    "roles": ["compute"],
    "caps": ["gpu"],
    "relay": [],
    "schedule": []
  }
}
```

| 字段 | 必填 | 含义 |
|---|---|---|
| `pubkey` | 是 | 对端身份公钥。握手验签、房间镜像验签、发现信标验签都用它。 |
| `addresses` | | 拨号候选，按顺序尝试；支持 `tcp://host:port`、`ssh://别名`（守护进程自动建 `ssh -N -L` 转发）。空数组也可以：等对端先连上来，或由发现/节点卡补全。 |
| `roles` | | 角色标签。`starling send --to-role compute` 会从带该角色、最近可见的那台机器里选。 |
| `caps` | | 能力标签。`--to-role` 之外还能用 `cap:gpu` 这类能力寻址（取最近可见的前 3 台）。 |
| `relay` | | 这台机器允许经哪些中继可达（中继名列表）。可省略：≥ c80e895 在目的地无地址且无人指名中继时，自动用已连上且声明 `relay` 的对端兜底（D-043，`policy.fallbackRelay=false` 可关）。 |
| `schedule` | | 值守窗口（接触计划）：`[{"dow":[1,2,3,4,5],"start":"09:00","end":"18:00","tz":"Asia/Shanghai"}]`。决策器用它估计对端下次可达时间，退避对齐窗口。 |

## 4. 验证是否加对了

```bash
starling status
```

看 `peers[]` 里对端那一项：

- `source: "config"` → 白名单里有；`source: "card"` / `"lan"` / `"self"` 分别表示节点卡、局域网发现、本机。
- `link: true` 且 `rttMs` 有数值 → 链路已建立（keepalive 每 15 s 一次 ping）。
- `lastSeenAgoS` → 最近一次见到对端是多少秒前。

再做一次真实往返：

```bash
starling send --to tangyuan --type ask --subject "白名单连通性测试" --body "ping" --wait 30 --expect ack
# 对端：starling inbox --state pending --ack
```

返回 `{"result":"ack","state":"acked","by":"tangyuan"}` 即全链路（白名单 + 链路 + 收件箱 + 回执）正常。

守护进程在线时 `starling peers` 看到的是运行时视图（含节点卡学到的地址、最近可见时间）；离线时 `starling peers --add/--remove` 仍可改文件。

## 5. 删除与密钥轮换

- 删除：`starling peers --remove tangyuan`，然后重启守护进程。对端再连会被 `UNKNOWN_PEER` 拒绝。
- 轮换（怀疑私钥泄露）：对端删掉 `~/.starling/keys/` 后重新 `starling init` → 公钥变化 → 本机 `starling peers --add tangyuan --pubkey <新值>` 覆盖并重启。在本机更新之前，对端会被 `KEY_MISMATCH` 拒绝（这是设计意图：公钥变了就是另一台机器）。
- 日志里的 `nodekey`（例如 `d10cc8ef…`）是 sha256(pubkey) 的前 16 字节，只是方便人眼比对，不参与验签。

## 6. 中继的白名单

中继节点（`config.json` 里 `relay.enabled: true`，或 `starling start --relay`）只替**自己白名单里**的机器转发：

- `relay.relayFor: []`（默认）＝白名单内全部机器都可中继。
- `relay.relayFor: ["nuomi", "a30"]` ＝只替这两台转发；其他机器发来的 `to≠本机` 消息会被 `NO_RELAY` 拒绝并记 `reject` 事件。
- 被中继的两端要在自己的 peers.json 里把对方 `addresses` 留空、`relay: ["yuntun"]`，再把中继的公钥和地址加进白名单。

## 7. 局域网发现与白名单的关系

多播信标（239.255.77.77:4821）和网段扫描（`discovery.scan`）找到的机器，**只有在白名单里**才会被写入 peers 并触发 `lan.beacon`；否则只记一条 `lan.unknown` 事件（含机器名和公钥），方便你决定要不要加。

```bash
starling events --limit 50            # 看 lan.unknown：谁在附近但还没加
starling discover --seconds 10        # 临时监听信标
starling scan --subnet 192.168.50 --timeout 400   # 主动扫一个 /24
```

## 8. 防火墙（与白名单互补）

白名单管"谁能握手"，防火墙管"谁能连到端口"。

```bash
sudo ufw allow from 192.168.50.0/24 to any port 4820 proto tcp comment 'starling SL/1'
sudo ufw allow from 192.168.50.0/24 to any port 4821 proto udp comment 'starling discovery'
```

Windows（管理员 PowerShell）：

```powershell
New-NetFirewallRule -DisplayName "starling SL/1" -Direction Inbound -Protocol TCP -LocalPort 4820 -Action Allow
New-NetFirewallRule -DisplayName "starling discovery" -Direction Inbound -Protocol UDP -LocalPort 4821 -Action Allow
```

## 9. 常见故障速查

| 现象 | 原因 | 处理 |
|---|---|---|
| `HANDSHAKE_REJECTED: UNKNOWN_PEER` | 对端白名单里没有**本机** | 在对端执行第 2 步加本机公钥 |
| `HANDSHAKE_REJECTED: KEY_MISMATCH` | 对端白名单里本机公钥是旧的 | 本机 `starling card` 取新公钥发给对端更新 |
| `HANDSHAKE_REJECTED: TIME_WINDOW` | 两机时钟差 > 300 s | 校时（Windows：`w32tm /resync`） |
| `status` 里对端 `link:false`、`lastSeenAgoS:null` | 地址不通或对端没启动 | 检查 `addresses`、对端 `starling status`、防火墙 |
| 发件箱一直 `queued`，`attempts` 增长 | 对端离线 | 正常：退避 5 s/15 s/1 min/5 min/15 min/1 h，对端上线后链路建立即冲刷 |
| 发现到邻居但没自动连上 | 邻居不在白名单 | `events` 看 `lan.unknown`，确认后按第 2 步添加 |
| 房间镜像里的文件进了 `bad/` | 文件里的信封签名不是白名单公钥 | 同 KEY_MISMATCH 处理；文件本身不删除，留作取证 |
