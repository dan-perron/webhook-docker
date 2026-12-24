"""Is every game's ESPN clock right? For each game, shift the stamps by whole minutes
and find where scoring lines up best with the price. Timing only, never profit.
Writes align.json: event -> [best shift, correlation there, correlation unshifted]."""
import json, os
from collections import Counter
from multiprocessing import Pool
import numpy as np
from .fetch import candles, load_games, plays
from .signals import wall_ts

PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'align.json')
SHIFTS = range(-240, 241)


def one(g):
    c = {r[0] // 60 - 1: (r[1] + r[5]) / 2 for r in candles(g, g['home']) if r[1] is not None and r[5] is not None}
    ps = [(wall_ts(p['wall']), p['home'] - p['away']) for p in plays(g) if p['wall']]
    if len(c) < 60 or len(ps) < 100:
        return g['event'], None
    lo, hi = min(c), max(c)
    price = np.full(hi - lo + 1, np.nan)
    for k, v in c.items():
        price[k - lo] = v
    for i in range(1, len(price)):  # no candle means no change
        if np.isnan(price[i]):
            price[i] = price[i - 1]
    move = np.diff(price)
    first, last = int(min(ps)[0] // 60), int(max(ps)[0] // 60)
    runs, prev = np.zeros(last - first + 1), 0
    for t, m in ps:
        runs[int(t // 60) - first] += m - prev
        prev = m
    best = {}
    for s in SHIFTS:
        a = first + s - lo
        i0, i1 = max(0, a), min(len(move), a + len(runs))
        if i1 - i0 < 60:
            continue
        x, y = runs[i0 - a:i1 - a], move[i0:i1]
        ok = ~np.isnan(y)
        if ok.sum() >= 40 and x[ok].std() and y[ok].std():
            best[s] = float(np.corrcoef(x[ok], y[ok])[0, 1])
    if not best:
        return g['event'], None
    s = max(best, key=best.get)
    return g['event'], [s, round(best[s], 3), round(best.get(0, 0), 3)]


def misaligned(a):
    """More than a minute off, strongly, and clearly better there than unshifted.
    Weak matches at odd shifts are blowouts whose price barely moved; dropping those
    would bias the sample, so they stay."""
    return a is not None and abs(a[0]) > 1 and a[1] >= 0.5 and a[1] - a[2] > 0.1


def main():
    games, _ = load_games()
    with Pool(8) as pool:
        out = dict(pool.map(one, games, chunksize=20))
    with open(PATH, 'w') as f:
        json.dump(out, f, indent=0)
    ok = [a for a in out.values() if a and not misaligned(a)]
    print(len(out), 'games; best shift in minutes', sorted(Counter(a[0] for a in ok).items()))
    print('aligned: median correlation', np.median([a[2] for a in ok]))
    for e, a in out.items():
        if misaligned(a):
            print('misaligned', e, a)


if __name__ == '__main__':
    main()
