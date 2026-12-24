"""Second test: does a pregame underdog's new high predict anything beyond its price?"""
import numpy as np
from .signals import wall_ts
from .trades import MAX_SPREAD

BUCKETS = (40, 50, 60, 70, 80, 90, 100)


def moments(plays, book):
    """(kind, mid, bid) for each 4th-quarter minute at 40%+, or a reason string.
    kind: 'first' (first new high of the 4th), 'high' (later new high) or 'other'.
    A new high beats every earlier in-game minute-open midpoint."""
    walls = [(p['period'], wall_ts(p['wall'])) for p in plays if p['wall']]
    q4 = [w for q, w in walls if q == 4]
    if not q4:
        return 'no 4th-quarter times'
    tip, start, end = min(w for _, w in walls), min(q4), max(q4)
    pre = [t for t in book.open if t <= tip and book.quote(t)]
    if not pre or tip - max(pre) > 1800:
        return 'no pregame price'
    pregame = sum(book.quote(max(pre))) / 2
    if not 20 <= pregame <= 35:
        return 'not a 20-35% underdog'
    best, out, seen = 0, [], False
    for t in sorted(t for t in book.open if t > tip and t <= end):
        q = book.quote(t)
        if not q or q[1] - q[0] > MAX_SPREAD + 1e-9:
            continue
        mid = sum(q) / 2
        if t >= start and mid >= 40:
            kind = 'other' if mid <= best else 'high' if seen else 'first'
            seen = seen or kind == 'first'
            out.append((kind, mid, q[0]))
        best = max(best, mid)
    return out


def tables(games):
    """games: list of (moments, won). Per-game sums so the bootstrap resamples games."""
    k = len(BUCKETS) - 1
    hi, ot = np.zeros((len(games), k, 3)), np.zeros((len(games), k, 3))
    first = []
    for i, (ms, won) in enumerate(games):
        for kind, mid, _ in ms:
            b = min(int(mid // 10) - 4, k - 1)
            (ot if kind == 'other' else hi)[i, b] += (1, won * 100, mid)
            if kind == 'first':
                first.append((won * 100, mid))
    return hi, ot, first


def compare(games, draws=10_000, seed=1):
    """Win rate minus price at new highs, elsewhere, and the difference with the
    'other' minutes reweighted to the new highs' price mix."""
    hi, ot, first = tables(games)
    def stat(h, o):  # h, o: buckets x (n, wins, price), leading axes allowed
        with np.errstate(all='ignore'):
            edge_h = (h[..., 1] - h[..., 2]).sum(-1) / h[..., 0].sum(-1)
            each = (o[..., 1] - o[..., 2]) / o[..., 0]
            w = np.where(o[..., 0] > 0, h[..., 0], 0)
            edge_o = (np.nan_to_num(each) * w).sum(-1) / w.sum(-1)
        return np.stack([edge_h, edge_o, edge_h - edge_o], -1)
    rng = np.random.default_rng(seed)
    n = len(games)
    bs = []
    for _ in range(draws):
        c = np.bincount(rng.integers(0, n, n), minlength=n)
        bs.append(stat(np.tensordot(c, hi, 1), np.tensordot(c, ot, 1)))
    ci = np.nanpercentile(bs, [2.5, 97.5], axis=0)
    return {'point': stat(hi.sum(0), ot.sum(0)), 'ci': ci, 'hi': hi.sum(0), 'ot': ot.sum(0),
            'games_hi': int((hi[..., 0].sum(1) > 0).sum()), 'games_ot': int((ot[..., 0].sum(1) > 0).sum()),
            'first': first}
