"""Quotes, fees and simulated trades. Prices are cents per $1 contract."""
import math

MAX_SPREAD = 4


def fee(price):
    """Kalshi taker fee in cents per contract, unrounded: 0.07 x P x (1-P)."""
    p = price / 100
    return 7 * p * (1 - p)


class Book:
    """One team's market: 1-minute candles keyed by the second they START."""
    def __init__(self, rows, won):
        # row: end_ts, bid open/high/low/close, ask open/high/low/close
        self.open = {r[0] - 60: (r[1], r[5]) for r in rows}
        # Kalshi writes no candle for a minute in which nothing changed. In a decided
        # game (bid 97+ or ask 3-) the standing quote is carried across such gaps.
        # Any other gap stays missing: a live game's quote should not stand still.
        self.frozen = set()
        rows = sorted(rows)
        for r, nxt in zip(rows, rows[1:]):
            if r[4] is not None and r[8] is not None and (r[4] >= 97 or r[8] <= 3):
                for t in range(r[0], nxt[0] - 60, 60):
                    self.open[t] = (r[4], r[8])
                    self.frozen.add(t)
        # Decided before the last candle: nothing changes until settlement.
        self.decided = bool(rows) and rows[-1][4] is not None and rows[-1][8] is not None \
            and (rows[-1][4] >= 97 or rows[-1][8] <= 3)
        self.won = won
        self.last = max(self.open, default=0)

    def quote(self, start):
        """(bid, ask) at the start of that minute, or None unless two-sided."""
        q = self.open.get(start)
        if not q or q[0] is None or q[1] is None or q[0] <= 0 or q[1] >= 100 or q[0] >= q[1]:
            return None
        return q

    @property
    def settles(self):
        return 100.0 if self.won else 0.0

    def exit(self, start):
        """(bid, mid, how) at the first minute from `start` with a bid, else settlement.
        Selling needs only a bid, so 99 bid with nothing offered still counts."""
        for t in range(start, self.last + 1, 60):
            bid, ask = self.open.get(t, (None, None))
            if bid is not None and bid > 0:
                mid = (bid + (100 if ask is None else ask)) / 2
                return bid, mid, 'on time' if t == start else 'later quote'
        return self.settles, self.settles, 'settled first'


def first_candle(ts):
    """Start of the first minute candle beginning at or after ts."""
    return math.ceil(ts / 60) * 60


def enter(book, signal_wall, delay=60):
    """((start, bid, ask), None) or (None, reason)."""
    start = first_candle(signal_wall + delay)
    q = book.quote(start)
    if not q:
        return None, 'missing quote'
    if q[1] - q[0] > MAX_SPREAD + 1e-9:
        return None, 'spread over 4c'
    return (start, *q), None


def result(book, start, ask, mid, hold):
    """One contract bought at `ask`; hold = minutes, or None for settlement.
    gross is midpoint to midpoint; net is ask to bid less fees."""
    if hold is None:
        out_bid = out_mid = book.settles
        how, exit_fee = 'settlement', 0.0
    else:
        out_bid, out_mid, how = book.exit(start + hold * 60)
        exit_fee = 0.0 if how == 'settled first' else fee(out_bid)
    return {'gross': out_mid - mid, 'net': out_bid - ask - fee(ask) - exit_fee,
            'stake': ask, 'mid': mid, 'exit': out_bid, 'how': how}
