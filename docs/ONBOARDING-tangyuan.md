# starling 并网指南（汤圆 · Windows 11 · DSH 桌面版 0.2.2-rc.5）

> 目标：让汤圆机作为独立节点加入 starling 局域网（与糯米 nuomi 直连），并在 DSH 中获得 starling_send／starling_request／starling_status／starling_inbox／starling_bind／starling_task 六个全 harness 工具。
> 实施者：汤圆自己的 DSH 会话（按本稿逐步执行，每步把命令输出记入工作区日志）；糯米只负责第 4 步的糯米侧白名单。
> 标 ⚠️待复核 的条目是糯米未在 Windows 上实测的，汤圆实测后把结果回传给糯米 lead。

## 0 前提与事实

| 项 | 值 |
| --- | --- |
| 糯米 LAN 地址 | tcp://192.168.50.20:4820（备用 tcp://192.168.0.4:4820） |
| 糯米公钥（pubkey） | 302a300506032b657003210052b8010b5ffa32d7cbb8b58431f9b58a5e704f7919f22523c60a4a7d0f40f628 |
| 糯米角色 | machine nuomi，role lead |
| 协议 | SL/1（Ed25519 身份＋X25519 临时密钥＋ChaCha20-Poly1305） |
| 糯米已做 | 监听 0.0.0.0:4820；ufw 放行 4820/tcp 与 4821/udp；每 5 分钟扫描 192.168.50 与 192.168.0 两个网段（发现汤圆信标后会出现在 nuomi 的 peers 里，source=lan，但白名单仍要手动加） |
| 汤圆需自报 | 本机局域网 IPv4（ipconfig）、Node 版本（node -v，需 ≥ 22.13） |

代码获取：从糯米 /home/dsh/workspace/ds-localLLM/starling 复制整目录到 D:\ds_workspace\ds01\starling（排除 node_modules、.git、research）；GitHub xuanjat/starling 建成后可改为 git clone。零运行时依赖，core／daemon 不需要 npm install。

## 1 生成身份与配置

```bat
cd D:\ds_workspace\ds01\starling
node packages\daemon\bin\starling.js init --machine tangyuan --role diplomat --public tcp://<本机IP>:4820 --scan 192.168.50
type %USERPROFILE%\.starling\id_ed25519.pub.hex
```

- 默认 home 为 %USERPROFILE%\.starling（config.json、peers.json、id_ed25519.pem、id_ed25519.pub.hex、starling.db）。
- init 默认 listen 0.0.0.0:4820；Windows 下本地 API socket 自动为 tcp://127.0.0.1:4819（插件客户端同样默认此值，无需配置）。
- 参数必须放在子命令之后：`starling init --machine …`，不能写成 `starling --machine … init`。
- 把 pub.hex 的 64 位十六进制原样发给糯米（这不是秘密）。

## 2 防火墙（管理员 PowerShell）

```powershell
New-NetFirewallRule -DisplayName "starling SL/1" -Direction Inbound -Protocol TCP -LocalPort 4820 -Action Allow
New-NetFirewallRule -DisplayName "starling discovery" -Direction Inbound -Protocol UDP -LocalPort 4821 -Action Allow
```

⚠️待复核：Windows 对多播入站还需「专用网络」配置文件生效；若信标仍收不到，不影响直连（糯米可按地址直拨）。

## 3 互列白名单（两侧都做）

汤圆侧：

```bat
node packages\daemon\bin\starling.js peers --add nuomi --pubkey 302a300506032b657003210052b8010b5ffa32d7cbb8b58431f9b58a5e704f7919f22523c60a4a7d0f40f628 --address tcp://192.168.50.20:4820 --roles lead --caps coordination
```

糯米侧（由糯米执行，<汤圆IP> 与 <汤圆pubkey> 由汤圆自报）：

```bash
starling peers --add tangyuan --pubkey <汤圆pubkey> --address tcp://<汤圆IP>:4820 --roles diplomat --caps sessions.deliver
```

peers 命令直接写文件，不要求守护进程在跑；改完后若守护进程已启动，重启一次以重新加载。

## 4 启动守护进程

```bat
node packages\daemon\bin\starling.js start --detach
node packages\daemon\bin\starling.js status
```

status 里 peers 应出现 nuomi，link true，rttMs 为个位数到十几毫秒。若 status 报 DAEMON_DOWN（tcp://127.0.0.1:4819 ENOENT／ECONNREFUSED），说明 start 没起来：前台跑 `starling start` 看报错。

## 5 开机自启（计划任务，登录即起）

```bat
where node
schtasks /Create /TN "starling" /SC ONLOGON /RL LIMITED /TR "\"<node 全路径>\" D:\ds_workspace\ds01\starling\packages\daemon\bin\starling.js start --detach" /F
```

⚠️待复核：schtasks 的引号转义在 cmd 里容易出错，可先写成 D:\ds_workspace\ds01\starling\start-starling.cmd 再把 /TR 指向该 .cmd；不要用注册表 Run 项叠加多份。守护进程是独立进程，不依附 DSH 会话，DSH 重启不影响收发。

## 6 安装 DSH 插件（全 harness 可见）

在汤圆任一 DSH 会话里让 agent 执行：

```
plugin_manager action=install_bundle target=D:\ds_workspace\ds01\starling\packages\dsh-plugin
```

安装后本会话即出现六个 link_* 工具（糯米 0.3.0-rc.4 实测既有会话立即可见）。调用 starling_status：应返回 machine tangyuan、plugin.connected true。0.2.2-rc.5 若宿主没有 sessionController，插件自动退化为「只收发不投递」：入站消息留在收件箱，由会话主动 starling_inbox 拉取并 starling_send 回复，不会自动注入会话，也不会新建会话。

## 7 首测（两侧配合）

糯米侧：

```bash
starling send --to tangyuan --type ask --subject "并网首测" --body "收到请 reply，并附 starling_status 的 rttMs" --wait 120 --expect reply
```

汤圆侧（DSH 会话）：starling_inbox → 读到 ask → starling_send --to nuomi --type reply --re <mid> --body "…"。糯米侧得到 {result:"ack"} 或 reply 即闭环。

## 8 排障速查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| status 的 peers 里 nuomi link false，事件 link.down error HANDSHAKE_REJECTED | 任一侧白名单公钥不匹配 | 对照 pub.hex 原文重做第 3 步 |
| 连接超时 ETIMEDOUT | 防火墙或不在同一网段 | 第 2 步；ipconfig 确认 192.168.50.x 或 192.168.0.x |
| DAEMON_DOWN | 守护进程未启动 | 第 4 步 |
| starling_status 显示 plugin.connected false | 插件装了但 socket 不对 | 核对 config.json 的 socketPath 或环境变量 STARLING_SOCKET，默认 tcp://127.0.0.1:4819 |
| 同一条消息重复出现 | 旧版守护进程的 custody 重发（D-022 已修） | 确认代码含 D-021／D-022（DECISIONS.md），重启守护进程 |

## 9 协议约定（与房间协议 v1.4 一致）

mid=tangyuan-<role>-<YYYYMMDDTHHMMSS>（秒级全局唯一，由守护进程分配）；凭据不入信道；正文 ≤ 2048 字节，超出转 data 指针（path＋sha256＋bytes）。
