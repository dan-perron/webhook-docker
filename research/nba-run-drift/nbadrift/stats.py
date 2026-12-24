import numpy as np

DRAWS = 10_000


def boot(num, den=None, draws=DRAWS, seed=1):
    """Mean of num (or sum(num)/sum(den)) with a 95% interval, resampling games (rows)."""
    num = np.asarray(num, float)
    den = np.ones_like(num) if den is None else np.asarray(den, float)
    if len(num) < 2 or not den.any():
        return None
    rng = np.random.default_rng(seed)
    out = []
    for _ in range(0, draws, 500):
        i = rng.integers(0, len(num), (500, len(num)))
        d = den[i].sum(1)
        out.append(num[i].sum(1)[d != 0] / d[d != 0])
    out = np.concatenate(out)
    lo, hi = np.percentile(out, [2.5, 97.5])
    return num.sum() / den.sum(), lo, hi, out.std()
