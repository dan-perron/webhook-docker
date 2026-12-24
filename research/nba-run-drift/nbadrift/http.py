"""Throttled, disk-cached GETs. Read-only public endpoints; nothing here can order."""
import gzip, json, os, threading, time, urllib.error, urllib.request

CACHE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'cache')
KALSHI = 'https://external-api.kalshi.com/trade-api/v2'
ESPN = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba'


class Throttle:
    def __init__(self, per_second):
        self.gap, self.next, self.lock = 1 / per_second, 0.0, threading.Lock()

    def wait(self):
        with self.lock:
            now = time.monotonic()
            at = max(now, self.next)
            self.next = at + self.gap
        time.sleep(max(0, at - now))

    def pause(self, seconds):
        with self.lock:
            self.next = max(self.next, time.monotonic() + seconds)


THROTTLES = {KALSHI: Throttle(8), ESPN: Throttle(4)}
backoffs = 0


def get(base, path):
    global backoffs
    throttle = THROTTLES[base]
    for attempt in range(8):
        throttle.wait()
        try:
            req = urllib.request.Request(base + path, headers={'User-Agent': 'research'})
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code != 429 and e.code < 500:
                raise
            backoffs += 1
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            backoffs += 1
        throttle.pause(min(60, 2 ** attempt))
        time.sleep(min(60, 2 ** attempt))
    raise RuntimeError(f'gave up on {path}')


def cached(name, make):
    """The cached value for name, or make() saved atomically."""
    path = os.path.join(CACHE, name + '.json.gz')
    if os.path.exists(path):
        with gzip.open(path, 'rt') as f:
            return json.load(f)
    value = make()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f'{path}.{threading.get_ident()}.tmp'
    with gzip.open(tmp, 'wt') as f:
        json.dump(value, f)
    os.replace(tmp, path)
    return value
