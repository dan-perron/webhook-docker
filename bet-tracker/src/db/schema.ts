import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  primaryKey,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import {
  BET_ORIGINS,
  BET_STATUSES,
  BET_TYPES,
  BOOST_KINDS,
  GAME_STATUSES,
  MARKETS,
  MATCH_STATUSES,
  PRIOR_SOURCES,
  PROMO_BET_TYPES,
  PROMO_KINDS,
  PROMO_STATUSES,
  PROP_TYPES,
  SELECTION_KINDS,
  SIDES,
  SPORTS,
} from '../domain/types.js';

const timestamps = {
  createdAt: text('created_at')
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
};

/**
 * A game/fight from a GameStateProvider. `id` is provider-qualified, e.g.
 * "espn:ncaaf:401752896" or "mlb:813024", so providers can be swapped/mixed.
 */
export const events = sqliteTable(
  'events',
  {
    id: text('id').primaryKey(),
    sport: text('sport', { enum: SPORTS }).notNull(),
    provider: text('provider').notNull(),
    providerEventId: text('provider_event_id').notNull(),
    // Provider-specific league key (e.g. ESPN "college-football", "uefa.worldq").
    league: text('league'),
    startTime: text('start_time').notNull(),
    homeName: text('home_name').notNull(),
    awayName: text('away_name').notNull(),
    homeAbbr: text('home_abbr'),
    awayAbbr: text('away_abbr'),
    status: text('status', { enum: GAME_STATUSES }).notNull().default('pre'),
    // Last normalized GameState (JSON) and when it was fetched.
    stateJson: text('state_json'),
    stateUpdatedAt: text('state_updated_at'),
    nextPollAt: text('next_poll_at'),
    // Player box score + touchdown plays (JSON PlayerStats), fetched while
    // the event has an open player prop leg.
    playerStatsJson: text('player_stats_json'),
    playerStatsAt: text('player_stats_at'),
    // Free pregame lines the game-state provider publishes (e.g. ESPN's
    // DraftKings feed), refreshed while the event is still pre-game.
    providerLinesJson: text('provider_lines_json'),
    providerLinesAt: text('provider_lines_at'),
    // Optional one-time pregame odds snapshot (JSON) used as the prior.
    pregameOddsJson: text('pregame_odds_json'),
    pregameOddsAt: text('pregame_odds_at'),
    ...timestamps,
  },
  (t) => [index('events_status_idx').on(t.status)]
);

/**
 * A playoff series (series markets). ESPN has no series id, so `id` is
 * "espn:<sport>:series:<season>:<teamId>-<teamId>" (ESPN season year and
 * team ids, lower id first): two teams meet at most once a postseason.
 * home = the team with home field (game 1's host).
 */
export const series = sqliteTable('series', {
  id: text('id').primaryKey(),
  sport: text('sport', { enum: SPORTS }).notNull(),
  season: integer('season').notNull(),
  title: text('title'),
  bestOf: integer('best_of').notNull(),
  homeTeamId: text('home_team_id').notNull(),
  awayTeamId: text('away_team_id').notNull(),
  homeName: text('home_name').notNull(),
  awayName: text('away_name').notNull(),
  homeAbbr: text('home_abbr'),
  awayAbbr: text('away_abbr'),
  // Game 1's scheduled start.
  startTime: text('start_time').notNull(),
  status: text('status', { enum: GAME_STATUSES }).notNull().default('pre'),
  // Last SeriesState (JSON: games, wins, live game) and when it was fetched.
  stateJson: text('state_json'),
  stateUpdatedAt: text('state_updated_at'),
  nextPollAt: text('next_poll_at'),
  // Per-game strength (JSON SeriesStrength) from the next game's ESPN lines,
  // kept once the last game starts.
  strengthJson: text('strength_json'),
  strengthAt: text('strength_at'),
  ...timestamps,
});

export const bets = sqliteTable('bets', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  book: text('book').notNull(),
  externalBetId: text('external_bet_id'),
  placedAt: text('placed_at'),
  // Placed while the game was in progress; entered odds then reflect live
  // state, so they are not used as a pregame prior.
  placedLive: integer('placed_live', { mode: 'boolean' })
    .notNull()
    .default(false),
  stakeCents: integer('stake_cents').notNull(),
  betType: text('bet_type', { enum: BET_TYPES }).notNull(),
  // 0 on a pickem entry, which has no American odds (views show null).
  priceAmerican: integer('price_american').notNull(),
  boostPct: real('boost_pct'),
  boostKind: text('boost_kind', { enum: BOOST_KINDS }),
  boostedPriceAmerican: integer('boosted_price_american'),
  // Total return (stake + profit) the book stated; preferred over price math.
  // On a bonus bet: profit only (the stake isn't returned).
  // Pickem: the minimum payout before any winnings boost.
  statedPayoutCents: integer('stated_payout_cents'),
  // Pickem: what a won entry actually paid (Pick6 shows "$60 or more").
  actualPayoutCents: integer('actual_payout_cents'),
  // Placed with a sportsbook bonus bet: no cash cost, stake not returned.
  bonusBet: integer('bonus_bet', { mode: 'boolean' }).notNull().default(false),
  // Per-wager fee (e.g. the Illinois wager tax), cents: a cash cost counted
  // in EV and P&L but not in the stake; not refunded on a push/void.
  feeCents: integer('fee_cents'),
  // Free text, e.g. "Touchdown Tally token used". Token payout is independent.
  tokenInfo: text('token_info'),
  notes: text('notes'),
  // recommended (Claude's +EV pick) | own (Dan's one-off); null = untagged.
  origin: text('origin', { enum: BET_ORIGINS }),
  // When Claude recommended it (ISO; null = not recommended, or unknown).
  recommendedAt: text('recommended_at'),
  status: text('status', { enum: BET_STATUSES }).notNull().default('open'),
  settledAt: text('settled_at'),
  // Same-game groups priced from one game model: JSON
  // { [eventId]: { p, pushedLegIds }[] } (non-losing outcomes), now and at
  // placement (pregame bets only).
  jointJson: text('joint_json'),
  jointPlacementJson: text('joint_placement_json'),
  ...timestamps,
});

export const legs = sqliteTable(
  'legs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    betId: integer('bet_id')
      .notNull()
      .references(() => bets.id, { onDelete: 'cascade' }),
    legIndex: integer('leg_index').notNull(),
    sport: text('sport', { enum: SPORTS }).notNull(),
    // Local (America/Chicago) calendar date of the event, YYYY-MM-DD.
    eventDate: text('event_date').notNull(),
    eventLabel: text('event_label').notNull(),
    // The two participants as entered; order is not meaningful.
    participantA: text('participant_a').notNull(),
    participantB: text('participant_b').notNull(),
    eventId: text('event_id').references(() => events.id),
    // Series markets link to a series instead of an event.
    seriesId: text('series_id').references(() => series.id),
    matchStatus: text('match_status', { enum: MATCH_STATUSES })
      .notNull()
      .default('unmatched'),
    // JSON array of candidate events when matchStatus = needs_confirmation.
    matchCandidatesJson: text('match_candidates_json'),
    market: text('market', { enum: MARKETS }).notNull(),
    // Player props (market player_prop): prop type and player as entered;
    // selectionTeam holds the player's team. First field goal type: kind
    // made2 | made3, selectionTeam the team.
    propType: text('prop_type', { enum: PROP_TYPES }),
    playerName: text('player_name'),
    selectionKind: text('selection_kind', { enum: SELECTION_KINDS }).notNull(),
    selectionTeam: text('selection_team'),
    // Resolved home/away for team picks once matched.
    side: text('side', { enum: SIDES }),
    // Spread from the selection's perspective (+5.5 / -21.5) or total line.
    line: real('line'),
    // 0 on a pickem pick (no odds; pregameP instead).
    priceAmerican: integer('price_american').notNull(),
    // Pickem picks: P(win) before the game as entered, the pick's payout
    // multiplier (shown only) and whether it is Pick6's Gimme.
    pregameP: real('pregame_p'),
    multiplier: real('multiplier'),
    gimme: integer('gimme', { mode: 'boolean' }),
    // The price when recommended (American; null = none recorded), to split
    // rec -> placed movement from placed -> close.
    recommendedPrice: integer('recommended_price'),
    status: text('status', { enum: BET_STATUSES }).notNull().default('open'),
    priorSource: text('prior_source', { enum: PRIOR_SOURCES }),
    // JSON prior inputs (home win prob, spread, total, ...) used by models.
    priorJson: text('prior_json'),
    // Latest model evaluation (P(push) covers integer lines and voids).
    pWin: real('p_win'),
    pPush: real('p_push'),
    model: text('model'),
    modelInputsJson: text('model_inputs_json'),
    evaluatedAt: text('evaluated_at'),
    // Probabilities at placement: from the prior (pregame bets) or the
    // de-vigged entered price (live bets). Set once.
    pWinPlacement: real('p_win_placement'),
    pPushPlacement: real('p_push_placement'),
    // Log-odds shift matching the pregame model to the market's price for
    // this exact line (null = no market price); frozen at kickoff with the
    // prior. anchorSource names the price ('none' once checked and absent).
    anchorLogit: real('anchor_logit'),
    anchorSource: text('anchor_source'),
    // How pWinPlacement was derived (JSON: source, detail, lines time).
    placementJson: text('placement_json'),
    // The market at close (JSON LegClose, tracker/clv.ts). Market data, not
    // derived: kept across recomputes; null = not resolved yet (or pre-CLV).
    closeJson: text('close_json'),
    ...timestamps,
  },
  (t) => [
    index('legs_bet_idx').on(t.betId),
    index('legs_event_idx').on(t.eventId),
    index('legs_series_idx').on(t.seriesId),
  ]
);

/**
 * Model output log for calibration. legId null = whole-bet probability.
 * `outcome` is 1/0 once settled (null for open, push, or void).
 */
export const predictionSnapshots = sqliteTable(
  'prediction_snapshots',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    betId: integer('bet_id')
      .notNull()
      .references(() => bets.id, { onDelete: 'cascade' }),
    legId: integer('leg_id').references(() => legs.id, {
      onDelete: 'cascade',
    }),
    sport: text('sport').notNull(),
    market: text('market').notNull(),
    takenAt: text('taken_at').notNull(),
    gameStatus: text('game_status', { enum: GAME_STATUSES }).notNull(),
    // Fraction of regulation remaining when the snapshot was taken (0..1).
    fractionRemaining: real('fraction_remaining'),
    probability: real('probability').notNull(),
    outcome: integer('outcome'),
  },
  (t) => [
    index('snapshots_bet_idx').on(t.betId),
    index('snapshots_leg_idx').on(t.legId),
  ]
);

/**
 * Every market line fetch per event (ESPN lines, Odds API snapshot), so a
 * bet's placement value can use the lines as they were when it was placed.
 */
export const eventLines = sqliteTable(
  'event_lines',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    source: text('source', { enum: ['espn', 'snapshot'] }).notNull(),
    fetchedAt: text('fetched_at').notNull(),
    linesJson: text('lines_json').notNull(),
  },
  (t) => [index('event_lines_event_idx').on(t.eventId, t.fetchedAt)]
);

/** Small key/value store (e.g. Odds API quota headers). */
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: text('updated_at')
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
});

export type EventRow = typeof events.$inferSelect;
export type SeriesRow = typeof series.$inferSelect;
export type BetRow = typeof bets.$inferSelect;
export type NewBetRow = typeof bets.$inferInsert;
export type LegRow = typeof legs.$inferSelect;
export type NewLegRow = typeof legs.$inferInsert;
export type PredictionSnapshotRow = typeof predictionSnapshots.$inferSelect;

// --- OAuth (single user; for claude.ai / mobile MCP connectors) -------------

/** Dynamically registered public clients (PKCE, no secret). */
export const oauthClients = sqliteTable('oauth_clients', {
  clientId: text('client_id').primaryKey(),
  clientName: text('client_name'),
  redirectUrisJson: text('redirect_uris_json').notNull(),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
});

/** Authorization codes, stored hashed; single use, short-lived. */
export const oauthCodes = sqliteTable('oauth_codes', {
  codeHash: text('code_hash').primaryKey(),
  clientId: text('client_id')
    .notNull()
    .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  scope: text('scope'),
  expiresAt: text('expires_at').notNull(),
  usedAt: text('used_at'),
});

/** Access and refresh tokens, stored hashed. */
export const oauthTokens = sqliteTable(
  'oauth_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    kind: text('kind', { enum: ['access', 'refresh'] }).notNull(),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.clientId, { onDelete: 'cascade' }),
    scope: text('scope'),
    expiresAt: text('expires_at').notNull(),
    revokedAt: text('revoked_at'),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
  },
  (t) => [index('oauth_tokens_client_idx').on(t.clientId)]
);

// --- Scores (games followed for score updates, not bets) ---------------------

/** A team whose games are added to the Scores view automatically. */
export const follows = sqliteTable(
  'follows',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sport: text('sport', { enum: SPORTS }).notNull(),
    // The provider's full team name, resolved when followed (e.g. "Chicago Bears").
    teamName: text('team_name').notNull(),
    alerts: integer('alerts', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
  },
  (t) => [uniqueIndex('follows_team_idx').on(t.sport, t.teamName)]
);

/**
 * A game on the Scores view: starred by hand or added for a followed team.
 * `hidden` keeps an unstarred followed-team game from being re-added.
 */
export const watches = sqliteTable('watches', {
  eventId: text('event_id')
    .primaryKey()
    .references(() => events.id, { onDelete: 'cascade' }),
  source: text('source', { enum: ['manual', 'follow'] }).notNull(),
  followId: integer('follow_id').references(() => follows.id, {
    onDelete: 'set null',
  }),
  alerts: integer('alerts', { mode: 'boolean' }).notNull().default(true),
  hidden: integer('hidden', { mode: 'boolean' }).notNull().default(false),
  // Last side seen leading (ties don't reset it), for lead-change alerts.
  lastLeader: text('last_leader', { enum: SIDES }),
  createdAt: text('created_at')
    .notNull()
    .default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`),
});

/** Score alerts sent (or suppressed), one per (event, key). */
export const scoreAlerts = sqliteTable(
  'score_alerts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    eventId: text('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    kind: text('kind', {
      enum: ['start', 'lead', 'close', 'final'],
    }).notNull(),
    // Dedupe key, e.g. "final" or "lead:21-17".
    key: text('key').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    createdAt: text('created_at').notNull(),
    // 'sent' | 'quiet' (quiet hours) | 'off' (no push configured) | 'error: …'
    delivery: text('delivery').notNull(),
  },
  (t) => [
    uniqueIndex('score_alerts_key_idx').on(t.eventId, t.key),
    index('score_alerts_created_idx').on(t.createdAt),
  ]
);

export type FollowRow = typeof follows.$inferSelect;
export type WatchRow = typeof watches.$inferSelect;
export type ScoreAlertRow = typeof scoreAlerts.$inferSelect;

/**
 * A sportsbook promo (boost token, bonus bet, early win...) from a book's
 * promo drawer. Money in cents, odds American, times ISO (UTC). Open promos
 * whose expiresAt has passed with no linked bet are swept to expired on read
 * (`src/db/promos.ts`).
 */
export const promos = sqliteTable(
  'promos',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    book: text('book').notNull(),
    name: text('name').notNull(),
    // The book's own promo id (e.g. DraftKings "JG036V").
    externalId: text('external_id'),
    kind: text('kind', { enum: PROMO_KINDS }).notNull(),
    boostPct: real('boost_pct'),
    // Bonus bet face value.
    bonusAmountCents: integer('bonus_amount_cents'),
    betType: text('bet_type', { enum: PROMO_BET_TYPES })
      .notNull()
      .default('any'),
    minLegs: integer('min_legs'),
    // null = any sport.
    sport: text('sport'),
    eventScope: text('event_scope'),
    minOdds: integer('min_odds'),
    maxOdds: integer('max_odds'),
    maxStakeCents: integer('max_stake_cents'),
    feeCents: integer('fee_cents'),
    expiresAt: text('expires_at'),
    // Free text when the book's expiry is unknown or wrong.
    expiryNote: text('expiry_note'),
    status: text('status', { enum: PROMO_STATUSES }).notNull().default('open'),
    terms: text('terms'),
    notes: text('notes'),
    // When it left open (used, skipped, expired).
    resolvedAt: text('resolved_at'),
    ...timestamps,
  },
  (t) => [
    index('promos_status_idx').on(t.status),
    index('promos_expires_idx').on(t.expiresAt),
  ]
);

/** Promos <-> bets (a promo can cover several bets, a bet several promos). */
export const promoBets = sqliteTable(
  'promo_bets',
  {
    promoId: integer('promo_id')
      .notNull()
      .references(() => promos.id, { onDelete: 'cascade' }),
    betId: integer('bet_id')
      .notNull()
      .references(() => bets.id, { onDelete: 'cascade' }),
  },
  (t) => [
    primaryKey({ columns: [t.promoId, t.betId] }),
    index('promo_bets_bet_idx').on(t.betId),
  ]
);

export type PromoRow = typeof promos.$inferSelect;
