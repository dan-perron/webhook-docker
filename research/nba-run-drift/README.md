# NBA run drift backtest

Do Kalshi's live NBA prices keep moving after a 5-point run, and is a pregame
underdog's new high a good moment to hedge? The answers are in
[RESULTS.md](RESULTS.md).

Research only: it reads public Kalshi and ESPN endpoints, has no API key and no
order code, and shares nothing with the bets app.

```bash
bin/run python -m pytest -q -p no:cacheprovider   # fees, team mapping, signal and entry timing
bin/run python -m nbadrift.fetch                  # download to cache/ (gitignored, resumable)
bin/run python -m nbadrift.clockcheck | tee clockcheck.txt
bin/run python -m nbadrift.align                  # every game's ESPN clock vs prices -> align.json
bin/run python -m nbadrift.run dev                # first 70% of games -> dev.json
bin/run python -m nbadrift.run sensitivity        # first 70% only -> sensitivity.json
bin/run python -m nbadrift.run final              # last 30%, once -> holdout.json
bin/run python -m nbadrift.report                 # RESULTS.md and drift.png
```

`final` refuses to run while `holdout.json` exists. The rules were committed
before it ran; `holdout.json` records a hash of the code that scored it.

## Rules

- **Signal**: first 4th-quarter scoring play, with 9:00 to 2:00 left, that leaves
  the margin 5+ better for one team than at some point in the previous 2:00 of
  game clock, when the margin was 6 or less. One per game.
- **Entry**: the opening ask of the first 1-minute candle starting 60+ seconds
  after that play, on the bought team's own market. Skipped if there is no
  two-sided quote or the spread is over 4¢.
- **Exit**: the opening bid 3 or 5 minutes after entry (or the next usable quote,
  or the settlement value if there is none), or hold to settlement.
- **Fee**: 0.07 x P x (1-P) per contract, unrounded, on each market order. None at
  settlement.
- **Quotes**: Kalshi writes no candle for a minute in which nothing changed. In a
  decided game (97+ bid or 3- ask) the last quote is carried forward; any other
  gap counts as missing.
- **Split**: games through April 15, 2026 are the first 70%.
- **New high** (second test): a 4th-quarter minute whose opening midpoint is 40%+
  and above every earlier in-game minute's, for a team priced 20-35% before tip-off.
