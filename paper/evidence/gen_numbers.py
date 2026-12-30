#!/usr/bin/env python3
"""Generate paper/numbers.tex and paper/evidence/claims.csv from experiments/results/*.csv.
Every number quoted in the paper is a LaTeX macro produced here; claims.csv records the CSV + selector it came from.
Usage: python3 paper/evidence/gen_numbers.py [--results experiments/results] [--out paper]
"""
import argparse, csv, os, statistics as st, sys, hashlib, json

def rows(results, name):
    p = os.path.join(results, name)
    if not os.path.exists(p):
        return None
    with open(p, newline='') as f:
        return [r for r in csv.DictReader(f)]

def fnum(x, nd=1):
    s = f"{x:.{nd}f}"
    return s.rstrip('0').rstrip('.') if '.' in s else s  # 不对整数串 rstrip('0')：否则 250 → 25

def pct(vals, p):
    s = sorted(vals); k = (len(s) - 1) * p; lo = int(k); hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)

def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()

macros = []   # (name, value, source, selector, note)
def emit(name, value, source, selector, note=''):
    macros.append((name, value, source, selector, note))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--results', default='experiments/results')
    ap.add_argument('--out', default='paper')
    a = ap.parse_args()
    R = a.results
    skipped = []

    # ---------- E1 latency / payload ----------
    r = rows(R, 'e1_latency_payload.csv')
    if r:
        msgs = [x for x in r if x['kind'] == 'message']
        names = {64: 'A', 512: 'B', 2048: 'C'}
        for size, nm in names.items():
            v = [float(x['e2e_ms']) for x in msgs if int(x['bytes']) == size]
            emit(f'eOneMsg{nm}P', fnum(pct(v, .5)), 'e1_latency_payload.csv', f'kind=message,bytes={size},e2e_ms p50 (n={len(v)})')
            emit(f'eOneMsg{nm}N', fnum(pct(v, .95), 2), 'e1_latency_payload.csv', f'kind=message,bytes={size},e2e_ms p95 (n={len(v)})')
            emit(f'eOneMsg{nm}Max', fnum(max(v), 2), 'e1_latency_payload.csv', f'kind=message,bytes={size},e2e_ms max')
        files = [x for x in r if x['kind'] == 'file']
        sizes = sorted({int(x['bytes']) for x in files})
        for i, size in enumerate(sizes):
            v = [x for x in files if int(x['bytes']) == size]
            e2e = [float(x['e2e_ms']) for x in v]
            pull = [float(x['pull_ms']) for x in v if x['pull_ms']]
            nm = ['I', 'II', 'III', 'IV', 'V', 'VI'][i]
            emit(f'eOneFile{nm}Bytes', size, 'e1_latency_payload.csv', f'kind=file,bytes={size}')
            emit(f'eOneFile{nm}Ee', fnum(pct(e2e, .5)), 'e1_latency_payload.csv', f'kind=file,bytes={size},e2e_ms p50 (n={len(e2e)})')
            emit(f'eOneFile{nm}EeN', fnum(pct(e2e, .95)), 'e1_latency_payload.csv', f'kind=file,bytes={size},e2e_ms p95')
            if pull:
                p = pct(pull, .5) or st.mean(pull)  # ms 分辨率下 16 KB 文件 p50 可能为 0 → 用均值
                if p > 0:
                    emit(f'eOneFile{nm}MBs', fnum(size / 1048576 / (p / 1000)), 'e1_latency_payload.csv', f'kind=file,bytes={size},bytes/pull_ms(p50 or mean) → MB/s')
            emit(f'eOneFile{nm}Sha', f"{sum(1 for x in v if x['sha_ok'] in ('1', 'true', 'True'))}/{len(v)}", 'e1_latency_payload.csv', f'kind=file,bytes={size},sha_ok count')
        emit('eOneMsgCount', len(msgs), 'e1_latency_payload.csv', 'kind=message rows')
        emit('eOneFileCount', len(files), 'e1_latency_payload.csv', 'kind=file rows')
    else:
        skipped.append('e1_latency_payload.csv')

    # ---------- E2 routes ----------
    r = rows(R, 'e2_routes.csv')
    if r:
        for route, nm in [('direct', 'Direct'), ('direct+ack', 'DirectAck'), ('relay', 'Relay'), ('room', 'Room')]:
            v = [float(x['custody_ms']) for x in r if x['route'] == route and x['custody_ms']]
            if v:
                emit(f'eTwo{nm}Cust', fnum(pct(v, .5), 2), 'e2_routes.csv', f'route={route},custody_ms p50 (n={len(v)})')
                emit(f'eTwo{nm}CustN', fnum(pct(v, .95), 2), 'e2_routes.csv', f'route={route},custody_ms p95')
            ack = [float(x['e2e_ack_ms']) for x in r if x['route'] == route and x['e2e_ack_ms']]
            if ack:
                emit(f'eTwo{nm}Ack', fnum(pct(ack, .5), 2), 'e2_routes.csv', f'route={route},e2e_ack_ms p50 (n={len(ack)})')
                emit(f'eTwo{nm}AckN', fnum(pct(ack, .95), 2), 'e2_routes.csv', f'route={route},e2e_ack_ms p95')
    else:
        skipped.append('e2_routes.csv')

    # ---------- E3 offline tolerance ----------
    r = rows(R, 'e3_offline_tolerance.csv')
    if r:
        nm = {5: 'Five', 15: 'Fifteen', 30: 'Thirty', 60: 'Sixty'}
        for x in r:
            mode = x['mode']
            if mode not in ('backoff-only', 'link-triggered'):
                continue
            base = 'eThreeBackoff' if mode == 'backoff-only' else 'eThreeTriggered'
            if mode == 'backoff-only':
                key = nm.get(int(x['outage_s']))
                if not key:
                    continue
                emit(base + key, x['restart_to_all_delivered_ms'], 'e3_offline_tolerance.csv', f'mode={mode},outage_s={x["outage_s"]},restart_to_all_delivered_ms')
                emit(base + key + 'Att', x['attempts_mean'], 'e3_offline_tolerance.csv', f'mode={mode},outage_s={x["outage_s"]},attempts_mean')
            else:
                key = nm.get(int(x['outage_s']))
                if not key:
                    continue
                emit(base + key, x['restart_to_all_delivered_ms'], 'e3_offline_tolerance.csv', f'mode={mode},outage_s={x["outage_s"]},restart_to_all_delivered_ms')
                emit(base + key + 'First', x['restart_to_first_ms'], 'e3_offline_tolerance.csv', f'mode={mode},outage_s={x["outage_s"]},restart_to_first_ms')
                emit(base + key + 'Att', x['attempts_mean'], 'e3_offline_tolerance.csv', f'mode={mode},outage_s={x["outage_s"]},attempts_mean')
        br = [x for x in r if x['mode'] == 'both-restart']
        if br:
            emit('eThreeBothRestart', br[0]['restart_to_all_delivered_ms'], 'e3_offline_tolerance.csv', 'mode=both-restart,restart_to_all_delivered_ms')
            emit('eThreeBothRestartAtt', br[0]['attempts_mean'], 'e3_offline_tolerance.csv', 'mode=both-restart,attempts_mean')
        emit('eThreeMsgs', r[0]['msgs'], 'e3_offline_tolerance.csv', 'msgs per cell')
    else:
        skipped.append('e3_offline_tolerance.csv')

    # ---------- E4 throughput ----------
    r = rows(R, 'e4_throughput.csv')
    if r:
        nm = {1: 'One', 8: 'Eight', 32: 'ThirtyTwo'}
        for x in r:
            k = nm.get(int(x['concurrency']))
            if not k:
                continue
            emit(f'eFour{k}Tps', fnum(float(x['msgs_per_s']), 0), 'e4_throughput.csv', f'concurrency={x["concurrency"]},msgs_per_s')
            emit(f'eFour{k}P', fnum(float(x['lat_p50_ms']), 2), 'e4_throughput.csv', f'concurrency={x["concurrency"]},lat_p50_ms')
            emit(f'eFour{k}N', fnum(float(x['lat_p95_ms']), 2), 'e4_throughput.csv', f'concurrency={x["concurrency"]},lat_p95_ms')
            emit(f'eFour{k}Heap', fnum(float(x['heap_used_mb'])), 'e4_throughput.csv', f'concurrency={x["concurrency"]},heap_used_mb')
            emit('eFourMsgs', x['msgs'], 'e4_throughput.csv', 'msgs per run')
    else:
        skipped.append('e4_throughput.csv')

    # ---------- E5 routing simulation ----------
    r = rows(R, 'e5_routing_sim.csv')
    if r:
        sw = [x for x in r if x['chosen'].startswith('SWITCHES=')]
        for x in sw:
            scen = x.get('scenario') or 'stable-lan'
            nm = 'Stable' if scen == 'stable-lan' else 'Windowed'
            emit(f'eFiveSwitches{nm}', x['chosen'].split('=')[1], 'e5_routing_sim.csv', f'scenario={scen},sticky_factor={x["sticky_factor"]},SWITCHES')
        mi = [x for x in r if x['chosen'].startswith('MICRO')]
        for x in mi:
            n = x['chosen'].split('=')[1]
            wn = {'10': 'Ten', '100': 'Hundred', '1000': 'Thousand'}[n]  # LaTeX 宏名不能含数字
            emit(f'eFiveMicroResolve{wn}', x['peer_link_up'], 'e5_routing_sim.csv', f'MICRO n={n},resolveDestination µs/op (20000 ops)')
            emit(f'eFiveMicroChoose{wn}', x['next_window_in_min'], 'e5_routing_sim.csv', f'MICRO n={n},chooseRoute µs/op (20000 ops)')
        for scen, nm in [('stable-lan', 'Stable'), ('windowed-remote', 'Windowed')]:
            v = [x for x in r if (x.get('scenario') or 'stable-lan') == scen and x['sticky_factor'] and x['minute_of_day'] != '']
            if v:
                eta = [float(x['eta_ms']) for x in v if x['eta_ms']]
                emit(f'eFiveEta{nm}Max', fnum(max(eta) / 60000), 'e5_routing_sim.csv', f'scenario={scen},max eta_ms over 24h → minutes')
                direct = sum(1 for x in v if x['chosen'] == 'direct')
                emit(f'eFiveEta{nm}DirectMin', direct * 5, 'e5_routing_sim.csv', f'scenario={scen},minutes on direct (5-min samples × 5)')
    else:
        skipped.append('e5_routing_sim.csv')

    # ---------- E6 discovery ----------
    r = rows(R, 'e6_discovery.csv')
    if r:
        nm = {100: 'Hundred', 200: 'TwoHundred', 400: 'FourHundred'}
        for x in r:
            t = x['target']
            if t.startswith('single-host') and x['timeout_ms']:
                k = nm.get(int(x['timeout_ms']))
                if k:
                    emit(f'eSixHost{k}', x['scan_ms'], 'e6_discovery.csv', f'target={t},timeout_ms={x["timeout_ms"]},rep={x["rep"]},scan_ms')
            if t.startswith('/24') and x['timeout_ms']:
                k = nm.get(int(x['timeout_ms']))
                if k:
                    emit(f'eSixSubnet{k}', x['scan_ms'], 'e6_discovery.csv', f'target={t},timeout_ms={x["timeout_ms"]},rep={x["rep"]},scan_ms')
            if t.startswith('multicast'):
                k = 'One' if 'interval=1s' in t else 'Ten'
                if x['rep'] == '0':
                    emit(f'eSixMcast{k}', x['scan_ms'], 'e6_discovery.csv', f'target={t},rep=0,scan_ms (time to first beacon)')
    else:
        skipped.append('e6_discovery.csv')

    # ---------- E9 crypto cost ----------
    r = rows(R, 'e9_crypto_cost.csv')
    if r:
        for x in r:
            op = x['op']
            if op.startswith('ed25519 sign'):
                emit('eNineSign', fnum(float(x['us_per_op'])), 'e9_crypto_cost.csv', f'op={op},us_per_op')
            elif op.startswith('ed25519 verify'):
                emit('eNineVerify', fnum(float(x['us_per_op'])), 'e9_crypto_cost.csv', f'op={op},us_per_op')
            elif op.startswith('x25519'):
                emit('eNineX', fnum(float(x['us_per_op'])), 'e9_crypto_cost.csv', f'op={op},us_per_op')
            elif op.startswith('full'):
                emit('eNineHandshakeP', x['p50_ms'], 'e9_crypto_cost.csv', f'op={op},p50_ms (n={x["ops"]})')
                emit('eNineHandshakeN', x['p95_ms'], 'e9_crypto_cost.csv', f'op={op},p95_ms')
                emit('eNineHandshakeMean', x['mean_ms'], 'e9_crypto_cost.csv', f'op={op},mean_ms')
    else:
        skipped.append('e9_crypto_cost.csv')

    # ---------- WAN (E7/E8) ----------
    r = rows(R, 'e7a_wan.csv')
    if r:
        x = r[0]
        emit('eSevenAMean', x['mean_ms'], 'e7a_wan.csv', 'mean_ms')
        emit('eSevenAP', x['p50_ms'], 'e7a_wan.csv', 'p50_ms')
        emit('eSevenAN', x['p95_ms'], 'e7a_wan.csv', 'p95_ms')
        emit('eSevenAMin', x['min_ms'], 'e7a_wan.csv', 'min_ms')
        emit('eSevenAMax', x['max_ms'], 'e7a_wan.csv', 'max_ms')
        emit('eSevenAMsgs', x['msgs'], 'e7a_wan.csv', 'msgs')
    else:
        skipped.append('e7a_wan.csv')
    r = rows(R, 'e7b_wan.csv')
    if r:
        nm = {1048576: 'One', 10485760: 'Ten'}
        for size, k in nm.items():
            for method, mk in [('starling send --file', 'Starling'), ('scp', 'Scp'), ('rsync', 'Rsync')]:
                v = [x for x in r if int(x['bytes']) == size and x['method'] == method]
                if not v:
                    continue
                if method.startswith('starling'):
                    v = [x for x in v if float(x['a30_pull_ms']) > 0] or v  # 去重命中（D-028，ms=0）不计入时延中位数
                    val = st.median([float(x['a30_pull_ms']) for x in v])
                    emit(f'eSevenB{k}{mk}', fnum(val / 1000, 2), 'e7b_wan.csv', f'bytes={size},method={method},median a30_pull_ms → s (n={len(v)})')
                    emit(f'eSevenB{k}{mk}MBs', fnum(st.median([float(x['a30_pull_MBps']) for x in v]), 2), 'e7b_wan.csv', f'bytes={size},method={method},median a30_pull_MBps')
                    emit(f'eSevenB{k}{mk}Sha', f"{sum(1 for x in v if x['sha_ok'] == '1')}/{len(v)}", 'e7b_wan.csv', f'bytes={size},method={method},sha_ok')
                else:
                    val = st.median([float(x['wall_s']) for x in v])
                    emit(f'eSevenB{k}{mk}', fnum(val, 2), 'e7b_wan.csv', f'bytes={size},method={method},median wall_s (n={len(v)})')
                    emit(f'eSevenB{k}{mk}MBs', fnum(st.median([float(x['a30_pull_MBps']) for x in v]), 2), 'e7b_wan.csv', f'bytes={size},method={method},median MB/s')
    else:
        skipped.append('e7b_wan.csv')
    r = rows(R, 'e7c_wan.csv')
    if r:
        for i, x in enumerate(r):
            emit(f'eSevenC{"Nuomi" if x["host"].startswith("nuomi") else "AThirty"}Rss', fnum(int(x['rss_kb']) / 1024), 'e7c_wan.csv', f'host={x["host"]},rss_kb → MB')
    else:
        skipped.append('e7c_wan.csv')
    r = rows(R, 'e8_dispatch_wan.csv')
    if r:
        v = [float(x['inbox_new_to_delivered_ms']) for x in r if x['inbox_new_to_delivered_ms']]
        if v:
            emit('eEightP', fnum(pct(v, .5)), 'e8_dispatch_wan.csv', f'inbox_new_to_delivered_ms p50 (n={len(v)})')
            emit('eEightMax', fnum(max(v)), 'e8_dispatch_wan.csv', 'inbox_new_to_delivered_ms max')
            emit('eEightN', len(v), 'e8_dispatch_wan.csv', 'rows')
    else:
        skipped.append('e8_dispatch_wan.csv')


    # ---------- E10: three physical machines on a real LAN (2026-12-30 evening) ----------
    r = rows(R, 'e10_real_lan.csv')
    if r:
        for peer, tag in (('tangyuan', 'Tangyuan'), ('fantuan', 'Fantuan')):
            v = [float(x['custody_ms']) for x in r if x['peer'] == peer and x['custody_ms']]
            if v:
                emit(f'eTenA{tag}P', fnum(pct(v, .5)), 'e10_real_lan.csv', f'peer={peer},custody_ms p50 (n={len(v)})')
                emit(f'eTenA{tag}N', fnum(pct(v, .95)), 'e10_real_lan.csv', f'peer={peer},custody_ms p95')
                emit(f'eTenA{tag}Max', fnum(max(v)), 'e10_real_lan.csv', f'peer={peer},custody_ms max')
    else:
        skipped.append('e10_real_lan.csv')
    r = rows(R, 'e10c_reverse.csv')
    if r:
        v = [float(x['custody_ms']) for x in r if x['custody_ms']]
        if v:
            emit('eTenCP', fnum(pct(v, .5)), 'e10c_reverse.csv', f'custody_ms p50 (n={len(v)})')
            emit('eTenCN', fnum(pct(v, .95)), 'e10c_reverse.csv', 'custody_ms p95')
    else:
        skipped.append('e10c_reverse.csv')
    r = rows(R, 'e10d_file_fantuan.csv')
    if r:
        by = {int(x['mb']): x for x in r}
        for mb, tag in ((1, 'One'), (10, 'Ten'), (100, 'Hundred')):
            if mb in by:
                emit(f'eTenD{tag}Ms', fnum(float(by[mb]['starling_ms']), 0), 'e10d_file_fantuan.csv', f'mb={mb},starling_ms')
                emit(f'eTenD{tag}Scp', fnum(float(by[mb]['scp_s']), 2), 'e10d_file_fantuan.csv', f'mb={mb},scp_s')
                emit(f'eTenD{tag}MBs', fnum(float(by[mb]['mb_s'])), 'e10d_file_fantuan.csv', f'mb={mb},mb_s')
    else:
        skipped.append('e10d_file_fantuan.csv')
    r = rows(R, 'e10d_file_fantuan_before_d040.csv')
    if r:
        for x in r:
            if int(x['mb']) == 100:
                emit('eTenDBefore', fnum(float(x['mb_s'])), 'e10d_file_fantuan_before_d040.csv', 'mb=100,mb_s (run log transcription)')
    else:
        skipped.append('e10d_file_fantuan_before_d040.csv')
    r = rows(R, 'e10e_rtt.csv')
    if r:
        for peer, tag in (('tangyuan', 'Tangyuan'), ('fantuan', 'Fantuan')):
            v = [float(x['rttMs']) for x in r if x['peer'] == peer and x['rttMs']]
            if v:
                emit(f'eTenE{tag}Med', fnum(pct(v, .5), 0), 'e10e_rtt.csv', f'peer={peer},rttMs median (n={len(v)})')
                emit(f'eTenE{tag}Max', fnum(max(v), 0), 'e10e_rtt.csv', f'peer={peer},rttMs max')
    else:
        skipped.append('e10e_rtt.csv')
    r = rows(R, 'e10f_relay.csv')
    if r:
        for key, tag in (('hop1_ms', 'HopOne'), ('hop2_ms', 'HopTwo'), ('total_ms', 'Total')):
            v = [float(x[key]) for x in r if x.get(key)]
            if v:
                emit(f'eTenF{tag}P', fnum(pct(v, .5)), 'e10f_relay.csv', f'{key} p50 (n={len(v)})')
                emit(f'eTenF{tag}N', fnum(pct(v, .95)), 'e10f_relay.csv', f'{key} p95')
                emit(f'eTenF{tag}Max', fnum(max(v)), 'e10f_relay.csv', f'{key} max')
    else:
        skipped.append('e10f_relay.csv')

    # ---------- write numbers.tex ----------
    os.makedirs(os.path.join(a.out, 'evidence'), exist_ok=True)
    lines = ['% AUTO-GENERATED by paper/evidence/gen_numbers.py — do not edit by hand. Every value traces to experiments/results/*.csv (see evidence/claims.csv).']
    seen = set()
    for name, value, src, sel, note in macros:
        if name in seen:
            continue
        seen.add(name)
        lines.append(f'\\newcommand{{\\{name}}}{{{value}}}')
    with open(os.path.join(a.out, 'numbers.tex'), 'w') as f:
        f.write('\n'.join(lines) + '\n')
    with open(os.path.join(a.out, 'evidence', 'claims.csv'), 'w', newline='') as f:
        w = csv.writer(f)
        w.writerow(['macro', 'value', 'source_csv', 'selector', 'source_sha256'])
        hashes = {}
        for name, value, src, sel, note in macros:
            if src not in hashes:
                hashes[src] = sha(os.path.join(R, src)) if os.path.exists(os.path.join(R, src)) else ''
            w.writerow(['\\' + name, value, src, sel, hashes[src]])
    print(f'wrote {len(seen)} macros → {a.out}/numbers.tex; claims → {a.out}/evidence/claims.csv')
    if skipped:
        print('SKIPPED (missing):', ', '.join(skipped), file=sys.stderr)

if __name__ == '__main__':
    main()
