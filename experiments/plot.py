#!/usr/bin/env python3
"""experiments/plot.py — 读取 experiments/results/*.csv，输出 paper/figures/*.pdf（IEEE 双栏/单栏尺寸）与 .png 预览。
用法：~/miniconda3/envs/plot/bin/python experiments/plot.py
每张图只画 CSV 里的实测数据；图中标注的数据来源文件名写在 caption（见 paper/evidence/claims.csv）。
"""
import csv, math, os, sys
from collections import defaultdict
import numpy as np
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch, Rectangle

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, 'experiments', 'results')
OUT = os.path.join(ROOT, 'paper', 'figures')
os.makedirs(OUT, exist_ok=True)

plt.rcParams.update({
    'font.family': 'serif', 'font.serif': ['DejaVu Serif', 'Nimbus Roman', 'Liberation Serif'], 'font.size': 8,
    'axes.labelsize': 8, 'axes.titlesize': 8, 'legend.fontsize': 7, 'xtick.labelsize': 7, 'ytick.labelsize': 7,
    'axes.linewidth': 0.6, 'lines.linewidth': 1.0, 'lines.markersize': 3.5, 'grid.linewidth': 0.4, 'grid.alpha': 0.5,
    'pdf.fonttype': 42, 'ps.fonttype': 42, 'figure.dpi': 150, 'savefig.bbox': 'tight', 'savefig.pad_inches': 0.02,
})
W1, W2 = 3.45, 7.16
H = 2.3

def rows(name):
    p = os.path.join(RES, name)
    if not os.path.exists(p):
        return []
    with open(p, newline='') as f:
        return [dict(r) for r in csv.DictReader(f)]

def save(fig, name):
    for ext in ('pdf', 'png'):
        fig.savefig(os.path.join(OUT, name + '.' + ext))
    plt.close(fig)
    print('wrote', name)

def fnum(x):
    try:
        return float(x)
    except Exception:
        return float('nan')

# ---------- Fig. 1 系统架构与流程示意图 ----------
def fig_architecture():
    fig = plt.figure(figsize=(W2, 3.0))
    ax = fig.add_axes([0, 0, 1, 1]); ax.set_xlim(0, 100); ax.set_ylim(0, 42); ax.axis('off')
    T, S = '#1c2540', '#333333'
    def box(x, y, w, h, title, sub='', fc='#f4f6fa', ec='#2b3a55', fs=6.8, sfs=5.6):
        ax.add_patch(FancyBboxPatch((x, y), w, h, boxstyle='round,pad=0.2,rounding_size=0.8', fc=fc, ec=ec, lw=0.8))
        if sub:
            ty = y + h - 1.9; sy = y + (h - 1.9) / 2
            ax.text(x + w / 2, ty, title, ha='center', va='center', fontsize=fs, weight='bold', color=T)
            ax.text(x + w / 2, sy, sub, ha='center', va='center', fontsize=sfs, color=S, linespacing=1.3)
        else:
            ax.text(x + w / 2, y + h / 2, title, ha='center', va='center', fontsize=fs, weight='bold', color=T)
    def arrow(x0, y0, x1, y1, text='', both=False, color='#2b3a55', ls='-', lw=0.8, dy=0.6, fs=5.4):
        ax.add_patch(FancyArrowPatch((x0, y0), (x1, y1), arrowstyle='<|-|>' if both else '-|>', mutation_scale=7, lw=lw, color=color, linestyle=ls, shrinkA=0, shrinkB=0))
        if text:
            if abs(x1 - x0) >= abs(y1 - y0):
                ax.text((x0 + x1) / 2, (y0 + y1) / 2 + dy, text, ha='center', va='bottom', fontsize=fs, color='#444')
            else:
                ax.text((x0 + x1) / 2 + 0.6, (y0 + y1) / 2, text, ha='left', va='center', fontsize=fs, color='#444')
    for x0, label in [(1.5, 'Harness A (DSH on nuomi, role lead)'), (52.5, 'Harness B (DSH / Claude Code / Codex on a30, role compute)')]:
        ax.add_patch(Rectangle((x0, 1.5), 46, 39.5, fc='#fafbfd', ec='#9aa6bd', lw=0.6, ls='--'))
        ax.text(x0 + 23, 39.6, label, ha='center', va='center', fontsize=6.6, weight='bold', color=T)
        box(x0 + 1.5, 30.5, 18.5, 7, 'Sessions / agents', 'ask · reply · task\n(pull via starling_inbox)', fs=6.4, sfs=5.3)
        box(x0 + 26, 30.5, 18.5, 7, 'Adapter', 'DSH Host plugin · MCP · CLI\n(JSON lines over socket)', fs=6.4, sfs=5.3)
        arrow(x0 + 20, 34, x0 + 26, 34, 'unix socket', both=True)
        ax.add_patch(FancyBboxPatch((x0 + 1.5, 11.5), 43, 16.5, boxstyle='round,pad=0.2,rounding_size=0.8', fc='#eef3fb', ec='#2b3a55', lw=0.8))
        ax.text(x0 + 23, 26.0, 'starlingd — SL/1 node (sqlite outbox / inbox)', ha='center', va='center', fontsize=6.6, weight='bold', color=T)
        arrow(x0 + 23, 30.5, x0 + 23, 28, '', both=True, lw=0.9)
        w = 12.3
        box(x0 + 3, 12.5, w, 11.5, 'Receiver', 'listen 4820 · verify\nhello / sig / nonce\ninbox → dispatchInbound', fc='white', fs=6.3, sfs=5.2)
        box(x0 + 16.35, 12.5, w, 11.5, 'Decider', 'resolveDestination\nchooseRoute (ETA, sticky)\nbind / rate limit', fc='#fdf3e7', ec='#b7791f', fs=6.3, sfs=5.2)
        box(x0 + 29.7, 12.5, w, 11.5, 'Transmitter', 'outbox state machine\nbackoff · custody\nlink manager', fc='white', fs=6.3, sfs=5.2)
        arrow(x0 + 15.3, 18.2, x0 + 16.35, 18.2, '', both=True); arrow(x0 + 28.65, 18.2, x0 + 29.7, 18.2, '', both=True)
    ax.add_patch(FancyArrowPatch((46.7, 18.2), (52.3, 18.2), arrowstyle='<|-|>', mutation_scale=9, lw=1.5, color='#c0392b'))
    ax.text(49.5, 19.3, 'SL/1 link', ha='center', va='bottom', fontsize=6.4, weight='bold', color='#c0392b')
    ax.text(49.5, 16.9, 'TCP direct ·\nSSH forward ·\nrelay', ha='center', va='top', fontsize=5.2, color='#444', linespacing=1.2)
    ax.add_patch(FancyBboxPatch((14, 2.3), 72, 6.5, boxstyle='round,pad=0.2,rounding_size=0.8', fc='#fff8ec', ec='#b7791f', lw=0.8))
    ax.text(50, 6.6, 'Room mirror (shared folder) = fallback route after 3 unreachable attempts · contact schedule · card exchange', ha='center', va='center', fontsize=5.9, color=T)
    ax.text(50, 3.7, 'LEO laser-ISL analogy: ATP beacon ≈ signed hello + preheat · contact plan ≈ nextWindow · make-before-break ≈ sticky route · store-and-forward ≈ custody + ack', ha='center', va='center', fontsize=5.0, color='#555', style='italic')
    arrow(24.5, 11.5, 24.5, 8.8, '', color='#b7791f', ls='--'); arrow(75.5, 11.5, 75.5, 8.8, '', color='#b7791f', ls='--')
    save(fig, 'fig1_architecture')

# ---------- Fig. 2 SL/1 消息流程（时序图，含离线分支） ----------
def fig_sequence():
    fig = plt.figure(figsize=(W2, 3.7))
    ax = fig.add_axes([0, 0, 1, 1]); ax.set_xlim(0, 100); ax.set_ylim(0, 52); ax.axis('off')
    T, S = '#1c2540', '#333333'; RED = '#c0392b'; ORANGE = '#b7791f'
    lanes = [(12, 'Session / agent A', '(DSH plugin · MCP · CLI)'), (37, 'starlingd A', 'transmitter · decider'), (63, 'starlingd B', 'receiver · decider'), (88, 'Session / agent B', '(adapter, bound role)')]
    for x, t, s in lanes:
        ax.add_patch(FancyBboxPatch((x - 10.5, 47.5), 21, 4, boxstyle='round,pad=0.2,rounding_size=0.8', fc='#eef3fb', ec='#2b3a55', lw=0.8))
        ax.text(x, 49.9, t, ha='center', va='center', fontsize=6.6, weight='bold', color=T); ax.text(x, 48.3, s, ha='center', va='center', fontsize=5.2, color=S)
        ax.plot([x, x], [5.6, 47.5], color='#9aa6bd', lw=0.6, ls='--')
    def msg(x0, x1, y, text, color='#2b3a55', ls='-', lw=0.9, above=True, fs=5.4):
        ax.add_patch(FancyArrowPatch((x0, y), (x1, y), arrowstyle='-|>', mutation_scale=7, lw=lw, color=color, linestyle=ls, shrinkA=0, shrinkB=0))
        ax.text((x0 + x1) / 2, y + (0.45 if above else -0.45), text, ha='center', va='bottom' if above else 'top', fontsize=fs, color='#333', linespacing=1.15)
    def selfnote(x, y, w, h, text, fc='white', ec='#2b3a55', fs=5.1):
        ax.add_patch(FancyBboxPatch((x - w / 2, y - h / 2), w, h, boxstyle='round,pad=0.15,rounding_size=0.6', fc=fc, ec=ec, lw=0.7))
        ax.text(x, y, text, ha='center', va='center', fontsize=fs, color=S, linespacing=1.25)
    msg(12, 37, 44.2, '(1) send / request\nJSON line: to · type · subject · body ≤2 KB · pointer · task', fs=5.0)
    selfnote(37, 39.9, 21, 4.4, '(2) validate · sign (Ed25519) · mid\noutbox queued (durable sqlite)\nchooseRoute: ETA · cost · sticky', fc='#eef3fb')
    msg(37, 63, 35.6, '(3) hello: X25519 eph · id sig · nonce · caps · ts', color=RED)
    msg(63, 37, 33.9, 'hello_ack → HKDF keys · ChaCha20-Poly1305', color=RED, above=False)
    msg(37, 63, 30.5, '(4) bundle { envelope, via: direct | relay }', color=RED, lw=1.3)
    selfnote(63, 27.3, 22, 4.6, '(5) whitelist · verify sig · nonce fresh · |ts| ≤ 300 s\ninboxPut (dedupe by mid) → custody', fc='white')
    msg(63, 37, 23.3, '(6) custody { accepted, isNew }', color=RED)
    selfnote(37, 20.4, 21, 2.6, '(7) outbox: queued → sending → custody', fc='#eef3fb')
    selfnote(63, 16.0, 28, 5.4, '(8) dispatchInbound (decider)\nack? · reply → pending? · to_role binding?\nrate limit → push · create session · pull', fc='#fdf3e7', ec=ORANGE)
    msg(63, 88, 11.8, '(9) { event: inbound, summary ≤ 2.5 KB, action }', fs=5.0)
    msg(88, 63, 10.0, '(10) inbox.ack · session.created → confirmDelivered', ls='--', fs=5.0)
    msg(63, 37, 7.6, '(11) ack envelope (same link, store-carry) → A: custody → acked → done', color=RED, fs=5.0)
    ax.add_patch(FancyBboxPatch((1, 0.3), 98, 4.4, boxstyle='round,pad=0.2,rounding_size=0.8', fc='#fff8ec', ec=ORANGE, lw=0.8))
    ax.text(50, 3.4, 'Offline branch (no route · link down · no custody in 8 s): retry with backoff 5 s · 15 s · 1 m · 5 m · 15 m · 1 h, aligned to the peer\'s next contact window;', ha='center', va='center', fontsize=5.2, color=T)
    ax.text(50, 1.6, 'attempts ≥ 3 and peer unreachable and room mirror configured → envelope dropped into the shared folder (slow but certain, like a scheduled contact pass); custody 30 min without ack → re-route', ha='center', va='center', fontsize=5.2, color=T)
    save(fig, 'fig2_sequence')

# ---------- Fig. 3 决策器流程图（发射侧 / 接收侧） ----------
def fig_decision():
    fig = plt.figure(figsize=(W2, 4.1))
    ax = fig.add_axes([0, 0, 1, 1]); ax.set_xlim(0, 100); ax.set_ylim(0, 62); ax.axis('off')
    T, S = '#1c2540', '#333333'; ORANGE = '#b7791f'; RED = '#c0392b'; GREEN = '#2e7d32'
    def box(x, y, w, h, text, fc='#f4f6fa', ec='#2b3a55', fs=5.3, bold=False):
        ax.add_patch(FancyBboxPatch((x - w / 2, y - h / 2), w, h, boxstyle='round,pad=0.15,rounding_size=0.6', fc=fc, ec=ec, lw=0.75))
        ax.text(x, y, text, ha='center', va='center', fontsize=fs, color=T if bold else S, linespacing=1.2, weight='bold' if bold else 'normal')
    def diamond(x, y, w, h, text, fs=5.1):
        ax.add_patch(plt.Polygon([(x, y + h / 2), (x + w / 2, y), (x, y - h / 2), (x - w / 2, y)], closed=True, fc='#fdf3e7', ec=ORANGE, lw=0.75))
        ax.text(x, y, text, ha='center', va='center', fontsize=fs, color=S, linespacing=1.15)
    def arr(x0, y0, x1, y1, color='#2b3a55'):
        ax.add_patch(FancyArrowPatch((x0, y0), (x1, y1), arrowstyle='-|>', mutation_scale=6.5, lw=0.75, color=color, shrinkA=0, shrinkB=0))
    def path(pts, color='#2b3a55'):
        xs, ys = zip(*pts); ax.plot(xs[:-1] + (xs[-1],), ys[:-1] + (ys[-1],), color=color, lw=0.75) if False else ax.plot(xs[:-1], ys[:-1], color=color, lw=0.75); arr(xs[-2], ys[-2], xs[-1], ys[-1], color)
    def lab(x, y, text, fs=4.8, ha='center', va='center', color='#444'):
        ax.text(x, y, text, ha=ha, va=va, fontsize=fs, color=color)
    for x0, title in [(0.5, '(a) Transmitter · outbound routing'), (50, '(b) Receiver + decider · inbound dispatch')]:
        ax.add_patch(Rectangle((x0, 0.5), 49.5, 61, fc='#fafbfd', ec='#9aa6bd', lw=0.6, ls='--'))
        ax.text(x0 + 24.75, 59.6, title, ha='center', va='center', fontsize=6.4, weight='bold', color=T)
    # ---- (a) 发射侧 ----
    cx = 17.5
    box(cx, 56.5, 26, 3.4, 'API send / request  (adapter)', fc='#eef3fb', bold=True)
    box(cx, 51.6, 30, 3.6, 'validate · sign (Ed25519) · mid alloc\noutbox queued (durable sqlite)')
    diamond(cx, 45.6, 22, 5.2, 'destination\nresolvable?')
    box(41.5, 45.6, 13, 3.0, 'reject\nNO_ROUTE', fc='#fdecea', ec=RED, fs=4.9)
    diamond(cx, 38.8, 22, 5.2, 'link up and\nattempts < 3 ?')
    box(cx, 32.6, 30, 3.6, 'dial: last-ok address → card → config\nhello / hello_ack (X25519 · sig · nonce)', fs=5.0)
    box(cx, 28.3, 26, 3.2, 'send bundle over SL/1 link\n(state sending · attempts + 1)', fs=5.0)
    diamond(cx, 22.9, 20, 5.0, 'custody\nwithin 8 s ?')
    box(cx, 17.2, 30, 3.6, 'state custody · wait ack (ack → acked → done)\ncustody 30 min without ack → re-route', fc='#e8f5e9', ec=GREEN, fs=5.0)
    box(cx, 12.4, 30, 3.4, 'retry: backoff 5 s · 15 s · 1 m · 5 m · 15 m · 1 h\nnext_try aligned to the peer contact window', fc='#fdf3e7', ec=ORANGE, fs=5.0)
    diamond(cx, 7.4, 26, 4.6, 'attempts ≥ 3 · unreachable\n· room mirror configured ?', fs=4.9)
    box(cx, 2.6, 34, 3.8, 'room mirror put (shared folder · atomic rename)\nstate custody (custody_by = room) · ack via folder', fc='#fff8ec', ec=ORANGE, fs=5.0)
    arr(cx, 54.8, cx, 53.4); lab(cx + 0.6, 54.1, '')
    arr(cx, 49.8, cx, 48.2); arr(cx + 11, 45.6, 35, 45.6); lab(cx + 14.5, 46.2, 'no')
    arr(cx, 43.0, cx, 41.4); lab(cx + 0.8, 42.2, 'yes', ha='left')
    path([(cx - 11, 38.8), (cx - 17, 38.8), (cx - 17, 32.6), (cx - 15, 32.6)]); lab(cx - 14, 39.5, 'no')
    arr(cx, 36.2, cx, 34.4); lab(cx + 0.8, 35.3, 'yes', ha='left')
    arr(cx, 30.8, cx, 29.9); arr(cx, 26.7, cx, 25.4)
    arr(cx, 20.4, cx, 19.0); lab(cx + 0.8, 19.7, 'yes', ha='left')
    path([(cx + 10, 22.9), (cx + 19.5, 22.9), (cx + 19.5, 12.4), (cx + 15, 12.4)]); lab(cx + 13.5, 23.5, 'no')
    path([(cx - 15, 12.4), (cx - 19.5, 12.4), (cx - 19.5, 7.4), (cx - 13, 7.4)])
    arr(cx, 5.1, cx, 4.5); lab(cx + 0.8, 4.8, 'yes', ha='left')
    arr(cx + 13, 7.4, cx + 21, 7.4); lab(cx + 15.5, 8.0, 'no → wait next_try')
    # ---- (b) 接收侧 ----
    cx = 75.25
    box(cx, 56.5, 30, 3.4, 'frame bundle on SL/1 link', fc='#eef3fb', bold=True)
    diamond(cx, 51.6, 24, 5.6, 'peer in whitelist · sig ok\n· nonce fresh · |ts| ≤ 300 s ?')
    box(93, 51.6, 12, 3.0, 'reject\n+ event', fc='#fdecea', ec=RED, fs=4.9)
    diamond(cx, 45.4, 20, 4.6, 'to == me ?')
    diamond(93, 45.4, 12, 4.4, 'relay\nallowed?', fs=4.8)
    box(93, 40.2, 11, 2.8, 'relayPut\nforward', fc='white', fs=4.9)
    box(93, 36.2, 11, 2.6, 'NO_RELAY\nevent', fc='#fdecea', ec=RED, fs=4.9)
    diamond(cx, 38.8, 20, 4.6, 'type == ack ?')
    box(cx, 33.2, 28, 3.4, 'handleAck: outbox → acked / done\n(relayed copy → done)', fc='#e8f5e9', ec=GREEN, fs=5.0)
    box(cx, 29.4, 28, 3.0, 'inboxPut (dedupe by mid) → reply custody', fs=5.0)
    diamond(cx, 24.2, 22, 5.0, 're matches a\npending request ?')
    box(56.5, 24.2, 11, 3.6, 'resolve request\nconfirmDelivered\n→ ack', fc='#e8f5e9', ec=GREEN, fs=4.7)
    diamond(cx, 18.2, 20, 4.8, 'to_role has a\nbound adapter ?')
    box(93, 18.2, 12, 3.0, 'state pull\n(starling_inbox)', fc='white', fs=4.9)
    diamond(cx, 12.2, 20, 4.6, 'rate < 20 / min\nper session ?')
    box(93, 12.2, 12, 3.0, 'deferred\n(later tick)', fc='#fdf3e7', ec=ORANGE, fs=4.9)
    diamond(cx, 6.4, 22, 4.8, 'type == task and\ncaps sessions.create ?')
    box(56.5, 2.6, 12, 3.6, 'create session\n+ followup → ack', fc='#e8f5e9', ec=GREEN, fs=4.9)
    box(93, 2.6, 12, 3.6, 'push inbound\nevent → ack', fc='#e8f5e9', ec=GREEN, fs=4.9)
    arr(cx, 54.8, cx, 54.4); arr(cx + 12, 51.6, 87, 51.6); lab(89.5, 50.9, 'no')
    ax.plot([99.3, 99.3], [45.4, 36.2], color='#2b3a55', lw=0.75); ax.plot([99, 99.3], [45.4, 45.4], color='#2b3a55', lw=0.75)
    arr(cx, 48.8, cx, 47.7); lab(cx + 0.8, 48.3, 'yes', ha='left')
    arr(cx + 10, 45.4, 87, 45.4); lab(cx + 13, 46.0, 'no')
    arr(93, 43.2, 93, 41.6); lab(93.6, 42.4, 'yes', ha='left', fs=4.5)
    arr(99.3, 36.2, 98.5, 36.2); lab(98.9, 40.5, 'no', ha='left', fs=4.5)
    arr(cx, 43.1, cx, 41.1)
    path([(cx - 10, 38.8), (cx - 15, 38.8), (cx - 15, 33.2), (cx - 14, 33.2)]); lab(cx - 12.5, 39.5, 'yes')
    path([(cx + 10, 38.8), (cx + 15, 38.8), (cx + 15, 29.4), (cx + 14, 29.4)]); lab(cx + 12.5, 39.5, 'no')
    arr(cx, 27.9, cx, 26.7)
    arr(cx - 11, 24.2, 62, 24.2); lab(cx - 13.5, 24.8, 'yes')
    arr(cx, 21.7, cx, 20.6); lab(cx + 0.8, 21.2, 'no', ha='left')
    arr(cx + 10, 18.2, 87, 18.2); lab(cx + 13, 18.8, 'no')
    arr(cx, 15.8, cx, 14.5); lab(cx + 0.8, 15.2, 'yes', ha='left')
    arr(cx + 10, 12.2, 87, 12.2); lab(cx + 13, 12.8, 'no')
    arr(cx, 9.9, cx, 8.8); lab(cx + 0.8, 9.4, 'yes', ha='left')
    path([(cx - 11, 6.4), (56.5, 6.4), (56.5, 4.4)]); lab(cx - 13.5, 7.0, 'yes')
    path([(cx + 11, 6.4), (93, 6.4), (93, 4.4)]); lab(cx + 13.5, 7.0, 'no')
    save(fig, 'fig3_decision')

# ---------- Fig. 4 时延 vs 载荷 ----------
def fig_latency():
    r = rows('e1_latency_payload.csv')
    if not r: return
    msg = [x for x in r if x['kind'] == 'message']; fil = [x for x in r if x['kind'] == 'file']
    fig, (a1, a2) = plt.subplots(1, 2, figsize=(W2, H))
    if msg:
        sizes = sorted({int(x['bytes']) for x in msg})
        data = [[fnum(x['e2e_ms']) for x in msg if int(x['bytes']) == s] for s in sizes]
        a1.boxplot(data, positions=range(len(sizes)), widths=0.5, showfliers=False, medianprops=dict(color='#c0392b', lw=1), boxprops=dict(lw=0.7), whiskerprops=dict(lw=0.6), capprops=dict(lw=0.6))
        a1.set_xticks(range(len(sizes))); a1.set_xticklabels([str(s) for s in sizes]); a1.set_xlabel('Body size (bytes)'); a1.set_ylabel('Send → custody (ms)')
        a1.set_title('(a) Envelope latency, loopback direct (n=100 each)'); a1.grid(True, axis='y')
    if fil:
        sizes = sorted({int(x['bytes']) for x in fil}); xs = np.arange(len(sizes))
        e2e = [np.mean([fnum(x['e2e_ms']) for x in fil if int(x['bytes']) == s]) for s in sizes]
        pull = [np.mean([fnum(x['pull_ms']) for x in fil if int(x['bytes']) == s]) for s in sizes]
        a2.plot(xs, e2e, 'o-', color='#2b3a55', label='end-to-end (send → payload.ready)')
        a2.plot(xs, pull, 's--', color='#c0392b', label='pull phase on receiver')
        a2.set_xticks(xs); a2.set_xticklabels([f'{s/1048576:g}M' if s >= 1048576 else f'{s//1024}K' for s in sizes]); a2.set_xlabel('File size'); a2.set_ylabel('Time (ms)')
        a2.set_yscale('log'); a2.set_title('(b) File transfer via chunked pull (n=5 each, mean)'); a2.grid(True, which='both'); a2.legend(loc='upper left')
    save(fig, 'fig4_latency')

# ---------- Fig. 3 路径对比 ----------
def fig_routes():
    r = rows('e2_routes.csv')
    if not r: return
    fig, ax = plt.subplots(figsize=(W1, H))
    groups = ['direct', 'direct+ack', 'relay', 'room']; labels = ['direct\n(custody)', 'direct\n(+ack)', 'relay\n(custody)', 'room\n(fallback)']
    med = []; lo = []; hi = []
    for g in groups:
        v = [fnum(x['custody_ms']) for x in r if x['route'] == g and x['custody_ms'] != '']
        if v: med.append(np.median(v)); lo.append(np.percentile(v, 5)); hi.append(np.percentile(v, 95))
        else: med.append(np.nan); lo.append(np.nan); hi.append(np.nan)
    xs = np.arange(len(groups))
    ax.bar(xs, med, width=0.55, color=['#2b3a55', '#5b6b8c', '#b7791f', '#c0392b'], edgecolor='k', lw=0.5)
    ax.errorbar(xs, med, yerr=[np.array(med) - np.array(lo), np.array(hi) - np.array(med)], fmt='none', ecolor='k', elinewidth=0.7, capsize=2)
    for x, m in zip(xs, med): ax.text(x, m * 1.25, f'{m:.2f} ms' if m < 100 else f'{m/1000:.1f} s', ha='center', va='bottom', fontsize=6.5)
    ax.set_yscale('log'); ax.set_xticks(xs); ax.set_xticklabels(labels); ax.set_ylabel('Time from send (ms, log)')
    ax.set_title('Delivery time by route (512-byte note, loopback)')
    ax.grid(True, axis='y', which='both'); ax.set_ylim(0.3, max(hi) * 4 if not all(np.isnan(hi)) else 10)
    save(fig, 'fig5_routes')

# ---------- Fig. 6 离线容忍（两种恢复模式） ----------
def fig_offline():
    r = [x for x in rows('e3_offline_tolerance.csv') if x['restart_to_all_delivered_ms'] != '' and x['mode'] in ('backoff-only', 'link-triggered')]
    if not r: return
    gmax = max(fnum(x['restart_to_all_delivered_ms']) / 1000 for x in r)
    fig, axes = plt.subplots(1, 2, figsize=(W2, H), sharey=True)
    for ax, mode, title in zip(axes, ['backoff-only', 'link-triggered'], ['(a) Receiver restarts silently: backoff only', '(b) Receiver dials on restart (persistent peer)']):
        sub = sorted([x for x in r if x['mode'] == mode], key=lambda x: int(x['outage_s']))
        xs = np.arange(len(sub))
        allv = [fnum(x['restart_to_all_delivered_ms']) / 1000 for x in sub]
        firstv = [fnum(x['restart_to_first_ms']) / 1000 if x['restart_to_first_ms'] != '' else 0 for x in sub]
        ax.bar(xs - 0.18, allv, width=0.36, color='#2b3a55', label='restart → all 20 delivered')
        ax.bar(xs + 0.18, firstv, width=0.36, color='#c0392b', label='restart → first delivered')
        for x, v in zip(xs - 0.18, allv): ax.text(x, v * 1.15, f'{v:.1f}s' if v >= 0.1 else f'{v*1000:.0f}ms', ha='center', va='bottom', fontsize=6)
        for x, v in zip(xs + 0.18, firstv): ax.text(x, v * 1.15, f'{v:.1f}s' if v >= 0.1 else f'{v*1000:.0f}ms', ha='center', va='bottom', fontsize=6)
        ax.set_xticks(xs); ax.set_xticklabels([f"outage\n{x['outage_s']}s" for x in sub])
        ax.set_yscale('log'); ax.set_title(title); ax.grid(True, axis='y', which='both')
    axes[0].set_ylim(0.01, gmax * 8); axes[0].set_ylabel('Time after receiver restart (s, log)'); axes[0].legend(loc='center right')
    save(fig, 'fig6_offline')
# ---------- Fig. 7 路由决策：24 h 时间线（两种场景）+ 微基准 ----------
def fig_routing():
    allr = rows('e5_routing_sim.csv')
    r = [x for x in allr if x['minute_of_day'] != '' and x['sticky_factor'] == '1.5']
    if not r: return
    fig, (a1, a2, a3) = plt.subplots(1, 3, figsize=(W2, H), gridspec_kw={'width_ratios': [1.4, 1.4, 1.25]})
    ymap = {'direct': 2, 'relay': 1, 'room': 0}
    for ax, scen, title in [(a1, 'stable-lan', '(a) Stable LAN peer'), (a2, 'windowed-remote', '(b) Windowed remote peer (NAT)')]:
        sub = [x for x in r if (x.get('scenario') or 'stable-lan') == scen]
        if not sub: continue
        mins = [int(x['minute_of_day']) for x in sub]; route = [x['chosen'] for x in sub]; up = [int(x['peer_link_up']) for x in sub]
        ax.fill_between(mins, -0.3, 2.6, where=np.array(up) == 1, color='#f2c94c', alpha=0.35, label='contact window (02:00–04:00)')
        ax.step(mins, [ymap[v] for v in route], where='post', color='#2b3a55', lw=1.2)
        sw = [x for x in allr if x['chosen'].startswith('SWITCHES') and (x.get('scenario') or 'stable-lan') == scen and x['sticky_factor'] == '1.5']
        if sw: ax.text(0.02, 0.08, 'route switches in 24 h: ' + sw[0]['chosen'].split('=')[1], transform=ax.transAxes, fontsize=6.5)
        ax.set_yticks([0, 1, 2]); ax.set_yticklabels(['room', 'relay', 'direct']); ax.set_ylim(-0.3, 2.6)
        ax.set_xlabel('Minute of day'); ax.set_title(title); ax.set_xticks([0, 360, 720, 1080, 1440]); ax.grid(True, axis='x')
    a1.legend(loc='center right')
    micro = [x for x in allr if x['chosen'].startswith('MICRO')]
    if micro:
        xs = np.arange(len(micro)); a3.bar(xs - 0.2, [fnum(x['peer_link_up']) for x in micro], width=0.4, color='#2b3a55', label='resolveDestination (cap:)')
        a3.bar(xs + 0.2, [fnum(x['next_window_in_min']) for x in micro], width=0.4, color='#c0392b', label='chooseRoute (3 candidates)')
        a3.set_xticks(xs); a3.set_xticklabels([x['chosen'].replace('MICRO ', '') for x in micro], fontsize=6.5); a3.set_ylabel('µs per call'); a3.set_yscale('log'); a3.set_ylim(0.3, 20000); a3.grid(True, axis='y', which='both'); a3.legend(loc='upper left', fontsize=6)
        for x, v in zip(xs + 0.2, [fnum(x['next_window_in_min']) for x in micro]): a3.text(x, v * 1.2, f'{v:.0f}', ha='center', va='bottom', fontsize=5.5)
        a3.set_title('(c) Decider micro-benchmark')
    save(fig, 'fig7_routing')

# ---------- Fig. 6 发现 ----------
def fig_discovery():
    r = rows('e6_discovery.csv')
    if not r: return
    fig, (a1, a2) = plt.subplots(1, 2, figsize=(W2, H))
    for tgt, color, mk, lab in [('/24(192.168.50)', '#2b3a55', 'o', 'one live host, /24 sweep (254 hosts)'), ('single-host', '#c0392b', 's', 'one live host, /32 probe')]:
        pts = defaultdict(list)
        for x in r:
            if x['target'] == tgt and x['scan_ms'] != '': pts[int(x['timeout_ms'])].append(fnum(x['scan_ms']) / 1000)
        if pts:
            ks = sorted(pts); a1.plot(ks, [np.mean(pts[k]) for k in ks], marker=mk, color=color, label=lab)
    a1.set_xlabel('Per-host probe timeout (ms)'); a1.set_ylabel('Scan wall time (s, mean)'); a1.grid(True); a1.legend(loc='upper left'); a1.set_title('(a) Subnet scan (concurrency 32)'); a1.set_ylim(0, max(a1.get_ylim()) * 1.45)
    mc = [x for x in r if x['target'].startswith('multicast')]
    if mc:
        labels = []; vals = []
        for tgt in sorted({x['target'] for x in mc}, key=lambda s: int(''.join(ch for ch in s.split('=')[-1] if ch.isdigit()) or 0)):
            v = [fnum(x['scan_ms']) for x in mc if x['target'] == tgt]; labels.append(tgt.replace('multicast-lo ', '')); vals.append(np.mean(v))
        a2.bar(np.arange(len(vals)), vals, color=['#2b3a55', '#c0392b'][:len(vals)], edgecolor='k', lw=0.5)
        for i, v in enumerate(vals): a2.text(i, v * 1.02, f'{v:.0f} ms', ha='center', va='bottom', fontsize=6.5)
        a2.set_xticks(np.arange(len(vals))); a2.set_xticklabels(labels); a2.set_ylabel('Time to first beacon (ms, mean of 3)'); a2.set_title('(b) Multicast beacon detection (loopback)'); a2.grid(True, axis='y'); a2.set_ylim(0, max(vals) * 1.18)
    save(fig, 'fig8_discovery')

# ---------- Fig. 7 跨机（WAN）文件与时延 ----------
def fig_wan():
    r = rows('e7b_wan.csv')
    if not r: return
    fig, (a1, a2) = plt.subplots(1, 2, figsize=(W2, H), gridspec_kw={'width_ratios': [1.6, 1]})
    methods = ['starling send --file', 'scp', 'rsync']; sizes = sorted({int(x['bytes']) for x in r})
    w = 0.25; xs = np.arange(len(sizes))
    for i, m in enumerate(methods):
        v = [np.median([(fnum(x['a30_pull_ms']) / 1000) if m.startswith('starling') else fnum(x['wall_s']) for x in r if x['method'] == m and int(x['bytes']) == s]) for s in sizes]  # starling：接收端 pull 阶段（到 sha 校验通过）；scp/rsync：墙钟
        a1.bar(xs + (i - 1) * w, v, width=w, color=['#c0392b', '#2b3a55', '#b7791f'][i], label=m, edgecolor='k', lw=0.4)
        for x, y in zip(xs + (i - 1) * w, v): a1.text(x, y + 0.15, f'{y:.1f}', ha='center', va='bottom', fontsize=6)
    a1.set_xticks(xs); a1.set_xticklabels([f'{s/1048576:g} MB' for s in sizes]); a1.set_ylabel('Transfer time (s, median of 3)'); a1.set_title('(a) nuomi → a30 file transfer over SSH-forwarded path'); a1.legend(); a1.grid(True, axis='y')
    a = rows('e7a_wan.csv')
    if a:
        x = a[0]; vals = [fnum(x['p50_ms']), fnum(x['p95_ms']), fnum(x['max_ms'])]
        a2.bar(np.arange(3), vals, color=['#2b3a55', '#5b6b8c', '#c0392b'], edgecolor='k', lw=0.5)
        for i, v in enumerate(vals): a2.text(i, v + 0.2, f'{v:.1f}', ha='center', va='bottom', fontsize=6.5)
        a2.set_xticks(np.arange(3)); a2.set_xticklabels(['p50', 'p95', 'max']); a2.set_ylabel('ms'); a2.set_title(f"(b) Note → custody, n={x['msgs']}"); a2.grid(True, axis='y')
    save(fig, 'fig9_wan')

if __name__ == '__main__':
    for fn in (fig_architecture, fig_sequence, fig_decision, fig_latency, fig_routes, fig_offline, fig_routing, fig_discovery, fig_wan):
        try: fn()
        except Exception as e: print('SKIP', fn.__name__, e)
