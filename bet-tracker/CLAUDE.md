# CLAUDE.md

Live Bet Tracker: tracks Dan's open sportsbook bets, estimates live win
probability from game state (not live odds), serves a mobile web page (SSE) and
an MCP server. A second view, Scores (`/bets/scores`), tracks games Dan follows
without betting, with ntfy push alerts. Hono + better-sqlite3/Drizzle, Node 24,
served at `/bets` on port 3003 in the webhook-docker stack.

## Development

The `signs` host's glibc/g++ are too old for better-sqlite3's native module, so
install, build and test inside a container with `bin/dev`:

```bash
bin/dev yarn install
bin/dev yarn test          # vitest
bin/dev yarn typecheck
bin/dev yarn lint:check && bin/dev yarn format:check
bin/dev yarn db:generate --name <change>   # after editing src/db/schema.ts
```

Migrations in `drizzle/` are checked in and applied on startup by `openDb`.

## Conventions

- Money is integer cents in the DB, dollars at the MCP/web edges. Prices are
  integer American odds.
- A bet's stated payout always wins over price math (`src/domain/payout.ts`).
- `src/domain/betInput.ts` is the single validated input shape for both the seed
  loader and MCP `add_bet`.
- Seed: `node built/seed/cli.js [--force]` (idempotent without `--force`).
- Game state goes through `GameStateProvider` (`src/gamestate/`): MLB from the
  Stats API (batched `schedule?hydrate=linescore,team,gameInfo`), everything else from ESPN
  scoreboards (one call per sport/league/date). ESPN `yardLine` is measured
  from the home goal line; don't trust `possessionText` abbreviations.
- Tests use trimmed real responses in `test/fixtures/`; never hit the network.
  When the real response no longer exists (a state that was only live for a
  moment, a listing ESPN has since changed), a fixture may be derived from a
  real one by hand: say so, and list each edit, in the test's header comment
  (e.g. `test/orientation.test.ts`: the -live and -pre-duke-home files).
  `bin/dev node scripts/live-smoke.mjs` (after a build) checks the real APIs.
- A college game moved back a day can stay on its old ESPN scoreboard (2027
  Rose Bowl: played Jan 2, listed Jan 1), so ncaaf listing and polling also
  read the previous day's board.
- Event matching never guesses: anything but exactly one confident event is
  stored as candidates on the leg and needs `confirmLegMatch`.
- Home/away orientation (`src/tracker/orientation.ts`): a leg's `side` is
  the selected team's name/abbr against the event's own home/away
  (`sideOfTeam`; match, confirm, update_leg, recompute), never the order of
  the participants or the label. ESPN can swap home/away on a listed event
  (neutral sites; bet 195, UConn v Duke in Las Vegas, swapped before tip):
  the scoreboard (listing in `upsertEvent`, state in `pollStates`) is the
  authority, and `reorientEvent(db, id, providerHomeAway)` swaps the row's
  names, its current lines, pregame snapshot and line history, a stored state
  still in the old orientation (row and state always agree), every leg's side
  and a watch's leader in one transaction. It re-checks the swap on the row
  as it is then, so a caller holding an old row is a no-op (null). Stored lines carry `homeName`/`awayName` (ESPN summary
  header, listing, Odds API snapshot); `alignLines` flips a line fetched in
  the other orientation, and a reorient skips lines already tagged with the
  new home. `recompute_bet` re-orients from the stored state, re-derives
  sides (a corrected leg loses its close and snapshots; a re-orient drops the
  event's in-game snapshots), recomputes the other bets on a re-oriented
  event too, and keeps a `settle_bet` result that disagrees with the legs
  (with a warning). Legs with a side in progress carry `warnings` (views
  `legWarnings`): ESPN's win probability for the backed team (found by name)
  > 0.5 from pWin, get_bet's live market for the backed team (by name) > 0.5
  > from modelWin, or the row's home/away differing from the state.
  > `node built/tracker/sideScanCli.js [--json] [--all]` lists (read-only)
  > legs whose side or settled result disagrees with ESPN.
- Models (`src/models/`) are pure `(state, prior, selection) -> {win, push}`.
  Every expected number in their tests is hand-derived (comments show the
  math); keep it that way. MLB tests use a seeded RNG.
- Prior order: ESPN/DraftKings lines (summary `pickcenter` keeps the closing
  line after kickoff) -> Odds API pregame snapshot -> entered odds (pregame
  bets only) -> neutral. Priors refresh until the event starts, then freeze.
- Every model is fitted (`models/fit.ts`) so the pregame model reproduces the
  de-vigged main moneyline, spread/run/puck line and total;
  `test/marketFit.test.ts` holds every sport to 1 point. Legs on other lines
  get a per-leg log-odds anchor to that exact line's market price (stored on
  the leg, fading with fraction remaining). MLB/NHL lines only count when
  priced (they are not 50/50 lines).
- `Tracker.tick()` (every 5 s from `server.ts`) polls due events with an open
  leg (even on a settled bet, so calibration gets outcomes), stores each leg's latest P(win)/P(push), settles
  finals, and logs calibration snapshots (max one per leg per 5 min).
- `settledAt` is when the bet's games ended, never when settlement ran
  (`src/domain/settleTime.ts`): a loss at its first losing leg's final,
  otherwise its last leg's final. Event end = provider end time (MLB
  `gameInfo`) or start + per-sport estimate, capped by when we saw it final.
  Manual `settle_bet` uses now; `update_bet` can correct it. Re-derive for
  existing bets: `node built/tracker/backfillCli.js [--dry-run]`.
- Scores (`src/scores/`, `src/web/scores.tsx`): `follows` (teams, resolved
  to the provider's full name from the next week's games; ambiguous names
  return candidates) and `watches` (one per event: `manual` star or `follow`;
  unstarring a followed game sets `hidden` so discovery doesn't re-add it).
  `ScoreService.discover()` runs hourly from `server.ts`. The Tracker polls
  watched events with the bets' events but fetches lines/snapshots only for
  events with an open leg, and emits `state` (prev/next GameState) per poll;
  `detectAlerts` (pure) turns that into start / lead change (through ties,
  via `watches.last_leader`) / close late / final. `score_alerts` is unique
  per (event, key), so restarts and the stdio process never double-send; a
  first fetch never alerts. Push is ntfy (`NTFY_URL`, JSON publish), with
  `SCORES_QUIET_HOURS` logging instead. Scores name lookups add nickname
  and place aliases (MLB Stats API has full names only; "Chicago" must hit
  both clubs); bet matching does not. `followTeam` ranks the schedule (7, then
  21 days) together with the provider's team list (`listTeams`: ESPN
  `/teams`, MLB `/teams`), so offseason teams resolve and a shared city is
  always ambiguous.
- `SPORTS` = `BET_SPORTS` (modeled, incl. NBA and NCAAB; `add_bet` accepts
  only these) + `SCORE_ONLY_SPORTS` (ncaamh, ncaawh, ncaawvb: ESPN
  scoreboards, Scores view only; `evaluate` throws for them). Volleyball's score is sets
  won, its situation the points per set; a fifth set is its "close late".
- Parlay push/void recompute scales the remaining legs by the book's pricing
  factor (stated price / product of legs).
- NBA is a margin sport like WNBA (`basketball_normal`: the football_normal
  machinery without key numbers or possession; 12-minute quarters, OT on the
  48-minute scale; `models.nba` σ in config). NBA and NCAAB live use a fitted
  `LiveMarginShape` (`models.<sport>.live`; `src/models/prior.ts`), not the
  √f random walk: leads partly come back (−a f^b · c tanh(L/c)), sd = σ f^k
  with k ≈ 0.41, and the per-game moneyline σ fades to the league σ as the
  game runs (it is unidentified near pick'em). Refit with
  `scripts/fit_live_margin.py` (ESPN play-by-play + closing lines; NBA
  2022-25 held out on 2025-26, NCAAB 2023-24 held out on 2024-25). WNBA
  still uses the random walk. `get_bet` adds a debug `liveMarket` per live
  leg (de-vigged live h2h vs our P(side wins), `src/tracker/liveMarket.ts`;
  one cached h2h call per sport, `oddsApi.liveMarket`); never feeds pWin. NCAAB (men's college basketball) is the same
  model: two 20-minute halves, 5-minute OT measured on the 40-minute scale
  (fraction = OT clock / 2400), `models.ncaab` σ 11 (~68 possessions vs
  NBA ~100); scoreboard `groups=50&limit=500` (all of D-I; the default is
  ranked/featured only); Odds API `basketball_ncaab`; no props or series.
  A postponed/canceled NCAAB game is not auto-voided (`HOLD_CANCELLED`):
  its legs stay open (model `postponed`, pregame value) for `settle_bet`.
- Name matching (`src/matching/match.ts`): "St" is Saint leading a name,
  else State; `CANONICAL` maps written-out college names to ESPN's short
  form (UT San Antonio = UTSA, Miami (FL) = Miami, Miami Ohio = Miami (OH)).
  A leading-words match is confident (0.9) unless the next word makes it
  another school (`QUALIFIERS`: State, Tech, (OH)...), then 0.8 = candidate
  only ("Georgia" vs Georgia State).
- Live totals of margin sports (`liveTotalPmf` in `football.ts`) only cover
  finals still reachable: never below the points on the board, no lone +1 in
  football unless a try is pending (`conversionPending`, ESPN lastPlay
  `scoreValue` 6), no tied final (NFL regular season keeps 5%). Same-game
  joints also check each margin/total pair. A decided leg is exactly 0 or 1
  (anchors skip it) but settles only at the final.
- Player props (`market: 'player_prop'`; `src/models/props.ts`):
  `PROP_SPECS` per prop type (sport, selections, line, stat keys,
  dispersion, MLB role): NFL and NCAAF `anytime_td`, passing_yards,
  rushing_yards, receiving_yards, receptions; NBA points, rebounds, assists,
  threes, pra; MLB home_runs (yes = over 0.5, "to hit a HR"), total_bases,
  hits, pitcher_strikeouts, pitcher_outs. Leg columns `prop_type`/
  `player_name`, with `selectionTeam` = the player's team (matching
  resolves its `side`). No player model: P(win) is the entered price
  de-vigged with an assumed hold (`props.anytimeTdHold` 8%/15%,
  `props.overUnderHold` 7%/12%, split at +200; source `entered_price`).
  Once the game starts the Tracker fetches the ESPN summary box score
  (`events.player_stats_json`) with each live poll, then until ESPN marks it
  complete; MLB events (Stats API) are found on ESPN by teams and date
  (registry, cached per event). ESPN puts season totals in a pregame MLB box
  score, so `parsePlayerStats` returns null until the header says the game
  started. Anytime TD live: a TD = 1, else 1 - (1 - p)^f. Over/unders: final
  = stat so far + a count to come (Poisson, or negative binomial with
  variance = dispersion x mean), full-game mean calibrated so P(over) is the
  de-vigged price; still to come = NBA (stat + μw)/(elapsed + 48w) x minutes
  left (his share and pace blended with the pregame rate, w = 0.5 games);
  MLB batters rate per PA x expected PAs left (team outs left, lineup spot
  from team PAs mod 9, PAs = outs + NegBin(outs, outRate)); pitchers K rate
  per out (pace-blended) x outs left in the pitch budget (outs props: the
  calibrated outs mean x pitches/out), capped by outs left in regulation.
  Pulled (ESPN pitching `active` false), subbed out or ejected = done. MLB
  total bases = H + 2B + 2x3B + 3xHR with doubles/triples counted from the
  plays. Final: settle on the box score; no line (or an NBA DNP) stays open
  (`prop_unverified`) for `settle_bet` (legId settles one leg; manual legs
  survive recompute). No joint model covers a prop, so a same-game parlay
  with an open prop is `book_implied`.
- NFL yardage and receptions (`PropSpec.normal`): final stat is normal. Mean
  = line + SD Φ⁻¹(P(over)); live mean = stat + mean x f, SD x √f. SDs only in
  config `props.nfl.sd` (71 / 35 / 39 yards, 2.4 catches: pooled within-player
  SD of regulars, 2026 weeks 1-15), no default in code. Yards still to come
  are clamped at 0 in the probability (`normalOverUnder` `current`), so past
  the line over = 1 and under = 0. Yardage can fall, so nothing settles before
  the final and a stat back under the line is priced normally again; negative
  yardage isn't floored at 0. Any live over/under past its line carries the
  note "over the line, settles at final" (`overLineNote`).
- College football props (sport `ncaaf`, same types and models as the NFL):
  SDs in `props.ncaaf.sd`. Overtime has no clock, so `gameLeft` counts
  possessions in OT1 and OT2 (5% of a game's yards, 19% of its TDs each) and
  nothing from OT3 (two-point tries). NFL overtime still reads as no time left.
- Player names (`findPlayer`, every sport): within the leg's team, the same
  name ignoring punctuation and suffix, else initial + last name. For an
  initial the Tracker also fetches the team's roster once
  (`PlayerStats.rosters`). Two possible players are never guessed between: the
  leg holds its pregame P, then at the final is `prop_unverified` with the
  names in its note; `update_leg` `player` fixes it. Box scores of games over
  a day old are still fetched (hourly until final) for late entries.
- Pick6 entries (`betType: 'pickem'`; `src/domain/pickem.ts`): 2-8 More/Less
  picks stored as `player_prop` legs (over = More, under = Less) with
  `pregame_p` (as entered, never de-vigged), `multiplier` (shown only) and
  `gimme`; `pregame_p` non-null = a pick. `price_american` is 0 on both rows
  (NOT NULL columns), null in views. `stated_payout_cents` = the minimum
  BEFORE the boost; boostKind `winnings_boost` multiplies the whole payout;
  `actual_payout_cents` (settle_bet / update_bet, won only) replaces it.
  P(win) = product of the picks, same game included (`pick_product`, flag
  `pickem.picksShareGame`), never `book_implied`. Status via
  `statusFromLegs` (not `betStatus`): a miss loses at once; a dropped pick
  (`isDroppedPick`: no box score line, DNP, void, tie) keeps the entry open
  with `needsSettling`. TD picks are More/Less 0.5, rushing + receiving only.
  Input: `pickemInputSchema`; MCP `add_bet` type-checks the flat
  `addBetInputSchema`, then `addBet` picks the real one. No CLV.
- First field goal type (`market: 'first_fg_type'`, DK "Quick Hits"; NBA
  and NCAAB; `src/models/firstFg.ts`): selection `made2` | `made3` with
  `selectionTeam` the team, no line. Pregame P(first make is a 3) =
  r p3 / (r p3 + (1 - r) p2) from the team's season totals (ESPN
  `/teams/{id}/statistics`; the id from the game summary header), each rate
  blended with the D-I average (0.41, 0.34, 0.52) at weight games / 5 under
  5 games. Fetched by `Tracker.refreshTeamShooting` for legs still without a
  placement, once per team per Chicago day (meta
  `team_shooting:<sport>:<team>`); no stats = the entered price de-vigged at
  7% (prior source `entered_price`, else `team_stats`; placement.detail says
  which). Live: `firstFieldGoals` (from `parsePlayerStats`, fetched with the
  prop box scores) = each team's first play with `scoringPlay` and
  `scoreValue` 2 or 3; misses carry a scoreValue too and a missed free throw
  is still typed "MadeFreeThrow", so never go by the type. That play settles
  the leg mid-game; before it, P stays at placement. A final with none stays
  open for `settle_bet`. `isOwnModelMarket` (props and this): no game lines,
  prior, anchors or joint (a same-game parlay is `book_implied`); no closing
  line (`closeMarket` null: `unsupported`).
- Fees (`bets.fee_cents`, `feeCents` on add_bet/update_bet, e.g. 50 for the
  Illinois wager tax): `cashCostCents` = cash stake + fee, so ev and every
  P&L include it; `cashStake` and all `staked` totals don't; a push/void
  refunds the stake only.
- Series markets (`series_winner`, `series_spread` in games; MLB/NBA/NHL/
  WNBA; `src/models/series.ts`, `src/gamestate/espnSeries.ts`): legs link to
  a `series` row via `legs.series_id` (eventId stays null). ESPN has no
  series id: `espn:<sport>:series:<season>:<lo team id>-<hi>`, read from a
  team's `/teams/{id}/schedule?seasontype=3` (lists If Necessary games and
  hosts; "Game N" notes give numbers, MLB titles the round length). home =
  game 1's host (home field). Matching resolves both names against ESPN's
  team list and needs postseason games between them within 30 days of the
  leg's date; anything unsure is candidates. Strength (`series.strength_json`)
  = neutral-site log-odds from the next/current game's ESPN moneyline minus
  `HOME_EDGE` for its host, plus each game's own line; else the bet's entered
  series price fitted at the series state when placed; else neutral. A live
  game uses ESPN's summary `winprobability`. The DP enumerates the remaining
  games exactly; legs on one series price jointly (jointJson keyed by series
  id); placement = the model at the series as of placedAt (games over by
  then); settled when a team reaches the wins needed, settledAt = deciding
  game start + GAME_MINUTES. Correlation with game legs in the same series is
  ignored.
- Bet origin (`bets.origin`): `recommended` (Claude's +EV pick) | `own`
  (Dan's one-off) | null (untagged, older bets). add_bet/update_bet set it;
  list_bets, portfolio and the web page filter by it (`untagged` = null);
  `portfolio().byOrigin` has stake, P/L, ROI and EV at placement vs realized
  per origin.
- Bonus bets (`bets.bonus_bet`): the stake is the book's, not cash, and
  isn't returned. `winPayout` = stake x (decimal - 1) (a stated payout is
  taken as profit only, like DK's "To Pay"); `cashCostCents`/`refundCents`
  are 0, so ev = value, a loss or push is $0. Views add `cashStake` (0) and
  `now.conversion` (value / face stake); every `staked` total is cash only,
  with face in `bonusBetsUsed` (portfolio and per origin).
- Closing line value (`src/tracker/clv.ts`, `Tracker.closingSnapshots`):
  `legs.close_json` is the market at close; `clv`, `priceClv`, `atClose` and
  the portfolio numbers are derived on read. Source: `CLV_SOURCE` (default
  `oddspapi`, needs `ODDSPAPI_KEY`; without it, `oddsapi` is used).
  `oddspapi` (`Tracker.papiCloses`, run beside the tick, not in it): no Odds
  API calls; once a game is final its close is read from OddsPapi's free
  historical odds as of 5 min before the start, one game per pass. The
  fixture comes from the stored link (0 metered requests), else one fixtures
  lookup (start ± 12 h) that links every game of that sport in it. Lookups
  are kept in meta (`oddspapi_clv_lookups:<sport>`), so restarts don't
  repeat them: a final game a successful post-start lookup didn't list is
  `missed` at once (OddsPapi doesn't carry it); a failed lookup waits 6 h;
  none run with fewer than `clv.papiReserve` (25) requests left in the
  month. No priced close yet retries after `retrySeconds` x 30; 48 h after the start it is `missed`; legs on games older than 96 h
  are left to the backfill CLI. `via: 'oddspapi'`. `oddsapi` (below): one
  snapshot per sport per window
  (legs starting within 15 min of the earliest) 5 min before its earliest
  start, requesting only the markets its open legs need; a failure retries
  once after 60 s, then `missed`. Same consensus as check_odds. A close
  stores `fair` (consensus P(win | no push) at the line), `book` (the bet's
  own book's price on its line, vig in; `bookKeyFor` maps book names to Odds
  API keys, null for Circa/Kalshi) and `via` (`snapshot` | `historical` |
  `oddspapi`).
  Sources: `exact`; `interpolated` (off the closing line, margin sports only,
  from the model fitted to the closing lines); `unsupported` (props, series,
  same-game legs, anything the API lacks; no call made when known up front);
  `missed`; `live`. Never closed at live odds: a game the API lists as begun
  (early start), or one we saw start before its snapshot, reads historical
  odds as of 5 min before its start when `CLV_HISTORICAL=true` (paid plans,
  10x a live call), else `missed`. A stored close is never overwritten
  (`writeCloses` only fills nulls; historical may replace `missed`). Below 40
  requests left no snapshots run until the month changes (a reading from last
  month doesn't count). `close.p` is unconditional P(win), the fair price x
  (1 - P(push) at placement), to compare with `pWinPlacement`; `atClose.ev`
  refunds pushes like `atPlacement`. Off switch: `CLV_SNAPSHOTS=false`.
  Backfill settled legs (null or `missed`) from historical odds:
  `node built/tracker/clvBackfillCli.js [--dry-run] [--max-cost N]`; on a plan
  without them (401/403) nothing is written and the count is reported.
- OddsPapi (`src/odds/oddsPapi.ts`, `ODDSPAPI_KEY`): the default source of
  closes (above) and a second historical source for the backfill, free on
  settled fixtures (free plan 250
  requests/month; only the fixtures lookup counts, 1 per window). The
  client refuses (unsent) any metered call once `/v4/account` (unmetered,
  read when unknown or 10+ min old, and after a REQUEST_LIMIT_EXCEEDED)
  shows the month used up: OddsPapi still counts the calls it refuses.
  Every metered request is logged (`oddspapi: 1 request [purpose] ...`) and
  tallied per UTC month in meta (`oddspapi_spend:<YYYY-MM>`;
  `src/odds/papiSpend.ts`); the purpose comes from `withPapiPurpose`
  around the work (check_odds, get_historical_odds, clv close, clv
  backfill; else `unlabeled`). Report: `node built/odds/papiSpendCli.js
  [YYYY-MM] [--recent]`. Fixture by
  tournament (NBA 132, WNBA 486, NFL 31, MLB 109, NHL 234) or, for college,
  sport + an NCAA (men's) tournament slug; names matched either way round.
  Historical odds: 3 books per call, 5 s apart (US books, `oddsPapi.books`).
  Each book's last price at or before start - 5 min (dropped if `active`
  false), its main spread/total = the line priced closest to even, turned
  into an Odds API event so closes use the same consensus (`via:
  'oddspapi'`). Market ids: `src/odds/data/oddspapi-markets.json`, period
  "result" (incl. OT / extra innings / shootout), regenerate with
  `scripts/oddspapi_markets.py`. `--source auto` (default) = Odds API with
  `CLV_HISTORICAL=true` (falls back to OddsPapi on a plan refusal), else
  OddsPapi; `--legs 322,...` re-closes named settled legs over any close.
- Odds providers (`src/odds/provider.ts`): The Odds API and OddsPapi behind
  `OddsProvider.prepare(req) -> {cost, run()}`, normalized to `NormEvent` /
  `NormPrice` (provider, book in Odds API keys, market, outcome home/away/
  over/..., line from that outcome's side, american, decimal, `derived` when
  we converted one, lastUpdated). OddsPapi prices are its own `price` and
  `priceAmerican`; its fixtures have no home/away, so orientation is by name
  against our ESPN event (`linkFixture`, stored in meta as
  `oddspapi_fixture:<eventId>`), else participant1 is taken as home and
  marked `homeAwayFrom: 'participant1'`. `merge.ts` merges providers by
  names + start (3 h), flipping the less trusted orientation (ESPN > Odds
  API > participant1); `fair` per outcome = Pinnacle no-vig. check_odds
  `source: "oddsapi"` (default) keeps its old output exactly. OddsPapi
  check_odds prices a slate with `/v4/odds-by-tournaments`: one call per
  book (`SPORTS[k].batch` tournament ids, max 5; 1 request; 1.1 s apart;
  cached 60 s per sport and book), merged by fixture; team names from
  `PapiLookups.participants` (the batch has ids only; weekly, like the
  market catalogue). A filtered call takes the cheaper of that and
  fixtures list + one `/v4/odds` per matching game (`prepare` decides,
  lookups due included). Props come in the batch too. No cap on games.
  Lookups (`papiLookups.ts`) are cached in meta (markets, participants a
  week; the rest 24 h); markets fall back to the checked-in table. `papiHistory.ts` serves get_historical_odds (history prices are
  decimal only; American is derived). None of this feeds pWin/value/ev.
  Fixtures for `/v4/odds` and `/v4/markets` are hand-built; the
  odds-by-tournaments ones are recorded (see
  `test/fixtures/oddspapi/README.md`); tests never call the real API.
- Price CLV and timing (`legPriceClv`, `legPriceMove`, `src/domain/timing.ts`):
  `priceClv` = close fair x decimal(leg price) - 1 (pushes aside; parlay legs
  at their own leg price). `bets.recommended_at` and `legs.recommended_price`
  (add_bet, update_bet/update_leg) split movement into recToPlaced (placed /
  recommended - 1) and placedToClose (placed / book close - 1). Hours before
  start = event start - placed_at (no placed_at: created_at if before the
  game); buckets >12h, 2-12h (both ends), <2h. `portfolio()` adds `byTiming`
  and `bySport` (`ClvGroup`: leg price CLV, each leg weighted stake / legs in
  its bet) and filters by origin, sport and timing (bets with a matching leg;
  the breakdowns count only matching legs). byOrigin's `avgClv` is still
  close vs placement P(win), not price CLV.

- Futures (`market: 'future'`; `src/models/futures.ts`): leg input
  `future {description, selection, settlesOn}` (no participants, selection,
  eventDate or line). Stored as eventLabel = description, selectionTeam (and
  participantA) = the pick with kind `yes`, eventDate = settlesOn,
  participantB ''. Never matched (`matchLegs` skips them; add_bet doesn't
  list them as needing attention), no close (`unsupported`). Valued at the
  entered price de-vigged with `futures.hold` (default 15%, env
  `FUTURES_HOLD`, set at startup by `createServices` via `setFutureHold`);
  views list them in `futureLegIds` with source `entered_price`. They never
  settle themselves: `settle_bet` (a single future's leg takes the result,
  like props) or `legId` in a parlay. update_leg: price and the pick only.
- Promos (`src/db/promos.ts`, `src/tracker/promoViews.ts`,
  `src/web/promos.tsx` at `/bets/promos`): `promos` (book, kind, boost/
  bonus, betType + minLegs, sport null = any, min/max odds, max stake in
  cents, fee, expiresAt UTC + free-text expiryNote, status open | used |
  skipped | expired, resolvedAt) and `promo_bets` (many-to-many, cascades
  both ways). add_bet `promoIds` links in the bet's transaction and sets
  each used (an unknown id rejects the bet); update_promo `addBetIds` does
  the same unless the patch sets status. A status change stamps resolvedAt
  (open clears it). `sweepExpiredPromos` (run by `listPromos`, i.e. on every
  read) expires open promos past expiresAt with no linked bet, resolvedAt =
  expiresAt. Views add `hoursLeft` (1 decimal) and `expiringSoon` (open,
  < 6 h); bet views add `promoIds`.

- Hedge (`src/hedge/`, `src/web/hedge*.tsx`, `public/hedge.js`; `/bets/hedge`,
  `/bets/hedge/:id`): for an open cash parlay with every leg won but one, the
  last an open two-way moneyline (`eligible.ts`), is betting the opponent
  worth it? Formulas in `math.ts`, repeated in `public/hedge.js` for the odds
  input (a test compares them). Never places bets; the log form records one
  already placed (noted `Hedge of bet #<id>`).
  - p is only ever the Kalshi midpoint for the hedge side's own market, and
    only when `quoteProblem` is null (age ≤ 20 s, spread ≤ 4¢, two-sided,
    active). `modelP` is a labelled comparison. No Odds API or OddsPapi.
  - Kalshi's series list is cached 15 s, `/markets/{ticker}` 5 s, so the list
    only finds the ticker. Age counts from the request minus `max-age`;
    `updated_time` doesn't follow the price, and `no_sub_title` names the
    same team as `yes_sub_title`.
  - `findMarkets`: Eastern date in the ticker + both teams (codes with a map
    for the pro leagues, names for college and UFC); exactly one event or null.
    The hedge side is by team name against the current event row.
  - `HedgeService.tick()` (every 5 s from `server.ts`) polls every 5 s what an
    open screen's SSE stream shows, every 30 s tickets that could still alert,
    else nothing. 429s back off 5 s doubling to 5 min.
  - Alert (ntfy) once per ticket, when the hedge passes at D = 0.945 / p with
    the default fee; claimed in meta (`hedge_alert:<betId>`) and released if
    the push fails. Quiet hours or no `NTFY_URL` don't use it up.
  - Bankroll (meta `hedge_bankroll`): entered by hand, no default. Current =
    entered + net P/L after fees of bets with `settledAt` after `setAt`,
    derived on read. Unset or ≤ 0: no verdict, no alert. Fees and alerts
    on/off: meta `hedge_settings`, edited on Settings.

## MCP

- Tools live in `src/mcp/server.ts` (`createMcpServer(services)`), shared by
  stdio (`src/mcp/stdio.ts`, `docker exec -i bet-tracker node
built/mcp/stdio.js` on signs) and HTTP (`POST /bets/mcp`, stateless, JSON
  responses).
- `/mcp` accepts `Authorization: Bearer <APP_TOKEN>` or an OAuth access token.
  OAuth (`src/auth/`) is single-user: dynamic client registration, PKCE S256,
  login = APP_TOKEN, redirect allowlist = Claude's connector callbacks +
  loopback (+ `OAUTH_EXTRA_REDIRECT_URIS`). Codes 5 min, access 1 h, refresh
  30 d with rotation; all stored hashed.

## Deploy (Apache on signs)

Add to `/etc/apache2/sites-enabled/000-default-le-ssl.conf` next to /meet. The
two `.well-known` lines let OAuth clients find metadata at the root paths
RFC 8414/9728 derive from `https://djperron.com/bets`; `flushpackets=on` keeps
the page's SSE stream unbuffered.

    ProxyPass        "/.well-known/oauth-protected-resource/bets/mcp" "http://localhost:3003/bets/.well-known/oauth-protected-resource"
    ProxyPass        "/.well-known/oauth-authorization-server/bets" "http://localhost:3003/bets/.well-known/oauth-authorization-server"
    ProxyPass        "/bets" "http://localhost:3003/bets" flushpackets=on timeout=300
    ProxyPassReverse "/bets" "http://localhost:3003/bets"
