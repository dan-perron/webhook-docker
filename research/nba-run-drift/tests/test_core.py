import pytest
from nbadrift.match import TEAMS, kalshi_code, match, parse_event
from nbadrift.peaks import moments
from nbadrift.signals import clock_seconds, first_signal
from nbadrift.trades import Book, enter, fee, first_candle, result


def play(clock, away, home, wall, period=4):
    return {'period': period, 'clock': clock, 'away': away, 'home': home, 'scoring': True, 'text': '',
            'wall': None if wall is None else f'2026-01-01T03:{wall // 60:02d}:{wall % 60:02d}Z'}


def book(quotes, won=True):
    return Book([[t + 60, b, b, b, b, a, a, a, a] for t, (b, a) in quotes.items()], won)


# Fees
@pytest.mark.parametrize('price,cents', [(50, 1.75), (10, .63), (90, .63), (20, 1.12), (0, 0), (100, 0)])
def test_fee(price, cents):
    assert fee(price) == pytest.approx(cents)


def test_round_trip_and_settlement_fees():
    b = book({0: (49, 50), 180: (59, 60)})
    r = result(b, 0, 50, 49.5, 3)
    assert r['net'] == pytest.approx(59 - 50 - 1.75 - 7 * .59 * .41)
    assert r['gross'] == pytest.approx(10)
    assert result(b, 0, 50, 49.5, None)['net'] == pytest.approx(100 - 50 - 1.75)  # none at settlement
    r = result(b, 0, 50, 49.5, 5)  # market gone: settlement value, no exit fee
    assert r['how'] == 'settled first' and r['net'] == pytest.approx(48.25)


# Mapping
def test_all_teams_map():
    espn = 'ATL BOS BKN CHA CHI CLE DAL DEN DET GS HOU IND LAC LAL MEM MIA MIL MIN NO NY OKC ORL PHI PHX POR SAC SA TOR UTAH WSH'
    assert {kalshi_code(t) for t in espn.split()} == TEAMS and len(TEAMS) == 30


def test_parse_event():
    day, away, home = parse_event('KXNBAGAME-26DEC23DENLAL')
    assert (day.isoformat(), away, home) == ('2026-12-23', 'DEN', 'LAL')
    with pytest.raises(ValueError):
        parse_event('KXNBAGAME-26FEB15USAWLD')


def mk(team, result):
    return {'event_ticker': 'KXNBAGAME-26JAN15BOSMIA', 'ticker': f'KXNBAGAME-26JAN15BOSMIA-{team}', 'result': result, 'source': 'historical'}


def espn(**kw):
    return {'2026-01-15': [{'id': '1', 'start': '2026-01-16T00:30Z', 'season': 2, 'final': True,
                            'home': 'MIA', 'away': 'BOS', 'homeScore': 100, 'awayScore': 110, **kw}]}


def test_match_gives_each_team_its_own_market():
    games, dropped = match([mk('BOS', 'yes'), mk('MIA', 'no')], espn())
    assert games[0]['winner'] == 'BOS' and not dropped
    # ESPN swapping home and away still finds the game, with the right winner.
    games, _ = match([mk('BOS', 'yes'), mk('MIA', 'no')], espn(home='BOS', away='MIA', homeScore=110, awayScore=100))
    assert games[0]['winner'] == 'BOS'


@pytest.mark.parametrize('markets,board', [
    ([mk('BOS', 'no'), mk('MIA', 'yes')], espn()),        # result contradicts ESPN
    ([mk('BOS', 'yes')], espn()),                         # one market only
    ([mk('BOS', 'yes'), mk('MIA', 'no')], espn(season=1)),
    ([mk('BOS', 'yes'), mk('MIA', 'no')], {}),
])
def test_match_drops(markets, board):
    games, dropped = match(markets, board)
    assert not games and len(dropped) == 1


# Signal
def test_clock():
    assert clock_seconds('9:05') == 545 and clock_seconds('34.5') == 34.5


def test_signal_fires_on_the_play_that_completes_the_run():
    s = first_signal([play('10:30', 80, 80, 0), play('8:50', 80, 82, 60), play('8:20', 80, 85, 90), play('7:50', 80, 88, 120)])
    assert (s['clock'], s['side'], s['before'], s['after']) == (500, 'home', 0, 5)


def test_signal_limits():
    # Margin before was 7: no signal, though the swing is 5.
    assert first_signal([play('10:00', 80, 87, 0), play('8:00', 85, 87, 60)]) is None
    # The same swing over more than 2:00 of clock.
    assert first_signal([play('11:30', 80, 80, 0), play('8:50', 80, 83, 60), play('6:40', 80, 85, 200)]) is None
    # Outside 9:00 to 2:00.
    assert first_signal([play('11:00', 80, 80, 0), play('9:30', 80, 85, 60)]) is None
    assert first_signal([play('3:00', 80, 80, 0), play('1:59', 80, 85, 60)]) is None


def test_state_still_current_at_window_start_counts():
    # 0-0 stood from 10:00 until 8:30, inside the 2:00 before 7:00.
    assert first_signal([play('10:00', 80, 80, 0), play('8:30', 82, 80, 60), play('7:00', 85, 80, 200)])['side'] == 'away'


def test_backwards_stamp_never_makes_a_signal_earlier():
    s = first_signal([play('9:30', 80, 80, 0), play('8:50', 80, 82, 100), play('8:20', 80, 85, 40)])
    assert s['wall'] == first_signal([play('9:30', 80, 80, 0), play('8:20', 80, 85, 100)])['wall']


def test_entry_never_precedes_signal_plus_delay():
    for t in range(1000, 1130):
        assert 0 <= first_candle(t + 60) - (t + 60) < 60
    b = book({t: (40, 41) for t in range(0, 6000, 60)})
    assert enter(b, 1000)[0][0] == 1080


def test_entry_skips():
    assert enter(book({1080: (40, 45)}), 1000)[1] == 'spread over 4c'
    assert enter(book({1080: (40, 44)}), 1000)[0]
    assert enter(book({1080: (0, 3)}), 1000)[1] == 'missing quote'
    assert enter(book({1140: (40, 41)}), 1000)[1] == 'missing quote'


def test_peaks_use_only_earlier_prices():
    t0 = 1767236400  # 2026-01-01T03:00:00Z
    b = book({t0 - 60 + 60 * i: (m - .5, m + .5) for i, m in enumerate([30, 30, 38, 42, 41, 50, 48])})
    ps = [play('12:00', 0, 0, 0, 1), play('12:00', 0, 0, 90), play('5:00', 0, 0, 300)]
    assert [k for k, _, _ in moments(ps, b)] == ['first', 'other', 'high', 'other']


def test_exit_sells_to_a_bid_with_nothing_offered():
    b = book({0: (90, 92), 180: (99, 100)})
    r = result(b, 0, 92, 91, 3)
    assert r['how'] == 'on time' and r['net'] == pytest.approx(99 - 92 - fee(92) - fee(99))


def test_only_decided_quotes_are_carried_across_gaps():
    b = book({0: (99, 100), 300: (99, 100)})
    assert b.open[180] == (99, 100) and 180 in b.frozen
    b = book({0: (50, 51), 300: (60, 61)})
    assert 180 not in b.open and b.exit(180) == (60, 60.5, 'later quote')
    assert enter(b, 100)[1] == 'missing quote'


def test_carried_quote_is_the_earlier_close():
    b = Book([[60, 90, 98, 90, 98, 92, 99, 92, 99], [240, 40, 41, 40, 41, 42, 43, 42, 43]], True)
    assert b.open[60] == b.open[120] == (98, 99) and b.open[180] == (40, 42)
