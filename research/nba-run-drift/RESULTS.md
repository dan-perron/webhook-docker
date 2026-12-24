# Do Kalshi NBA prices keep drifting after a run?

**Verdict.** No, you can't make money by following runs this way. On the last 30% of games, buying the team that made the run and selling 5 minutes later lost 2.0¢ per contract after costs (95% interval -4.0 to -0.1), and on the first 70% it lost 3.2¢ (-4.3 to -2.1). Prices jump about 12¢ over the minutes of the run and have already adjusted by the first quote after the basket. The drift after that averages 1.3¢ or less at 5 minutes, and costs are over 3¢. Fading the run lost money after costs at every exit in both periods. Following and holding to settlement shows no edge: its interval includes zero in both periods. For hedging, a pregame underdog's new 4th-quarter high shows no edge either: its later win rate was not reliably different from its price, or from other 4th-quarter minutes at similar prices. So there is no evidence that hedging at a peak beats hedging at another time, but the intervals are wide (roughly ±5 to ±10 points), and a smaller difference could be hiding in them.

## Main question

FOLLOW with the 5-minute exit on the last 30% of games: **-2.0 [-4.0, -0.1]¢ per contract after costs**, 253 trades: **lost money**. Before costs it was +1.3 [-0.7, +3.2]¢. With this many trades the test could reliably (80% power) detect an average of about 2.8¢ either way.

Brackets are 95% intervals from resampling games. "Before costs" is midpoint to midpoint; "after costs" buys at the ask, sells at the bid and pays 0.07 x P x (1-P) per market order (nothing at settlement).

## First 70% (development)

1292 games, 2025-04-15 to 2026-04-15; 616 had a signal.

| Side, exit | Trades | Before costs, ¢ | After costs, ¢ | Before, % of stake | After, % of stake | After costs |
|---|--:|--:|--:|--:|--:|---|
| FOLLOW 3 min | 597 | +0.1 [-0.8, +1.0] | -3.6 [-4.5, -2.7] | +0.1 [-1.1, +1.4] | -5.2 [-6.5, -3.9] | lost money |
| FOLLOW 5 min | 597 | +0.4 [-0.7, +1.5] | -3.2 [-4.3, -2.1] | +0.6 [-1.0, +2.2] | -4.6 [-6.3, -3.0] | lost money |
| FOLLOW settlement | 597 | +1.6 [-1.5, +4.8] | -0.3 [-3.4, +2.9] | +2.3 [-2.2, +6.9] | -0.4 [-4.8, +4.2] | no edge shown |
| FADE 3 min | 603 | -0.1 [-1.0, +0.7] | -3.8 [-4.7, -2.9] | -0.4 [-3.1, +2.4] | -12.0 [-14.7, -9.2] | lost money |
| FADE 5 min | 603 | -0.3 [-1.4, +0.8] | -3.9 [-5.0, -2.8] | -0.8 [-4.5, +2.7] | -12.2 [-15.9, -8.7] | lost money |
| FADE settlement | 603 | -1.8 [-5.0, +1.4] | -3.7 [-6.9, -0.5] | -5.8 [-16.1, +4.6] | -11.6 [-21.7, -1.5] | lost money |

Skipped entries: FADE: missing quote: 9; FADE: spread over 4c: 4; FOLLOW: missing quote: 10; FOLLOW: spread over 4c: 9.

How exits filled: FADE 3 min: later quote: 3; FADE 3 min: on time: 589; FADE 3 min: settled first: 11; FADE 5 min: later quote: 10; FADE 5 min: on time: 566; FADE 5 min: settled first: 27; FADE settlement: settlement: 603; FOLLOW 3 min: on time: 594; FOLLOW 3 min: settled first: 3; FOLLOW 5 min: on time: 593; FOLLOW 5 min: settled first: 4; FOLLOW settlement: settlement: 597.

## Last 30% (scored once)

534 games, 2026-04-17 to 2026-12-23; 261 had a signal.

| Side, exit | Trades | Before costs, ¢ | After costs, ¢ | Before, % of stake | After, % of stake | After costs |
|---|--:|--:|--:|--:|--:|---|
| FOLLOW 3 min | 253 | +1.3 [+0.0, +2.6] | -2.1 [-3.4, -0.8] | +1.9 [+0.0, +3.8] | -2.9 [-4.8, -1.1] | lost money |
| FOLLOW 5 min | 253 | +1.3 [-0.7, +3.2] | -2.0 [-4.0, -0.1] | +1.8 [-0.9, +4.6] | -2.9 [-5.6, -0.1] | lost money |
| FOLLOW settlement | 253 | +4.6 [-0.1, +9.3] | +2.9 [-1.9, +7.6] | +6.6 [-0.2, +13.3] | +4.1 [-2.6, +10.7] | no edge shown |
| FADE 3 min | 252 | -1.3 [-2.6, -0.1] | -4.7 [-6.0, -3.4] | -4.4 [-8.7, -0.2] | -15.4 [-19.7, -11.2] | lost money |
| FADE 5 min | 252 | -1.2 [-3.1, +0.7] | -4.5 [-6.4, -2.6] | -4.0 [-10.5, +2.4] | -14.7 [-21.0, -8.5] | lost money |
| FADE settlement | 252 | -4.4 [-9.2, +0.3] | -6.2 [-11.0, -1.4] | -14.9 [-30.9, +1.1] | -20.4 [-36.1, -4.7] | lost money |

Skipped entries: FADE: missing quote: 8; FADE: spread over 4c: 1; FOLLOW: missing quote: 8.

How exits filled: FADE 3 min: later quote: 2; FADE 3 min: on time: 248; FADE 3 min: settled first: 2; FADE 5 min: later quote: 2; FADE 5 min: on time: 241; FADE 5 min: settled first: 9; FADE settlement: settlement: 252; FOLLOW 3 min: on time: 253; FOLLOW 5 min: on time: 253; FOLLOW settlement: settlement: 253.

## Average drift after the signal

![Average price drift](drift.png)

## Sensitivity (exploratory, first 70% only)

160 combinations tried: run size 4/5/6/8 x entry delay 0/30/60/120 s x exit 1/3/5/10 min/settlement x both sides. 14 had a 95% interval entirely above zero; 119 were entirely below. With no edge at all and no costs, about 4 would land above zero by chance. Entries here are the first real trade at the ask after the delay.

After-cost ¢ per contract, 5-minute exit:

| Run | Side | 0 s | 30 s | 60 s | 120 s |
|--:|---|--:|--:|--:|--:|
| 4+ | FOLLOW | -0.1 [-1.2, +1.1] | -3.6 [-4.7, -2.5] | -3.9 [-5.0, -2.8] | -3.1 [-4.3, -1.9] |
| 4+ | FADE | -6.7 [-7.9, -5.5] | -3.4 [-4.5, -2.3] | -3.1 [-4.3, -2.0] | -3.9 [-5.0, -2.7] |
| 5+ | FOLLOW | +0.8 [-0.3, +2.0] | -3.3 [-4.5, -2.1] | -3.2 [-4.5, -2.0] | -2.8 [-4.0, -1.6] |
| 5+ | FADE | -7.5 [-8.7, -6.3] | -3.7 [-4.8, -2.5] | -3.8 [-5.0, -2.6] | -4.1 [-5.3, -3.0] |
| 6+ | FOLLOW | +2.0 [+0.7, +3.2] | -2.9 [-4.2, -1.6] | -2.7 [-4.1, -1.4] | -2.6 [-4.0, -1.3] |
| 6+ | FADE | -8.5 [-9.8, -7.2] | -3.8 [-5.1, -2.5] | -3.9 [-5.2, -2.6] | -4.0 [-5.4, -2.7] |
| 8+ | FOLLOW | +2.6 [+0.8, +4.4] | -2.2 [-4.0, -0.4] | -2.7 [-4.6, -1.0] | -2.1 [-3.9, -0.4] |
| 8+ | FADE | -8.3 [-10.0, -6.5] | -3.7 [-5.5, -2.0] | -3.3 [-5.0, -1.5] | -3.7 [-5.3, -1.9] |

**14 of the 14 positive combinations use a 0-second delay.** ESPN stamps a play within about 5 seconds of the price jump, so those entries are often at a price that has not yet reacted to the basket. That is a race against people at the arena and faster feeds, not a price you could expect to get. With a delay of 30 seconds or more, none were positive.

After-cost ¢ per contract, 5+ run, 60 s delay:

| Side | 1 min | 3 min | 5 min | 10 min | settlement |
|---|--:|--:|--:|--:|--:|
| FOLLOW | -3.9 [-4.5, -3.2] | -3.5 [-4.5, -2.5] | -3.2 [-4.5, -2.0] | -2.8 [-4.5, -1.1] | -0.4 [-3.6, +2.9] |
| FADE | -3.3 [-3.9, -2.7] | -3.6 [-4.5, -2.6] | -3.8 [-5.0, -2.6] | -4.0 [-5.7, -2.3] | -3.2 [-6.5, +0.1] |

Best five of all combinations (picked after the fact, so biased upward): FOLLOW 8+ run, 0 s, settlement: +6.5 [+2.1, +10.8]¢ (n=222); FOLLOW 5+ run, 0 s, settlement: +4.1 [+0.8, +7.4]¢ (n=610); FOLLOW 6+ run, 0 s, settlement: +4.0 [+0.6, +7.6]¢ (n=494); FOLLOW 8+ run, 0 s, 10 min: +3.7 [+1.1, +6.0]¢ (n=222); FOLLOW 4+ run, 0 s, settlement: +3.5 [+0.3, +6.8]¢ (n=662).

## Second test: is a new high a good moment to hedge?

Teams priced 20-35% before tip-off, at 4th-quarter minutes when their price is 40%+. Edge = later win rate minus price, in points. Below zero means the price was too high, so selling (hedging) then was better than fair.

| Games | Minutes | Count | Win rate minus price |
|---|---|--:|--:|
| First 70% | first new high per game | 168 | -0.1 [-6.9, +6.7] |
| First 70% | all new-high minutes | 868 in 168 games | -0.3 [-6.3, +5.4] |
| First 70% | other minutes, same price mix | 3053 in 213 games | -2.1 [-8.7, +4.1] |
| First 70% | **difference** |  | +1.8 [-3.0, +6.7] |
| Last 30% | first new high per game | 83 | +3.1 [-6.7, +12.4] |
| Last 30% | all new-high minutes | 405 in 83 games | +6.1 [-1.3, +12.1] |
| Last 30% | other minutes, same price mix | 1614 in 98 games | +0.8 [-8.1, +9.3] |
| Last 30% | **difference** |  | +5.2 [-1.2, +11.9] |

First 70%: 469 such underdogs, 129 won; at the first new high the average price was 66.8% and 66.7% won.

Last 30%: 204 such underdogs, 65 won; at the first new high the average price was 68.0% and 71.1% won.

## Data

1826 games used (play-in: 12; playoffs: 161; regular: 1653). Dropped Kalshi events: ESPN clock a day off for some or all plays: 23; ESPN clock an hour off (daylight-saving change): 6; not played to a final (postponed or in progress): 4; not two NBA teams: 2; preseason: 108. Every one is listed in `dev.json`.

### Are the ESPN timestamps real?

Correlation of each scoring play with Kalshi trade-price moves, shifting the stamps in time. A positive shift means the price moved after the stamp.

```
2025 postseason: 8 close games; best shift +5s, correlation 0.71 (no shift 0.65, 60s+ away -0.03)
   per game: 25APR15MEMGSW +5s (0.75), 25APR19LACDEN +5s (0.69), 25APR21LACDEN +5s (0.76), 25APR28HOUGSW +5s (0.68), 25APR29DETNYK +5s (0.67), 25APR30MINLAL +5s (0.70), 25MAY09OKCDEN +0s (0.71), 25JUN13OKCIND +0s (0.83)
2025-26 regular: 8 close games; best shift +0s, correlation 0.78 (no shift 0.78, 60s+ away -0.02)
   per game: 25OCT21HOUOKC +0s (0.69), 25NOV16CHIUTA +0s (0.86), 25DEC02MEMSAS +0s (0.84), 25DEC26PHXNOP +0s (0.76), 26JAN14BKNNOP +0s (0.72), 26FEB07CLESAC +0s (0.80), 26MAR13NOPHOU +0s (0.61), 26APR09BOSNYK +0s (0.94)
2025-26 postseason: 8 close games; best shift +0s, correlation 0.87 (no shift 0.87, 60s+ away -0.02)
   per game: 26APR14MIACHA +0s (0.82), 26APR20MINDEN +0s (0.80), 26APR24BOSPHI +0s (0.90), 26APR24LALHOU +0s (0.90), 26APR27DETORL +0s (0.88), 26MAY06PHINYK +0s (0.92), 26MAY10SASMIN +0s (0.89), 26JUN08SASNYK +0s (0.86)
2026-27 regular: 8 close games; best shift +0s, correlation 0.83 (no shift 0.83, 60s+ away -0.03)
   per game: 26OCT21ATLORL +0s (0.86), 26OCT31PHICHA +0s (0.81), 26NOV12CHAPHX +0s (0.88), 26NOV20SACLAL +0s (0.83), 26NOV29LACGSW +0s (0.74), 26DEC07GSWNOP -5s (0.80), 26DEC18GSWTOR +0s (0.92), 26DEC23DALSAC +0s (0.84)
```

Every game was then checked the same way against minute candles (`align.json`). ESPN was 24 hours late on Oct 28-30, 2025 (three more games, on Nov 15 and Jan 14, also had stamps over five hours past the start) and an hour off in some games on clock-change days (Mar 8 and Nov 1, 2026). Those games are dropped.

### What changed after the first look

After a first run on the first 70%, and before the last 30% was scored, I fixed four data problems. None changed the signal, entry or exit rules. Exits now sell to any bid (a 99¢ bid with nothing offered had been counted as settled). Frozen quotes in decided games are carried forward, which stopped 51 mostly lopsided games being dropped. Games with wrong ESPN clocks are dropped. The split was pinned to a date so none of this could move a game across it. FOLLOW with the 5-minute exit went from -3.1¢ to -3.2¢.

### Five sample trades (FOLLOW, 5-minute exit; US Eastern)

| Game | Triggering play | Clock | Margin (home) | Play and signal | Entry | Gap | Bid/ask in | Exit | Bid out | Net ¢ |
|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 25APR15MEMGSW, buy GSW | Stephen Curry makes 27-foot three point jumper (Jimmy Butler III assists) | 6:29 | -1 to +4 | 00:24:45 | 00:26:00 | 75 s | 80/83 | 00:31:00 | 85 | +0.12 |
| 25NOV23MIAPHI, buy MIA | Jaime Jaquez Jr. makes 1-foot two point shot | 7:40 | -2 to -7 | 15:00:56 | 15:02:00 | 64 s | 77/78 | 15:07:00 | 89 | +9.11 |
| 26JAN05PHXHOU, buy HOU | Kevin Durant makes 12-foot two point shot | 7:58 | +0 to +5 | 22:12:47 | 22:14:00 | 73 s | 74/76 | 22:19:00 | 87 | +8.93 |
| 26FEB24DALBKN, buy DAL | Caleb Martin makes driving layup (Naji Marshall assists) | 3:33 | -3 to -9 | 21:41:03 | 21:43:00 | 117 s | 91/92 | 21:48:00 | 97 | +4.28 |
| 26APR15GSWLAC, buy LAC | Darius Garland makes 29-foot three point step back jumpshot | 6:37 | +3 to +9 | 00:24:14 | 00:26:00 | 106 s | 89/90 | 00:31:00 | 83 | -8.62 |
