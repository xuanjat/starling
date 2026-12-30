# starling 公网通道评估（2026-12-29）

守护进程只认一种传输：带 SL/1 握手的 TCP（默认 127.0.0.1:4820）。因此"公网"问题等价于"怎样把一条 TCP 送到对端 4820"，按既有资产分三档：

| 档 | 方式 | 现状 | 适用 |
|---|---|---|---|
| A（已验证） | SSH 端口转发：地址写 `ssh://<ssh别名>`，守护进程自动 `ssh -N -L 127.0.0.1:4830x:<对端>127.0.0.1:4820` | nuomi⇄a30 跨网段（172.27.x→172.25.x）实测 rtt 9–21ms；公网入口 a30-oray（tw11052hb8198.vicp.fun:12819）当前 DNS 不解析，离校时可用 | 对端有 SSH 且本机有密钥——本舰队 5 机全部满足 |
| B（需 tlf 拍板） | Cloudflare 命名隧道 TCP：`cloudflared tunnel --url tcp://127.0.0.1:4820`，客户端用 `cloudflared access tcp --hostname ll.example.com --url 127.0.0.1:48310` 再写 `ssh://` 同类地址 | nuomi 已有 cloudflared 快速隧道（仅 HTTP， exposing DSH Web）；命名隧道要账号＋域名 | 对端无公网 IP、不能开 SSH 入站 |
| C（零新依赖） | 中继：一台公网可达节点开 `relay.enabled=true, relayFor=[白名单]`，其余节点只填 relayClients | 中继逻辑已测（T7/T7b/T9：custody_by=中继机、NO_RELAY 拒转）；目前舰队无公网 VPS | 以后有 VPS 时一行配置启用 |

## 不做的事
- 不把 4820 直接暴露到 0.0.0.0 公网（握手有 Ed25519 白名单＋时间窗＋nonce，但暴露面没必要）。
- 不自建穿透（R3 结论：Tailscale/ZeroTier 控制面在海外，且与"沿用已有东西"相悖）。

## 离校场景演练脚本
```bash
# nuomi 在校外：把 a30 地址换成公网入口即可（peers.json 里 addresses 追加 "ssh://a30-oray"）
starling peers            # 看 source=card 的地址是否已同步
starling link --open --to a30
starling send --to a30 --type note --subject 校外连通性 --body 测试 --wait 60
```
