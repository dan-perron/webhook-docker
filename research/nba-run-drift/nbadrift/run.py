"""Usage: python -m nbadrift.run dev | sensitivity | final

dev and sensitivity only ever load the first 70% of games. final scores the last
30% once: it writes holdout.json and refuses to run again while that exists."""
import glob, hashlib, json, os, sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from . import align, peaks
from .fetch import candles, load_games, plays, trades, ts
from .signals import first_signal, states, wall_ts
from .stats import boot
from .trades import MAX_SPREAD, Book, enter, fee, first_candle, result

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXITS = {'3 min': 3, '5 min': 5, 'settlement': None}
# 70% of the usable games when the split was first made (April 15, 2026). Kept as a
# date so later fixes to which games are usable cannot move a game across it.
LAST_DEV_DAY = '2026-04-15'
DRIFT = range(-3, 11)


def usable():
    """All usable games by date, plus every dropped event with its reason."""
    games, dropped = load_games()
    out = []
    with open(align.PATH) as f:
        shifts = json.load(f)
    def check(g):
        if align.misaligned(shifts[g['event']]):
            return 'ESPN clock an hour off (daylight-saving change)'
        if any(p['wall'] and wall_ts(p['wall']) > ts(g['start']) + 5 * 3600 for p in plays(g)):
            return 'ESPN clock a day off for some or all plays'
        ss = [s for s in states(plays(g)) if s['wall']]
        if not ss:
            return 'no 4th-quarter wall-clock times'
        a, b = first_candle(ss[0]['wall']), int(ss[-1]['wall'])
        for t in (g['home'], g['away']):
            k = book(g, t)
            need = range(a, b, 60)
            if sum(m in k.open or (m > k.last and k.decided) for m in need) < 0.8 * len(need):
                return 'candles missing for over 20% of the 4th quarter'
    with ThreadPoolExecutor(4) as pool:
        for g, why in zip(games, pool.map(check, games)):
            if why:
                dropped.append((g['event'], why))
            else:
                out.append(g)
    return out, dropped


def split(games):
    return ([g for g in games if g['day'] <= LAST_DEV_DAY], [g for g in games if g['day'] > LAST_DEV_DAY])


def book(g, team):
    return Book(candles(g, team), team == g['winner'])


def signal(g, run=5):
    s = first_signal(plays(g), run)
    if s and 'error' not in s:
        s['team'], s['other'] = (g['home'], g['away']) if s['side'] == 'home' else (g['away'], g['home'])
    return s


def drift(b, wall):
    t0 = first_candle(wall)
    mids, last = [], None
    for k in DRIFT:
        q = b.open.get(t0 + 60 * k)
        if q and None not in q:
            last = sum(q) / 2
        elif t0 + 60 * k > b.last:
            last = b.settles
        mids.append(last)
    base = mids[-DRIFT.start]
    return None if base is None or None in mids else [m - base for m in mids]


def evaluate(games):
    rows, skipped, hows, drifts, samples = {}, Counter(), Counter(), [], []
    signals = 0
    for g in games:
        s = signal(g)
        if not s:
            continue
        if 'error' in s:
            skipped['signal without a wall-clock time'] += 1
            continue
        signals += 1
        d = drift(book(g, s['team']), s['wall'])
        if d:
            drifts.append(d)
        for side, team in (('FOLLOW', s['team']), ('FADE', s['other'])):
            b = book(g, team)
            e, why = enter(b, s['wall'])
            if why:
                skipped[f'{side}: {why}'] += 1
                continue
            start, bid, ask = e
            for name, hold in EXITS.items():
                r = result(b, start, ask, (bid + ask) / 2, hold)
                rows.setdefault(f'{side} {name}', []).append(r)
                hows[f'{side} {name}: {r["how"]}'] += 1
                if side == 'FOLLOW' and hold == 5:
                    samples.append({'event': g['event'], 'bought': team, **{k: s[k] for k in ('text', 'clock', 'before', 'after', 'score', 'wall')},
                                    'entry': start, 'bid': bid, 'ask': ask, 'exit_at': start + 300, 'exit_bid': r['exit'], 'net': r['net']})
    table = {}
    for k, rs in rows.items():
        col = lambda f: [r[f] for r in rs]
        table[k] = {'n': len(rs), 'gross': boot(col('gross')), 'net': boot(col('net')),
                    'gross_pct': boot(col('gross'), col('mid')), 'net_pct': boot(col('net'), col('stake'))}
    ms, why = [], Counter()
    for g in games:
        for team in (g['home'], g['away']):
            b = book(g, team)
            m = peaks.moments(plays(g), b)
            if isinstance(m, str):
                why[m] += 1
            else:
                ms.append((m, b.won))
    c = peaks.compare(ms)
    f = np.array(c['first'])
    peak = {'underdogs': len(ms), 'won': sum(w for _, w in ms), 'why': why,
            'games_hi': c['games_hi'], 'games_ot': c['games_ot'], 'point': c['point'].tolist(), 'ci': c['ci'].tolist(),
            'hi': c['hi'].tolist(), 'ot': c['ot'].tolist(),
            'first': {'n': len(f), 'win': f[:, 0].mean(), 'price': f[:, 1].mean(), 'edge': boot(f[:, 0] - f[:, 1])}}
    dr = np.array(drifts)
    band = [boot(dr[:, i]) for i in range(dr.shape[1])]
    pick = [samples[int(i)] for i in np.linspace(0, len(samples) - 1, 5)]
    return {'games': len(games), 'from': games[0]['day'], 'to': games[-1]['day'], 'signals': signals,
            'skipped': skipped, 'exits': hows, 'table': table, 'peak': peak, 'drift': band, 'drift_n': len(dr), 'samples': pick}


def sensitivity(games):
    runs, delays, holds = (4, 5, 6, 8), (0, 30, 60, 120), (1, 3, 5, 10, None)
    sig = {r: [(g, s) for g in games if (s := signal(g, r)) and 'error' not in s] for r in runs}
    jobs = {(g['event'], t, int(s['wall'])): (g, t, int(s['wall']), int(s['wall']) + 185)
            for ss in sig.values() for g, s in ss for t in (s['team'], s['other'])}
    print(len(jobs), 'trade windows')
    with ThreadPoolExecutor(12) as pool:
        got = dict(zip(jobs, pool.map(lambda a: trades(*a), jobs.values())))
    out = []
    for r in runs:
        for d in delays:
            for side in ('FOLLOW', 'FADE'):
                entries = []
                for g, s in sig[r]:
                    team = s['team'] if side == 'FOLLOW' else s['other']
                    b, at = book(g, team), s['wall'] + d
                    q = b.quote(int(at // 60) * 60)
                    # First trade in the next 60 s where someone bought this team at the ask.
                    t = next((x for x in got[(g['event'], team, int(s['wall']))] if at <= x[0] <= at + 60 and x[2] == 'yes'), None)
                    if t and q and q[1] - q[0] <= MAX_SPREAD + 1e-9:
                        entries.append((b, t[0], t[1]))
                for h in holds:
                    net = []
                    for b, at, price in entries:
                        out_bid, _, how = b.exit(first_candle(at + h * 60)) if h else (b.settles, 0, 'settled first')
                        net.append(out_bid - price - fee(price) - (0 if how == 'settled first' else fee(out_bid)))
                    out.append({'run': r, 'delay': d, 'side': side, 'hold': h, 'n': len(net), 'net': boot(net, draws=4000)})
    return out


def save(name, value):
    with open(os.path.join(ROOT, name), 'w') as f:
        json.dump(value, f, indent=1, default=float)


def show(r):
    print(r['games'], 'games', r['from'], 'to', r['to'], '|', r['signals'], 'signals', dict(r['skipped']))
    for k, v in r['table'].items():
        print(f'{k:20s} n={v["n"]} gross {v["gross"][0]:+.2f} [{v["gross"][1]:+.2f},{v["gross"][2]:+.2f}]  net {v["net"][0]:+.2f} [{v["net"][1]:+.2f},{v["net"][2]:+.2f}]  {100 * v["net_pct"][0]:+.1f}%')
    print('exits', dict(r['exits']))
    p = r['peak']
    print('peaks', p['underdogs'], 'games', p['games_hi'], p['games_ot'], 'edge high/other/diff', np.round(p['point'], 2), np.round(p['ci'], 2).tolist(), 'first', p['first'])
    print('drift', [round(b[0], 2) for b in r['drift']])


def main(mode):
    lock = os.path.join(ROOT, 'holdout.json')
    if mode == 'final' and os.path.exists(lock):
        sys.exit('The last 30% has already been scored; see holdout.json.')
    games, dropped = usable()
    dev, held = split(games)
    if mode == 'sensitivity':
        save('sensitivity.json', sensitivity(dev))
        return
    code = hashlib.sha256(b''.join(open(f, 'rb').read() for f in sorted(glob.glob(ROOT + '/nbadrift/*.py')))).hexdigest()
    r = evaluate(dev if mode == 'dev' else held)
    r['code_sha256'] = code
    if mode == 'dev':
        r['seasons'] = Counter(g['season'] for g in games)
        r['dropped'] = Counter(w for _, w in dropped)
        r['dropped_events'] = sorted(dropped)
        r['holdout_games'] = len(held)
    save('dev.json' if mode == 'dev' else 'holdout.json', r)
    show(r)


if __name__ == '__main__':
    if len(sys.argv) != 2 or sys.argv[1] not in ('dev', 'sensitivity', 'final'):
        sys.exit(__doc__)
    main(sys.argv[1])
