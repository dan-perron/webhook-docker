// Shared domain vocabulary. Money is integer cents in storage and dollars at
// the edges (MCP/web); prices are American odds integers (e.g. +128, -210).

/** Sports bets can be placed on: each has a win-probability model. */
export const BET_SPORTS = [
  'nfl',
  'ncaaf',
  'mlb',
  'nhl',
  'wnba',
  'nba',
  'ncaab',
  'soccer',
  'mma',
] as const;
export type BetSport = (typeof BET_SPORTS)[number];

/**
 * Followed on the Scores view only (no model, no bets): men's and women's
 * college hockey, women's college volleyball.
 */
export const SCORE_ONLY_SPORTS = ['ncaamh', 'ncaawh', 'ncaawvb'] as const;

export const SPORTS = [...BET_SPORTS, ...SCORE_ONLY_SPORTS] as const;
export type Sport = (typeof SPORTS)[number];

export const MARKETS = [
  'moneyline',
  'moneyline3way',
  'spread',
  'total',
  'player_prop',
  'series_winner',
  'series_spread',
  'first_fg_type',
  'future',
] as const;
export type Market = (typeof MARKETS)[number];

/**
 * Futures (e.g. "Utah to win the CFP national championship"): no event, no
 * live model. The leg stores description in eventLabel, the selection text in
 * selectionTeam (kind yes) and the settle date in eventDate; it is never
 * matched, is valued at its entered price de-vigged with the futures hold
 * (`src/models/futures.ts`) and settles by hand with settle_bet.
 */
export const isFutureMarket = (m: Market) => m === 'future';

/**
 * DraftKings "Quick Hits" first field goal type: is a team's first made
 * field goal a 2 or a 3 (selection made2 | made3, no line). Its own model
 * (`src/models/firstFg.ts`): team shooting rates pregame, the play-by-play
 * once the game starts. Free throws don't count.
 */
export const FIRST_FG_SPORTS = ['nba', 'ncaab'] as const;

/**
 * Series markets: on a playoff series (legs link to a `series`, not an
 * event). series_winner backs a team to win it; series_spread backs a team
 * on games won minus games lost (e.g. Brewers -2.5 = win it 4-0 or 4-1).
 */
export const SERIES_MARKETS = ['series_winner', 'series_spread'] as const;
export const isSeriesMarket = (m: Market) =>
  m === 'series_winner' || m === 'series_spread';

/**
 * Markets with their own model, not the game-state models: no game lines,
 * no joint same-game model (player props, first field goal type).
 */
export const OWN_MODEL_MARKETS = ['player_prop', 'first_fg_type'] as const;
export const isOwnModelMarket = (m: Market) =>
  m === 'player_prop' || m === 'first_fg_type';

/** Game markets: priced by the game-state models (not props or series). */
export const isGameMarket = (m: Market) =>
  !isOwnModelMarket(m) && !isSeriesMarket(m) && !isFutureMarket(m);

/**
 * Player prop types (market player_prop). Each has a spec in
 * `src/models/props.ts` (sport, selections, line, stat counted).
 */
export const PROP_TYPES = [
  'anytime_td',
  'passing_yards',
  'rushing_yards',
  'receiving_yards',
  'receptions',
  // NBA
  'points',
  'rebounds',
  'assists',
  'threes',
  'pra',
  // MLB batters
  'home_runs',
  'total_bases',
  'hits',
  // MLB pitchers
  'pitcher_strikeouts',
  'pitcher_outs',
] as const;
export type PropType = (typeof PROP_TYPES)[number];

/** Sports with player props (the box score provider must cover them). */
export const PROP_SPORTS = ['nfl', 'ncaaf', 'nba', 'mlb'] as const;
/** Sports with series markets (ESPN lists their playoff series). */
export const SERIES_SPORTS = ['mlb', 'nba', 'nhl', 'wnba'] as const;

/**
 * Where a bet came from: Claude recommended it as +EV, or Dan's own one-off.
 * Null = not tagged (bets from before origins existed).
 */
export const BET_ORIGINS = ['recommended', 'own'] as const;
export type BetOrigin = (typeof BET_ORIGINS)[number];
/** Filter value for bets with no origin. */
export const UNTAGGED = 'untagged' as const;
export const ORIGIN_FILTERS = [...BET_ORIGINS, UNTAGGED] as const;
export type OriginFilter = (typeof ORIGIN_FILTERS)[number];

/**
 * What a leg is backing. Team/fighter picks carry the name in `selectionTeam`
 * and get resolved to a home/away `side` once the leg is matched to an event.
 * Player props: yes (e.g. anytime TD) or over/under a line; `selectionTeam`
 * is the player's team and `side` its home/away. First field goal type:
 * made2 or made3, with `selectionTeam` the team.
 */
export const SELECTION_KINDS = [
  'team',
  'draw',
  'over',
  'under',
  'yes',
  'made2',
  'made3',
] as const;
export type SelectionKind = (typeof SELECTION_KINDS)[number];

/**
 * Legs whose `selectionTeam` resolves to a home/away `side`: team picks,
 * player props (the player's team) and first field goal type.
 */
export const resolvesSide = (l: {
  market: Market;
  selectionKind: SelectionKind;
}) =>
  l.selectionKind === 'team' ||
  l.market === 'player_prop' ||
  l.market === 'first_fg_type';

export const SIDES = ['home', 'away'] as const;
export type Side = (typeof SIDES)[number];

export const BET_STATUSES = ['open', 'won', 'lost', 'push', 'void'] as const;
export type BetStatus = (typeof BET_STATUSES)[number];
export type LegStatus = BetStatus;

/**
 * pickem = a DraftKings Pick6 entry: 2-8 More/Less player picks (legs, market
 * player_prop), a stake and a minimum payout, no American odds.
 */
export const BET_TYPES = ['single', 'parlay', 'pickem'] as const;
export type BetType = (typeof BET_TYPES)[number];

export const BOOST_KINDS = [
  'profit_boost',
  'boost_builder',
  'live_boost',
  // Pick6: multiplies the whole payout (6x + 50% = 9x), not just the profit.
  'winnings_boost',
] as const;
export type BoostKind = (typeof BOOST_KINDS)[number];

/** Where a leg's pregame prior came from, in order of preference. */
export const PRIOR_SOURCES = [
  'espn_lines',
  'pregame_snapshot',
  'entered_odds',
  'neutral',
  // Player props: the leg's own price, de-vigged with an assumed prop hold.
  'entered_price',
  // Pick6 picks: the pregame P(win) Dan entered.
  'entered_p',
  // First field goal type: the team's season shooting rates (ESPN).
  'team_stats',
] as const;

/** Where a series' per-game strength came from, in order of preference. */
export const SERIES_PRIOR_SOURCES = [
  'espn_lines',
  'entered_odds',
  'neutral',
] as const;
export type SeriesPriorSource = (typeof SERIES_PRIOR_SOURCES)[number];
export type PriorSource = (typeof PRIOR_SOURCES)[number];

export const MATCH_STATUSES = [
  'unmatched',
  'needs_confirmation',
  'matched',
] as const;
export type MatchStatus = (typeof MATCH_STATUSES)[number];

export const GAME_STATUSES = ['pre', 'in', 'final'] as const;
export type GameStatus = (typeof GAME_STATUSES)[number];

// --- Promos: sportsbook offers in Dan's promo drawers -----------------------

export const PROMO_KINDS = [
  'profit_boost',
  'bonus_bet',
  'early_win',
  'odds_boost',
  'boost_builder',
  'bet_and_get',
  'choice',
  'other',
] as const;
export type PromoKind = (typeof PROMO_KINDS)[number];

/** Which bets a promo applies to (sgp = same-game parlay). */
export const PROMO_BET_TYPES = ['any', 'straight', 'parlay', 'sgp'] as const;
export type PromoBetType = (typeof PROMO_BET_TYPES)[number];

export const PROMO_STATUSES = ['open', 'used', 'skipped', 'expired'] as const;
export type PromoStatus = (typeof PROMO_STATUSES)[number];
