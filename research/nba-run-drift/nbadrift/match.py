"""Kalshi ticker <-> ESPN game: by Eastern date and both teams, or not at all."""
import datetime as dt
from collections import Counter

# ESPN abbreviation -> Kalshi ticker code, where they differ.
ESPN_TO_KALSHI = {'GS': 'GSW', 'NO': 'NOP', 'NY': 'NYK', 'SA': 'SAS', 'UTAH': 'UTA', 'WSH': 'WAS'}
TEAMS = set('ATL BOS BKN CHA CHI CLE DAL DEN DET GSW HOU IND LAC LAL MEM MIA MIL MIN NOP NYK '
            'OKC ORL PHI PHX POR SAC SAS TOR UTA WAS'.split())
# ESPN season types. 5 is the play-in, counted with the postseason.
SEASON = {1: 'preseason', 2: 'regular', 3: 'playoffs', 5: 'play-in'}


def kalshi_code(espn):
    return ESPN_TO_KALSHI.get(espn, espn)


def parse_event(ticker):
    """KXNBAGAME-26DEC23DENLAL -> (date, away, home)."""
    body = ticker.split('-')[1]
    day = dt.datetime.strptime(body[:7], '%y%b%d').date()
    teams = body[7:]
    if len(teams) != 6 or teams[:3] not in TEAMS or teams[3:] not in TEAMS:
        raise ValueError(f'unknown teams in {ticker}')
    return day, teams[:3], teams[3:]


def match(markets, scoreboards):
    """(games, dropped): dropped counts Kalshi events by reason."""
    espn = {}
    for day, board in scoreboards.items():
        for e in board:
            espn.setdefault((day, frozenset((e['away'], e['home']))), []).append(e)
    events = {}
    for m in markets:
        events.setdefault(m['event_ticker'], {})[m['ticker']] = m
    games, dropped = [], []
    for ev, ms in sorted(events.items()):
        def drop(why):
            dropped.append((ev, why))
        try:
            day, away, home = parse_event(ev)
        except ValueError:
            drop('not two NBA teams'); continue
        found = espn.get((day.isoformat(), frozenset((away, home))), [])
        if len(found) != 1:
            drop('no single ESPN game that date'); continue
        g = found[0]
        if g['season'] == 1:
            drop('preseason'); continue
        if g['season'] not in SEASON:
            drop('exhibition'); continue
        if not g['final']:
            drop('not played to a final (postponed or in progress)'); continue
        by_team = {t.rsplit('-', 1)[1]: m for t, m in ms.items()}
        if set(by_team) != {away, home}:
            drop('Kalshi lists only one team\'s market'); continue
        winner = g['home'] if g['homeScore'] > g['awayScore'] else g['away']
        if any(by_team[t]['result'] != ('yes' if t == winner else 'no') for t in by_team):
            drop('Kalshi result is not the ESPN winner'); continue
        games.append({'event': ev, 'day': day.isoformat(), 'espn': g['id'], 'start': g['start'],
                      'season': SEASON[g['season']], 'home': g['home'], 'away': g['away'],
                      'winner': winner, 'source': {t: by_team[t]['source'] for t in by_team}})
    twice = {k for k, n in Counter(g['espn'] for g in games).items() if n > 1}
    dropped += [(g['event'], 'two Kalshi events for one game') for g in games if g['espn'] in twice]
    games = [g for g in games if g['espn'] not in twice]
    return sorted(games, key=lambda g: (g['start'], g['event'])), dropped
