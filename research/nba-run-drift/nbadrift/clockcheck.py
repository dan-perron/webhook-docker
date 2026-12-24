"""Are ESPN's wall-clock stamps real? Compare them with Kalshi trade-price jumps.

For close 4th quarters, correlate each scoring play's margin change with the trade
price change, shifting the stamps by -120..+120 s. Real stamps peak near zero.
Looks only at timing, never at profit, so it may use games from any date."""
import sys
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from .fetch import load_games, plays, trades
from .signals import states

LAGS = range(-120, 125, 5)
STEP = 5


def one(g):
    ss = [s for s in states(plays(g)) if s['wall']]
    prev = states(plays(g))[0]['margin']
    a, b = int(ss[0]['wall']) - 180, int(ss[-1]['wall']) + 60
    ts = trades(g, g['home'], a, b)
    if len(ts) < 200:
        return None
    grid = np.arange(a, b, STEP)
    t, p = np.array([x[0] for x in ts]), np.array([x[1] for x in ts])
    price = p[np.clip(np.searchsorted(t, grid, 'right') - 1, 0, None)]
    moves = []
    for s in ss:
        moves.append((s['wall'], s['margin'] - prev))
        prev = s['margin']
    def corr(lag):
        i = np.searchsorted(grid, [w + lag for w, _ in moves])
        ok = [(k, m) for k, (_, m) in zip(i, moves) if 0 < k < len(grid) - 2]
        # price change over the 10 s centred on the shifted stamp
        d = [price[k + 1] - price[k - 1] for k, _ in ok]
        m = [m for _, m in ok]
        return np.corrcoef(d, m)[0, 1] if np.std(d) and np.std(m) else 0
    return [corr(l) for l in LAGS]


def main():
    games, _ = load_games()
    groups = {}
    for g in games:
        season = ('2025-26 ' if '2025-10' <= g['day'] < '2026-08' else '2026-27 ' if g['day'] > '2026-08' else '2025 ') + ('regular' if g['season'] == 'regular' else 'postseason')
        end = states(plays(g))
        if len(end) > 15 and all(abs(s['margin']) <= 8 for s in end):
            groups.setdefault(season, []).append(g)
    bad = 0
    for name, gs in groups.items():
        pick = [gs[int(i)] for i in np.linspace(0, len(gs) - 1, min(8, len(gs)))]
        with ThreadPoolExecutor(8) as pool:
            cs = [(g, c) for g, c in zip(pick, pool.map(one, pick)) if c]
        mean = np.mean([c for _, c in cs], 0)
        best = LAGS[int(mean.argmax())]
        print(f'{name}: {len(cs)} close games; best shift {best:+d}s, correlation {mean.max():.2f}'
              f' (no shift {mean[len(mean) // 2]:.2f}, 60s+ away {np.mean([mean[i] for i, l in enumerate(LAGS) if abs(l) >= 60]):.2f})')
        print('   per game:', ', '.join(f'{g["event"][10:]} {LAGS[int(np.argmax(c))]:+d}s ({max(c):.2f})' for g, c in cs))
        bad += abs(best) > 30
    return bad


if __name__ == '__main__':
    sys.exit(main())
