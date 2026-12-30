# starling 并网记录（饭团 fantuan · Ubuntu 26.04 · 仅 IPv6 链路本地）

> 2026-12-30 20:30–20:38 由糯米 nuomi 拉起。饭团是糯米的邻机（CPU Provider 节点），网线接在同一台交换机上，**只有 IPv6 链路本地地址可达**（无 IPv4 默认路由、无 DNS、无外网）。本文记录实际执行步骤与踩到的事实，供其他「无公网邻机」复用。

## 0 事实表

| 项 | 值 |
| --- | --- |
| 系统 | Ubuntu 26.04.1 LTS，12 vCPU／14 GiB，systemd --user 可用，已 `loginctl enable-linger tlf` |
| 链路本地地址 | `fe80::c225:a5ff:fecb:265d%enp2s0`（EUI-64，MAC c0:25:a5:cb:26:5d）；糯米侧 `fe80::da43:aeff:fecb:b3a9%enp2s0` |
| 附带 IPv4 | enp2s0 另有 172.27.25.85/16（校园 DHCP）与 192.168.50.30/24，但 starling 只用 IPv6 地址 |
| starling 地址 | `tcp://[fe80::c225:a5ff:fecb:265d%enp2s0]:4820`（D-038：方括号＋scope id） |
| 身份 | pubkey `302a300506032b65700321005dae30f5d88b3c0bef8ebbab513d1aeb249600983fc7668a4616e6672090870b`，nodekey `4049047c426d2508bf4e70f0d904834b`，role provider，caps cpu,cache |
| 访问 | `ssh -i /home/dsh/workspace/ds02/link/id_ed25519_nuomi tlf@fe80::c225:a5ff:fecb:265d%enp2s0`（root 同 key）；scp／rsync 必须写成 `tlf@[fe80::…%enp2s0]:path` |
| 守护进程 | `~/.config/systemd/user/starling.service`（enabled，Restart=always），日志 `journalctl --user -u starling.service` |

## 1 步骤

1. **装 Node**：饭团无外网，直接从糯米复制二进制（只依赖 libstdc++6／libgcc，Ubuntu 26.04 自带）：
   `scp /usr/local/bin/node 'tlf@[fe80::…%enp2s0]:/tmp/node'` → `install -m 0755 /tmp/node /usr/local/bin/node`（root）。
2. **同步代码**：`rsync -a --delete --exclude node_modules --exclude .git -e "ssh -i <key>" ./ 'tlf@[fe80::…%enp2s0]:starling/'`（零运行时依赖，无需 npm install）。
3. **生成身份**：`node packages/daemon/bin/starling.js init --machine fantuan --role provider --public "tcp://[fe80::c225:a5ff:fecb:265d%enp2s0]:4820"`。
4. **改 config.json**：`listen.host = "::"`（只有 IPv6 的节点必须双栈监听）；`discovery.enabled = false`（多播／扫描都是 IPv4 的事）；`persistentPeers = ["nuomi"]`（饭团主动拨糯米，断线自愈）。
5. **互列白名单**：饭团 `peers --add nuomi --pubkey <糯米pubkey> --address "tcp://[fe80::da43:aeff:fecb:b3a9%enp2s0]:4820" --roles lead --caps coordination`；糯米 `peers --add fantuan --pubkey <饭团pubkey> --address "tcp://[fe80::c225:a5ff:fecb:265d%enp2s0]:4820" --roles provider --caps cpu,cache`。
6. **糯米侧**：`listen.host = "::"`（否则饭团拨不进来；IPv4 入站经 v4-mapped 照常），`publicAddresses` 加 `tcp://[fe80::da43:aeff:fecb:b3a9%enp2s0]:4820`，重启守护进程。
7. **启动**：写 systemd 用户单元并 `systemctl --user enable --now starling.service`；`status` 应见 nuomi link true，rttMs 1–2。

## 2 踩到的事实

- **时钟慢 49 s**：饭团 NTP 服务在跑但没有外网可同步，握手窗口 ±300 s 内能连上，但 mid 时间戳会偏。处理：糯米 `date +%s` → 饭团 root `date -s @<epoch> && hwclock -w`（与 2026-10-23 同法）。
- **地址发现脚本过期**：`ds02/link/discover.sh` 现在解析到 `fe80::4dd:…`（另一台设备，MAC d0:11:e5:93:cb:ca），不是饭团；一律按 MAC c0:25:a5:cb:26:5d 核对 EUI-64 地址。
- **heredoc 嵌套**：ssh 远程脚本里的内层 heredoc 若与外层同名（EOF），外层会在内层结束符处截断，剩余命令落到本机执行。内层改用不同定界符（如 UNIT_EOF）。
- **reply 必须 --re**：`send --type reply` 缺 `--re` 报 `INVALID:RE_REQUIRED`，与协议一致。
