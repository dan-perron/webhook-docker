"""Download everything the backtest needs into cache/ (resumable)."""
import datetime as dt, sys
from concurrent.futures import ThreadPoolExecutor
from . import http
from .http import ESPN, KALSHI, cached, get
from .match import kalshi_code, match

FIRST, LAST = dt.date(2025, 4, 15), dt.date(2026, 12, 23)


def ts(iso):
    return int(dt.datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp())


def markets():
    def pull():
        out = []
        for source, path in (('historical', '/historical/markets?series_ticker=KXNBAGAME&limit=1000'),
                             ('live', '/markets?series_ticker=KXNBAGAME&status=settled&limit=1000')):
            cursor = ''
            while True:
                d = get(KALSHI, path + (f'&cursor={cursor}' if cursor else ''))
                out += [{'event_ticker': m['event_ticker'], 'ticker': m['ticker'], 'result': m['result'],
                         'close_time': m['close_time'], 'source': source} for m in d['markets']]
                cursor = d.get('cursor')
                if not cursor:
                    break
        return list({m['ticker']: m for m in out}.values())
    return cached('markets', pull)


def scoreboard(day):
    def pull():
        out = []
        for e in get(ESPN, f'/scoreboard?dates={day:%Y%m%d}&limit=100')['events']:
            c = e['competitions'][0]
            side = {x['homeAway']: x for x in c['competitors']}
            out.append({'id': e['id'], 'start': e['date'], 'season': e['season']['type'],
                        'final': e['status']['type']['name'] == 'STATUS_FINAL',
                        **{h: kalshi_code(side[h]['team'].get('abbreviation', '?')) for h in side},
                        **{h + 'Score': int(side[h].get('score') or 0) for h in side}})
        return out
    return cached(f'scoreboard/{day}', pull)


def plays(g):
    def pull():
        s = get(ESPN, f'/summary?event={g["espn"]}')
        return [{'period': p['period']['number'], 'clock': p['clock']['displayValue'],
                 'wall': p.get('wallclock'), 'away': p['awayScore'], 'home': p['homeScore'],
                 'scoring': bool(p.get('scoringPlay')), 'text': p.get('text', '')}
                for p in s.get('plays', [])]
    return cached(f'plays/{g["espn"]}', pull)


def candles(g, team):
    ticker = f'{g["event"]}-{team}'
    def pull():
        a = ts(g['start']) - 3600
        q = f'?start_ts={a}&end_ts={a + 6 * 3600}&period_interval=1'
        base = '/historical/markets/' if g['source'][team] == 'historical' else '/series/KXNBAGAME/markets/'
        def cents(q, k):
            v = q.get(k + '_dollars', q.get(k)) if q else None
            return None if v is None else round(float(v) * 100, 4)
        return [[c['end_period_ts'], *[cents(c.get(side), k) for side in ('yes_bid', 'yes_ask')
                                       for k in ('open', 'high', 'low', 'close')]]
                for c in get(KALSHI, f'{base}{ticker}/candlesticks{q}')['candlesticks']]
    return cached(f'candles/{ticker}', pull)


def trades(g, team, start, end):
    """Trades in [start, end], oldest first: [time, yes price in cents, taker side]."""
    ticker = f'{g["event"]}-{team}'
    def pull():
        out, cutoff = [], ts(cached('cutoff', lambda: get(KALSHI, '/historical/cutoff'))['trades_created_ts'])
        path = '/historical/trades' if end < cutoff else '/markets/trades'
        cursor = ''
        while True:
            d = get(KALSHI, f'{path}?ticker={ticker}&min_ts={start}&max_ts={end}&limit=1000'
                    + (f'&cursor={cursor}' if cursor else ''))
            out += [[dt.datetime.fromisoformat(t['created_time'].replace('Z', '+00:00')).timestamp(),
                     round(float(t['yes_price_dollars']) * 100, 4), t['taker_outcome_side']]
                    for t in d['trades'] if not t.get('is_block_trade')]
            cursor = d.get('cursor')
            if not cursor:
                return sorted(out)
    return cached(f'trades/{ticker}-{start}-{end}', pull)


def days():
    return [FIRST + dt.timedelta(n) for n in range((LAST - FIRST).days + 1)]


def load_games():
    with ThreadPoolExecutor(8) as pool:
        boards = dict(zip([d.isoformat() for d in days()], pool.map(scoreboard, days())))
    return match(markets(), boards)


def main():
    games, dropped = load_games()
    print(len(games), 'games matched;', len(dropped), 'events dropped')
    jobs = [(plays, (g,)) for g in games] + [(candles, (g, t)) for g in games for t in (g['home'], g['away'])]
    failed = 0
    def run(job):
        nonlocal failed
        try:
            job[0](*job[1])
        except Exception as e:
            failed += 1
            print('FAILED', job[0].__name__, job[1][0]['event'], repr(e)[:200])
    with ThreadPoolExecutor(12) as pool:
        for n, _ in enumerate(pool.map(run, jobs), 1):
            if n % 500 == 0:
                print(n, 'of', len(jobs), 'backoffs', http.backoffs)
    print('done; failed', failed, 'backoffs', http.backoffs)
    return failed


if __name__ == '__main__':
    sys.exit(1 if main() else 0)
