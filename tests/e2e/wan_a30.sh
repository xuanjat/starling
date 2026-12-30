#!/usr/bin/env bash
# 跨机端到端（真实公网/SSH 通道）：nuomi ⇄ a30，守护进程由 systemd 常驻
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LL() { node "$ROOT/packages/daemon/bin/starling.js" "$@"; }
A30() { ssh -o BatchMode=yes -o ConnectTimeout=10 a30 "node --no-warnings starling/packages/daemon/bin/starling.js $1"; }
A30SYS() { ssh -o BatchMode=yes a30 "systemctl --user $1 starling"; }
fail() { echo "FAIL: $*"; exit 1; }
echo "== 0) 双端守护进程状态"
systemctl is-active starling@dsh >/dev/null || fail "nuomi starling@dsh 未运行"
A30SYS is-active | grep -q active || fail "a30 starling 未运行"
LL status | grep -q '"machine": "a30"' || fail "nuomi 不认识 a30"
echo "ok: 双端运行中"

echo "== 1) 在线问答（ask→ack→reply→ack）"
MID=$(LL send --to a30 --type ask --subject "WAN在线问答" --body "nuomi→a30 在线往返" | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).mid")
sleep 1.5
A30 inbox | grep -q "$MID.*type=ask WAN在线问答" || fail "a30 未收到 $MID：$(A30 inbox)"
A30 "inbox --ack --delivered-to cli:tlf" >/dev/null
A30 "send --to nuomi --type reply --re $MID --subject Re-WAN --body a30回复 --wait 20 --expect ack" | grep -q '"result": "ack"' & RPL=$!
sleep 1.5
LL inbox | grep -q "type=reply Re-WAN" || fail "nuomi 未收到 reply：$(LL inbox)"
LL inbox --ack --delivered-to cli:lead >/dev/null
wait $RPL || fail "a30 的 reply 未得到 ack"
for i in 1 2 3 4 5 6 7 8; do LL queue --state acked 2>/dev/null | grep -q "$MID" && break; sleep 0.5; done
LL queue --state acked | grep -q "$MID" || fail "nuomi 的 ask 未 acked"
echo "ok: 在线往返 acked"

echo "== 2) 离线容忍（a30 守护进程停止→nuomi 发送入发件箱退避→a30 恢复→自动送达）"
A30SYS stop; sleep 0.5
LL send --to a30 --type task --subject "离线任务" --task '{"title":"求和","prompt":"请计算 1..100 的和并 reply","expect":"reply"}' | tee /tmp/wan_task.json | grep -q '"state": "queued"' || fail "离线 task 未入发件箱"
sleep 2
LL queue --state queued | grep -q "离线任务" || fail "发件箱无离线任务"
A30SYS start; 
for i in $(seq 1 60); do A30 inbox 2>/dev/null | grep -q "离线任务" && break; sleep 0.5; done
A30 inbox | grep -q "type=task 离线任务" || fail "a30 恢复后未收到离线任务"
for i in $(seq 1 40); do LL queue --state custody 2>/dev/null | grep -q "离线任务" && break; sleep 0.5; done
LL queue --state custody | grep -q "离线任务" || fail "nuomi 的离线任务未进入 custody"
echo "ok: 离线 task 退避→恢复→custody"

echo "== 3) 链路自愈（nuomi 重启守护进程后主动重连常驻对端）"
sudo systemctl restart starling@dsh; 
for i in $(seq 1 40); do LL status 2>/dev/null | grep -q '"link": true' && break; sleep 0.5; done
LL status | grep -q '"link": true' || fail "nuomi 重启后未重连 a30"
LL status | grep -q '"rttMs"' || fail "无 RTT"
echo "ok: 重启后链路自愈（$(LL status | grep -oE '"rttMs": [0-9]+' | head -1)）"
echo "PASS: WAN e2e nuomi⇄a30"
