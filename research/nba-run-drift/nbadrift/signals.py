"""The run signal, from play-by-play alone (no prices)."""
import datetime as dt

EARLIEST, LATEST = 9 * 60, 2 * 60  # seconds left in the 4th
WINDOW = 120                       # game-clock seconds
MAX_BEFORE = 6                     # margin before the run


def clock_seconds(text):
    if ':' in text:
        m, s = text.split(':')
        return int(m) * 60 + float(s)
    return float(text)


def wall_ts(iso):
    return dt.datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp()


def states(plays):
    """4th-quarter score states, oldest first: dicts of clock, margin (home - away), wall, text.

    `wall` is the latest wall-clock stamp seen up to that play, so a stamp that runs
    backwards can never make a play look known earlier than the ones before it."""
    before, out, latest = 0, [], 0.0
    for p in plays:
        if p['wall']:
            latest = max(latest, wall_ts(p['wall']))
        margin = p['home'] - p['away']
        if p['period'] < 4:
            before = margin
            continue
        if p['period'] > 4:
            break
        if not out:
            out.append({'clock': 720.0, 'margin': before, 'wall': None, 'text': 'start of 4th'})
        if margin != out[-1]['margin']:
            out.append({'clock': clock_seconds(p['clock']), 'margin': margin,
                        'wall': latest if p['wall'] else None, 'text': p['text'],
                        'score': (p['away'], p['home'])})
    return out


def first_signal(plays, run=5):
    """First scoring play completing a run, or None.

    A run: the margin is `run`+ better for one team than in some state that was
    current during the previous 2:00 of game clock and was within 6 points."""
    s = states(plays)
    for i, now in enumerate(s):
        if i == 0 or not LATEST <= now['clock'] <= EARLIEST:
            continue
        moves = [(abs(now['margin'] - was['margin']), j) for j, was in enumerate(s[:i])
                 if s[j + 1]['clock'] <= now['clock'] + WINDOW
                 and abs(was['margin']) <= MAX_BEFORE
                 and abs(now['margin'] - was['margin']) >= run]
        if not moves:
            continue
        if now['wall'] is None:
            return {'error': 'no wall-clock time'}
        was = s[max(moves)[1]]
        return {'wall': now['wall'], 'clock': now['clock'], 'before': was['margin'],
                'after': now['margin'], 'side': 'home' if now['margin'] > was['margin'] else 'away',
                'score': now['score'], 'text': now['text']}
    return None
