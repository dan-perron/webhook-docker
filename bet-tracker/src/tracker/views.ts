import {
  isDroppedPick,
  isPickem,
  pickemMinPayoutCents,
} from '../domain/pickem.js';
import { betPromoIds } from '../db/promos.js';
import { asc, eq, inArray } from 'drizzle-orm';
import { listBets, type BetWithLegs } from '../db/bets.js';
import type { Db } from '../db/client.js';
import {
  events,
  series,
  type BetRow,
  type EventRow,
  type LegRow,
  type SeriesRow,
} from '../db/schema.js';
import {
  cashCostCents,
  cashStakeCents,
  feeCents,
  refundCents,
  unboostedWinPayout,
  winPayout,
} from '../domain/payout.js';
import {
  BET_ORIGINS,
  UNTAGGED,
  type BetOrigin,
  type BetStatus,
  type OriginFilter,
  type Side,
  type Sport,
} from '../domain/types.js';
import type { GameState, SeriesState } from '../gamestate/types.js';
import type { Prior } from '../models/prior.js';
import { PROP_SPECS } from '../models/props.js';
import {
  hoursBeforeStart,
  placedTime,
  timingBucket,
  TIMING_BUCKETS,
  type PlacedTime,
  type TimingBucket,
} from '../domain/timing.js';
import {
  betClose,
  legClv,
  legPriceClv,
  legPriceMove,
  parseClose,
  type CloseSource,
  type LegClose,
} from './clv.js';
import { valueBetRow } from './valuation.js';
import { sideOfTeam } from './orientation.js';

// Read models for the MCP tools and the web page. Money in dollars, prices in
// American odds, probabilities 0..1. "model" numbers come from our models;
// "price"/"payout" numbers are what Dan entered from the book.

const dollars = (cents: number) => Math.round(cents) / 100;
const prob = (p: number | null | undefined) =>
  p == null ? null : Math.round(p * 10000) / 10000;
const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);

export function selectionLabel(l: LegRow): string {
  if (l.market === 'future') return `${l.selectionTeam} (future)`;
  if (l.market === 'player_prop') {
    const spec = PROP_SPECS[l.propType!];
    if (l.pregameP != null) {
      const side = l.selectionKind === 'over' ? 'More' : 'Less';
      const stat = l.propType === 'anytime_td' ? 'rush+rec TDs' : spec.label;
      return `${l.playerName} ${side} ${l.line} ${stat}`;
    }
    if (l.selectionKind === 'yes')
      return `${l.playerName} ${spec.yesLabel ?? spec.label}`;
    const ou = l.selectionKind === 'over' ? 'Over' : 'Under';
    return `${l.playerName} ${ou} ${l.line} ${spec.label}`;
  }
  if (l.market === 'first_fg_type')
    return `${l.selectionTeam} first field goal: made ${l.selectionKind === 'made3' ? '3' : '2'}`;
  if (l.market === 'series_winner') return `${l.selectionTeam} to win series`;
  if (l.market === 'series_spread')
    return `${l.selectionTeam} ${signed(l.line!)} games (series)`;
  switch (l.selectionKind) {
    case 'draw':
      return 'Draw';
    case 'over':
      return `Over ${l.line}`;
    case 'under':
      return `Under ${l.line}`;
    default:
      return l.market === 'spread'
        ? `${l.selectionTeam} ${signed(l.line!)}`
        : `${l.selectionTeam} ML`;
  }
}

/** A bet's short name: its selection, "3-leg parlay" or "3-pick Pick6". */
export const betLabel = (betType: BetRow['betType'], legs: LegRow[]) =>
  betType === 'pickem'
    ? `${legs.length}-pick Pick6`
    : legs.length === 1
      ? selectionLabel(legs[0]!)
      : `${legs.length}-leg parlay`;

export interface LiveView {
  sport?: GameState['sport'];
  broadcasts?: GameState['broadcasts'];
  watch?: GameState['watch'];
  status: GameState['status'];
  detail: string;
  score: string;
  home: { name: string; abbr: string | null; score: number };
  away: { name: string; abbr: string | null; score: number };
  situation: GameState['situation'];
  /** The provider's own win probability (reference only, not our model). */
  providerWinProb: GameState['providerWinProb'];
  /** Scheduled start (ISO). */
  startTime: string;
  fetchedAt: string;
}

export function liveView(e: EventRow | undefined): LiveView | null {
  if (!e?.stateJson) return null;
  const s = JSON.parse(e.stateJson) as GameState;
  const tag = (c: GameState['home']) => c.abbr ?? c.name;
  return {
    sport: s.sport,
    broadcasts: s.broadcasts,
    watch: s.watch,
    status: s.status,
    detail: s.cancelled ? 'Cancelled' : s.detail,
    // Fights have no score; the leg's label already names both fighters.
    score:
      s.sport === 'mma'
        ? ''
        : `${tag(s.away)} ${s.away.score} @ ${tag(s.home)} ${s.home.score}`,
    home: s.home,
    away: s.away,
    situation: s.situation,
    providerWinProb: s.providerWinProb,
    startTime: s.startTime,
    fetchedAt: s.fetchedAt,
  };
}

/** A series leg's series: wins, and the game in progress or next up. */
export interface SeriesView {
  id: string;
  title: string | null;
  bestOf: number;
  status: SeriesState['status'];
  home: { name: string; abbr: string | null; wins: number };
  away: { name: string; abbr: string | null; wins: number };
  /** e.g. "MIL leads 1-0", "Series tied 2-2", "MIL wins 4-2". */
  summary: string;
  nextGame: {
    number: number;
    startTime: string;
    host: string;
    status: SeriesState['status'];
    detail: string;
    score: string | null;
  } | null;
  fetchedAt: string | null;
}

export function seriesSummary(s: {
  home: { name: string; abbr: string | null; wins: number };
  away: { name: string; abbr: string | null; wins: number };
  winner?: Side | null;
}): string {
  const tag = (t: { name: string; abbr: string | null }) => t.abbr ?? t.name;
  const [h, a] = [s.home.wins, s.away.wins];
  if (s.winner) {
    const [w, l] = s.winner === 'home' ? [s.home, s.away] : [s.away, s.home];
    return `${tag(w)} wins ${w.wins}-${l.wins}`;
  }
  if (h === a) return `Series tied ${h}-${a}`;
  return h > a
    ? `${tag(s.home)} leads ${h}-${a}`
    : `${tag(s.away)} leads ${a}-${h}`;
}

export function seriesView(r: SeriesRow | undefined): SeriesView | null {
  if (!r) return null;
  const st = r.stateJson ? (JSON.parse(r.stateJson) as SeriesState) : null;
  const home = {
    name: r.homeName,
    abbr: r.homeAbbr,
    wins: st?.home.wins ?? 0,
  };
  const away = {
    name: r.awayName,
    abbr: r.awayAbbr,
    wins: st?.away.wins ?? 0,
  };
  const played = home.wins + away.wins;
  const g =
    st?.games.find((x) => x.status === 'in') ??
    (st?.status === 'final'
      ? undefined
      : st?.games.find((x) => x.number === played + 1));
  const hostName = (id: string) =>
    id === r.homeTeamId ? r.homeName : r.awayName;
  return {
    id: r.id,
    title: r.title,
    bestOf: r.bestOf,
    status: r.status,
    home,
    away,
    summary: seriesSummary({ home, away, winner: st?.winner ?? null }),
    nextGame: g
      ? {
          number: g.number,
          startTime: g.startTime,
          host: hostName(g.homeTeamId),
          status: g.status,
          detail: g.detail,
          score:
            g.status === 'pre' || g.homeScore == null
              ? null
              : `${g.awayScore}-${g.homeScore}`,
        }
      : null,
    fetchedAt: st?.fetchedAt ?? null,
  };
}

export interface LegView {
  id: number;
  sport: LegRow['sport'];
  eventLabel: string;
  eventDate: string;
  market: LegRow['market'];
  selection: string;
  /**
   * Player props: the prop, player, his team, and TDs (anytime TD) or the
   * prop's stat so far (over/unders) once live.
   */
  prop?: {
    type: NonNullable<LegRow['propType']>;
    player: string;
    team: string | null;
    touchdowns?: number;
    stat?: { name: string; value: number };
    note?: string;
  };
  /** First field goal type: the team's first made field goal, once made. */
  firstFieldGoal?: {
    points: number;
    period: number | null;
    clock: string | null;
    play: string;
  };
  /** Futures: what it is, the pick and the date it settles (YYYY-MM-DD). */
  future?: { description: string; selection: string; settlesOn: string };
  /** Pickem picks: the pick as entered (such a leg has no price). */
  pick?: {
    side: 'more' | 'less';
    multiplier: number;
    pregameP: number;
    gimme: boolean;
    /** Pick6 drops it (did not play, no box score line, void, tie). */
    dropped?: true;
  };
  side: Side | null;
  line: number | null;
  /** Null on a pickem pick. */
  priceAmerican: number | null;
  status: LegRow['status'];
  match: {
    status: LegRow['matchStatus'];
    eventId: string | null;
    /** Series markets: the series (eventId stays null). */
    seriesId?: string | null;
    candidates?: unknown;
  };
  /** Model P(win) now / P(push or void refund) now. */
  pWin: number | null;
  pPush: number | null;
  pWinAtPlacement: number | null;
  /** The market at close; null until resolved (and on bets older than CLV). */
  close: LegClose | null;
  /** close.p - pWinAtPlacement (probability points; positive = beat the close). */
  clv: number | null;
  /** close.p / pWinAtPlacement - 1. */
  clvPct: number | null;
  /**
   * The placed price at the de-vigged closing fair: fair x decimal(price) -
   * 1 (EV per unit at the close, pushes aside). > 0 = beat the close.
   */
  priceClv: number | null;
  /** The leg's price when recommended (American), if recorded. */
  recommendedPrice: number | null;
  /**
   * Decimal-odds ratios, positive = better for Dan: placed / recommended - 1
   * and placed / the book's own closing price - 1.
   */
  priceMove: { recToPlaced: number | null; placedToClose: number | null };
  /** Hours from placement to this leg's game start, and its bucket. */
  hoursBeforeStart: number | null;
  timing: TimingBucket | null;
  /** How pWinAtPlacement was derived (prior source, lines as of, anchor). */
  placement?: Record<string, unknown> | null;
  model: string | null;
  modelInputs?: Record<string, unknown>;
  /** Game legs: the model prior. Props: their de-vigged entered price. */
  prior?: Prior | { source: string; detail: string } | null;
  live: LiveView | null;
  /** Series markets: the series now. */
  series?: SeriesView | null;
  /**
   * Likely data problems, e.g. a home/away side mismatch (our P(win) far
   * from ESPN's or the live market's for the same team). Absent when none.
   */
  warnings?: string[];
}

/** Disagreement (probability points) that flags a likely side mismatch. */
export const SIDE_MISMATCH_GAP = 0.5;

/**
 * Sanity checks on a leg in progress: ESPN's own win probability for the
 * leg's side far from our moneyline P(win), or the event row's home/away
 * disagreeing with the latest state (a swap not yet re-oriented).
 */
export function legWarnings(l: LegRow, e: EventRow | undefined): string[] {
  const out: string[] = [];
  if (l.status !== 'open' || !e?.stateJson) return out;
  const s = JSON.parse(e.stateJson) as GameState;
  // Totals (no side) don't depend on home/away.
  if (s.status !== 'in' || !l.side) return out;
  if (s.home.name !== e.homeName || s.away.name !== e.awayName)
    out.push(
      `event home/away (${e.awayName} @ ${e.homeName}) differs from the latest state (${s.away.name} @ ${s.home.name}); side ${l.side} may be the wrong team`
    );
  // ESPN's number for the backed team, found by name: by `side` it would
  // agree with a pWin computed for the same wrong side.
  const pw = s.providerWinProb;
  const team =
    l.selectionTeam && (sideOfTeam(l.selectionTeam, s.home, s.away) ?? l.side);
  if (
    l.market === 'moneyline' &&
    team &&
    pw &&
    l.pWin != null &&
    Math.abs(pw[team] - l.pWin) > SIDE_MISMATCH_GAP
  )
    out.push(
      `likely side mismatch: pWin ${l.pWin.toFixed(3)} vs ESPN ${pw[team].toFixed(3)} for ${l.selectionTeam} (${team} in the latest state; leg side ${l.side})`
    );
  return out;
}

/**
 * The get_bet liveMarket check: the live market for the backed team (by
 * name) vs our model's P(stored side wins) far apart.
 */
export function liveMarketWarning(m: {
  marketWin: number;
  modelWin: number;
}): string | null {
  return Math.abs(m.marketWin - m.modelWin) > SIDE_MISMATCH_GAP
    ? `likely side mismatch: live market ${m.marketWin.toFixed(3)} for the backed team vs model ${m.modelWin.toFixed(3)} for the stored side`
    : null;
}

const withWarnings = (w: string[]) => (w.length ? { warnings: w } : {});

function legView(
  l: LegRow,
  e: EventRow | undefined,
  full: boolean,
  s: SeriesRow | undefined,
  placedAt: string | null
): LegView {
  const candidates =
    l.matchStatus === 'needs_confirmation' && l.matchCandidatesJson
      ? (JSON.parse(l.matchCandidatesJson) as { event?: unknown }[]).map(
          ({ event: _e, ...c }) => c
        )
      : undefined;
  const inputs = l.modelInputsJson
    ? (JSON.parse(l.modelInputsJson) as Record<string, unknown>)
    : undefined;
  const prop =
    l.market === 'player_prop'
      ? {
          type: l.propType!,
          player: l.playerName!,
          team: l.selectionTeam,
          ...(typeof inputs?.touchdowns === 'number'
            ? { touchdowns: inputs.touchdowns }
            : {}),
          ...(propStat(l, inputs) ?? {}),
          ...(typeof inputs?.note === 'string' ? { note: inputs.note } : {}),
        }
      : undefined;
  const firstFieldGoal =
    l.market === 'first_fg_type' && typeof inputs?.firstFgPoints === 'number'
      ? {
          points: inputs.firstFgPoints,
          period: typeof inputs.period === 'number' ? inputs.period : null,
          clock: typeof inputs.clock === 'string' ? inputs.clock : null,
          play: typeof inputs.play === 'string' ? inputs.play : '',
        }
      : undefined;
  const close = parseClose(l);
  const clv = legClv(l);
  const move = legPriceMove(l);
  const hours = hoursBeforeStart(placedAt, e?.startTime);
  return {
    id: l.id,
    sport: l.sport,
    eventLabel: l.eventLabel,
    eventDate: l.eventDate,
    market: l.market,
    selection: selectionLabel(l),
    ...(prop ? { prop } : {}),
    ...(firstFieldGoal ? { firstFieldGoal } : {}),
    ...(l.market === 'future'
      ? {
          future: {
            description: l.eventLabel,
            selection: l.selectionTeam!,
            settlesOn: l.eventDate,
          },
        }
      : {}),
    ...(l.pregameP != null
      ? {
          pick: {
            side: l.selectionKind === 'over' ? 'more' : 'less',
            multiplier: l.multiplier ?? 1,
            pregameP: l.pregameP,
            gimme: !!l.gimme,
            ...(isDroppedPick(l) ? { dropped: true } : {}),
          },
        }
      : {}),
    side: l.side,
    line: l.line,
    priceAmerican: l.pregameP != null ? null : l.priceAmerican,
    status: l.status,
    match: {
      status: l.matchStatus,
      eventId: l.eventId,
      ...(l.seriesId ? { seriesId: l.seriesId } : {}),
      ...(candidates ? { candidates } : {}),
    },
    pWin: prob(l.pWin),
    pPush: prob(l.pPush),
    pWinAtPlacement: prob(l.pWinPlacement),
    close: close && { ...close, p: prob(close.p) },
    clv: prob(clv?.clv),
    clvPct: prob(clv?.clvPct),
    priceClv: prob(legPriceClv(l)),
    recommendedPrice: l.recommendedPrice,
    priceMove: {
      recToPlaced: prob(move.recToPlaced),
      placedToClose: prob(move.placedToClose),
    },
    hoursBeforeStart: hours == null ? null : Math.round(hours * 100) / 100,
    timing: timingBucket(hours),
    model: l.model,
    ...(full
      ? {
          placement: l.placementJson ? JSON.parse(l.placementJson) : null,
          modelInputs: inputs,
          prior: l.priorJson
            ? (JSON.parse(l.priorJson) as LegView['prior'])
            : null,
        }
      : {}),
    live: liveView(e),
    ...(l.seriesId ? { series: seriesView(s) } : {}),
    ...withWarnings(legWarnings(l, e)),
  };
}

/** An over/under prop's stat so far (e.g. points: 14), once live. */
function propStat(
  l: LegRow,
  inputs: Record<string, unknown> | undefined
): { stat: { name: string; value: number } } | null {
  const name = PROP_SPECS[l.propType!].label;
  const v = inputs?.[name];
  return l.propType !== 'anytime_td' && typeof v === 'number'
    ? { stat: { name, value: v } }
    : null;
}

export interface ValueView {
  /**
   * 'model'; 'book_implied' (same-game legs without a joint model); or
   * 'entered_price' (unmatched legs or player props valued at their
   * de-vigged entered price); 'pick_product' (pickem: the product of the
   * picks' P(win)).
   */
  source: 'model' | 'book_implied' | 'entered_price' | 'pick_product';
  pWin: number;
  pPush: number;
  /** Expected cash return (dollars): P(win) x payout + push refunds. */
  value: number;
  /** value - cash cost (dollars; the stake, or 0 for a bonus bet). */
  ev: number;
  /** Bonus bets only: value / face stake (what the bonus bet is worth). */
  conversion?: number;
}

/** The bet at the market's closing prices, boost included. */
export interface CloseView {
  /** Product of the legs' close.p; null when source has no price. */
  pWin: number | null;
  value: number | null;
  ev: number | null;
  source: CloseSource;
}

/** What is particular to a Pick6 entry (dollars). */
export interface PickemView {
  /** The minimum payout as entered, before any boost. */
  minPayout: number;
  /** The same with the winnings boost: the least a win pays. */
  boostedMinPayout: number;
  /** What it paid, once entered with settle_bet or update_bet. */
  actualPayout: number | null;
  /** Picks share a game: they may be correlated, P(win) ignores it. */
  picksShareGame: boolean;
  /**
   * Picks Pick6 drops: the payout shrinks by an unknown amount, so payout and
   * value here are too high, and the entry waits for settle_bet.
   */
  droppedLegIds?: number[];
  needsSettling?: true;
}

export interface BetView {
  id: number;
  book: string;
  externalBetId: string | null;
  placedAt: string | null;
  placedLive: boolean;
  type: BetRow['betType'];
  status: BetStatus;
  settledAt: string | null;
  label: string;
  /** Face stake (dollars); for a bonus bet, the bonus bet's face value. */
  stake: number;
  /** Cash staked: the stake, or 0 for a bonus bet (fees excluded). */
  cashStake: number;
  /**
   * Per-wager fee in cents (e.g. Illinois wager tax), when set: counted in
   * ev and P&L, not in any stake total, and not refunded.
   */
  feeCents?: number;
  /** Placed with a sportsbook bonus bet (stake not cash, not returned). */
  bonusBet: boolean;
  /** A bonus bet that pushed/voided: the book may have returned the bonus bet. */
  bonusBetMayBeReturned?: true;
  /** Null on a pickem entry (no odds). */
  priceAmerican: number | null;
  /** Pickem entries only. */
  pickem?: PickemView;
  boost: {
    pct: number;
    kind: string;
    boostedPriceAmerican: number | null;
    /** Cash return if it wins at the unboosted price (dollars). */
    unboostedPayout: number;
  } | null;
  /** Cash return if it wins (dollars; stake included, bonus bet: profit only). */
  payout: number;
  payoutSource: string;
  tokenInfo: string | null;
  notes: string | null;
  /** recommended (Claude's +EV pick) | own (Dan's one-off) | null = untagged. */
  origin: BetOrigin | null;
  /** When Claude recommended it (ISO), if recorded. */
  recommendedAt: string | null;
  /**
   * placedAt (or, without one, when it was entered here if before the
   * game), hours from then to the first leg's start, and that bucket.
   */
  timing: {
    placedAt: PlacedTime['at'];
    placedAtSource: PlacedTime['source'];
    hoursBeforeStart: number | null;
    bucket: TimingBucket | null;
  };
  now: ValueView;
  atPlacement: ValueView | null;
  /** Null until every leg's close is resolved (and on bets older than CLV). */
  atClose: CloseView | null;
  /** atClose.pWin / P(win) at placement - 1. */
  clv: number | null;
  /** Open legs not matched to an event yet (present only when any). */
  unmatchedLegIds?: number[];
  /** Open player prop legs (present only when any). */
  propLegIds?: number[];
  /** Open futures, valued at their entered price de-vigged (when any). */
  futureLegIds?: number[];
  /** Promos this bet used (when any; see list_promos). */
  promoIds?: number[];
  /** Events with more than one leg in this bet (correlated legs). */
  sameGameEventIds: string[];
  legs: LegView[];
}

function valueView(
  v: {
    pWin: number;
    pPush: number;
    valueCents: number;
    evCents: number;
    pWinSource?: ValueView['source'];
  },
  bet: Pick<BetRow, 'bonusBet' | 'stakeCents'>
): ValueView {
  return {
    source: v.pWinSource ?? 'model',
    pWin: prob(v.pWin)!,
    pPush: prob(v.pPush)!,
    value: dollars(v.valueCents),
    ev: dollars(v.evCents),
    ...(bet.bonusBet && bet.stakeCents > 0
      ? { conversion: prob(v.valueCents / bet.stakeCents)! }
      : {}),
  };
}

function seriesById(db: Db, legRows: LegRow[]): Map<string, SeriesRow> {
  const ids = [
    ...new Set(legRows.map((l) => l.seriesId).filter((x): x is string => !!x)),
  ];
  if (ids.length === 0) return new Map();
  return new Map(
    db
      .select()
      .from(series)
      .where(inArray(series.id, ids))
      .all()
      .map((s) => [s.id, s])
  );
}

function eventsById(db: Db, legRows: LegRow[]): Map<string, EventRow> {
  const ids = [
    ...new Set(legRows.map((l) => l.eventId).filter((x): x is string => !!x)),
  ];
  if (ids.length === 0) return new Map();
  return new Map(
    db
      .select()
      .from(events)
      .where(inArray(events.id, ids))
      .all()
      .map((e) => [e.id, e])
  );
}

/** Cash value of a bet whose result is known (cents). */
function settledValueCents(
  status: BetStatus,
  payoutCents: number,
  refund: number
): number {
  if (status === 'won') return payoutCents;
  if (status === 'lost') return 0;
  return refund; // push / void refund (none in cash for a bonus bet)
}

function pickemView(
  bet: BetRow,
  legs: LegRow[],
  sharedEvent: boolean
): PickemView {
  // Unmatched picks have no event yet: compare the matchup as entered.
  const games = legs.map((l) =>
    [l.eventDate, ...[l.participantA, l.participantB].sort()].join('|')
  );
  const dropped = legs.filter(isDroppedPick).map((l) => l.id);
  return {
    minPayout: dollars(bet.statedPayoutCents ?? 0),
    boostedMinPayout: dollars(pickemMinPayoutCents(bet)),
    actualPayout:
      bet.actualPayoutCents == null ? null : dollars(bet.actualPayoutCents),
    picksShareGame: sharedEvent || new Set(games).size < games.length,
    ...(dropped.length ? { droppedLegIds: dropped } : {}),
    ...(dropped.length && bet.status === 'open' ? { needsSettling: true } : {}),
  };
}

export function betView(
  { bet, legs }: BetWithLegs,
  evs: Map<string, EventRow>,
  full = false,
  srs: Map<string, SeriesRow> = new Map()
): BetView {
  const v = valueBetRow(bet, legs);
  const payout = winPayout(bet, legs);
  const close = betClose(bet, legs);
  // A manual settle_bet can disagree with the legs; the recorded result wins.
  const manual = bet.status !== 'open' && bet.status !== v.now.status;
  const settledCents = settledValueCents(
    bet.status,
    payout.cents,
    refundCents(bet)
  );
  const starts = legs
    .map((l) => (l.eventId ? evs.get(l.eventId)?.startTime : undefined))
    .filter((t): t is string => !!t)
    .sort();
  const placed = placedTime(bet, starts[0] ?? null);
  const hours = hoursBeforeStart(placed.at, starts[0]);
  return {
    id: bet.id,
    book: bet.book,
    externalBetId: bet.externalBetId,
    placedAt: bet.placedAt,
    placedLive: bet.placedLive,
    type: bet.betType,
    status: bet.status,
    settledAt: bet.settledAt,
    label: betLabel(bet.betType, legs),
    stake: dollars(bet.stakeCents),
    cashStake: dollars(cashStakeCents(bet)),
    ...(feeCents(bet) ? { feeCents: feeCents(bet) } : {}),
    bonusBet: bet.bonusBet,
    ...(bet.bonusBet && (bet.status === 'push' || bet.status === 'void')
      ? { bonusBetMayBeReturned: true }
      : {}),
    priceAmerican: isPickem(bet) ? null : bet.priceAmerican,
    ...(isPickem(bet)
      ? { pickem: pickemView(bet, legs, v.now.sameGameEventIds.length > 0) }
      : {}),
    boost: bet.boostPct
      ? {
          pct: bet.boostPct,
          kind: bet.boostKind!,
          boostedPriceAmerican: bet.boostedPriceAmerican,
          unboostedPayout: dollars(unboostedWinPayout(bet, legs).cents),
        }
      : null,
    payout: dollars(payout.cents),
    payoutSource: payout.source,
    tokenInfo: bet.tokenInfo,
    notes: bet.notes,
    origin: bet.origin,
    recommendedAt: bet.recommendedAt,
    timing: {
      placedAt: placed.at,
      placedAtSource: placed.source,
      hoursBeforeStart: hours == null ? null : Math.round(hours * 100) / 100,
      bucket: timingBucket(hours),
    },
    now: valueView(
      manual
        ? {
            pWin: bet.status === 'won' ? 1 : 0,
            pPush: bet.status === 'push' || bet.status === 'void' ? 1 : 0,
            valueCents: settledCents,
            evCents: settledCents - cashCostCents(bet),
          }
        : v.now,
      bet
    ),
    atPlacement: v.atPlacement ? valueView(v.atPlacement, bet) : null,
    atClose: close.atClose && {
      pWin: prob(close.atClose.pWin),
      value:
        close.atClose.valueCents == null
          ? null
          : dollars(close.atClose.valueCents),
      ev: close.atClose.evCents == null ? null : dollars(close.atClose.evCents),
      source: close.atClose.source,
    },
    clv: prob(close.clv),
    ...(v.unmatchedLegIds.length ? { unmatchedLegIds: v.unmatchedLegIds } : {}),
    ...(v.propLegIds.length ? { propLegIds: v.propLegIds } : {}),
    ...(v.futureLegIds.length ? { futureLegIds: v.futureLegIds } : {}),
    sameGameEventIds: v.now.sameGameEventIds,
    legs: legs.map((l) =>
      legView(
        l,
        l.eventId ? evs.get(l.eventId) : undefined,
        full,
        l.seriesId ? srs.get(l.seriesId) : undefined,
        placed.at
      )
    ),
  };
}

export function betViews(
  db: Db,
  status?: BetStatus,
  origin?: OriginFilter
): BetView[] {
  const all = listBets(db, status, origin);
  const legRows = all.flatMap((b) => b.legs);
  const evs = eventsById(db, legRows);
  const srs = seriesById(db, legRows);
  return withPromos(
    db,
    all.map((b) => betView(b, evs, false, srs))
  );
}

export function betViewById(db: Db, b: BetWithLegs): BetView {
  return withPromos(db, [
    betView(b, eventsById(db, b.legs), true, seriesById(db, b.legs)),
  ])[0]!;
}

/** Add promoIds (the promos each bet used) where any. */
function withPromos(db: Db, views: BetView[]): BetView[] {
  const used = betPromoIds(
    db,
    views.map((v) => v.id)
  );
  return views.map((v) =>
    used.has(v.id) ? { ...v, promoIds: used.get(v.id)! } : v
  );
}

// --- Portfolio and exposure ---------------------------------------------------

export interface ExposureRow {
  betId: number;
  label: string;
  stake: number;
  /**
   * Expected P&L (dollars) if each outcome happens. Exact for moneyline
   * singles; for parlays it uses the other legs' current model P(win), and
   * spread/total legs on this event use their current P(win) (approx).
   */
  pnl: Record<string, number>;
  approx: boolean;
}

export interface Exposure {
  eventId: string;
  label: string;
  live: LiveView | null;
  outcomes: { key: 'home' | 'away' | 'draw'; name: string }[];
  rows: ExposureRow[];
  net: Record<string, number>;
}

/**
 * One origin's bets: stake, P/L and ROI, and EV at placement next to what
 * was realized (settled bets), so recommended picks can be checked against
 * Dan's own.
 */
export interface OriginBreakdown {
  origin: BetOrigin | typeof UNTAGGED;
  count: number;
  /** Cash staked (bonus bets cost nothing; see bonusBetsUsed). */
  staked: number;
  bonusBetsUsed: BonusBetsUsed;
  open: { count: number; staked: number; ev: number };
  settled: {
    count: number;
    staked: number;
    returned: number;
    profit: number;
    /** profit / staked (null with nothing settled). */
    roi: number | null;
    /** Σ EV at placement of the settled bets that have one. */
    evAtPlacement: number;
    /** evAtPlacement / the stake it covers. */
    expectedRoi: number | null;
    /** profit - evAtPlacement over the same bets. */
    realizedVsExpected: number;
    /** Settled bets with no placement value (left out of the EV sums). */
    withoutPlacement: number;
  };
  /** Bets (open or settled) with a CLV: their games have started. */
  clvCount: number;
  /** Stake-weighted bet CLV (null with none). */
  avgClv: number | null;
  /** Legs with a CLV. */
  clvLegCount: number;
  /** Share of those legs with clv > 0 (null with none). */
  pctBeatClose: number | null;
  /** Σ EV at close of the bets with a CLV. */
  evAtClose: number;
  /** Σ EV at placement of those same bets, to set against evAtClose. */
  evAtPlacementWithClv: number;
  /** Realized profit of those bets that have settled. */
  profitWithClv: number;
}

/**
 * Price CLV over a group of legs (one timing bucket or one sport). A leg
 * weighs its bet's stake split evenly over the bet's legs, so a parlay
 * counts once in total, not once per leg.
 */
export interface ClvGroup {
  /** The bucket (>12h | 2-12h | <2h | unknown) or sport. */
  key: string;
  legCount: number;
  /** Legs with a price CLV (a priced close). */
  clvCount: number;
  /** Weighted mean leg priceClv (null with none). */
  avgClv: number | null;
  /** Share of those legs with priceClv > 0. */
  pctBeatClose: number | null;
  /**
   * Legs with a recommendedPrice: weighted mean recToPlaced over them
   * (count), and placedToClose over those whose book has a close
   * (closeCount). Null when no leg here has one.
   */
  priceMove: {
    count: number;
    recToPlaced: number | null;
    closeCount: number;
    placedToClose: number | null;
  } | null;
}

export interface PortfolioFilter {
  origin?: OriginFilter;
  /** Bets with a leg in this sport; breakdowns count only those legs. */
  sport?: Sport;
  /** Bets with a leg in this bucket; breakdowns count only those legs. */
  timing?: TimingBucket;
}

/**
 * Bonus bets: no cash cost (left out of every `staked`), winnings counted as
 * cash profit. Face = the bonus bets' stated value.
 */
export interface BonusBetsUsed {
  count: number;
  face: number;
  open: { count: number; face: number; value: number };
  settled: { count: number; face: number; profit: number };
}

function bonusBetsUsed(vs: BetView[]): BonusBetsUsed {
  const sum = (xs: number[]) =>
    Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
  const bonus = vs.filter((v) => v.bonusBet);
  const op = bonus.filter((v) => v.status === 'open');
  const st = bonus.filter((v) => v.status !== 'open');
  return {
    count: bonus.length,
    face: sum(bonus.map((v) => v.stake)),
    open: {
      count: op.length,
      face: sum(op.map((v) => v.stake)),
      value: sum(op.map((v) => v.now.value)),
    },
    settled: {
      count: st.length,
      face: sum(st.map((v) => v.stake)),
      profit: sum(st.map((v) => v.now.ev)),
    },
  };
}

export interface Portfolio {
  /** The origin filter applied, if any. */
  origin?: OriginFilter;
  sport?: Sport;
  timing?: TimingBucket;
  /** staked = cash only; bonus bets are in bonusBetsUsed. */
  open: { count: number; staked: number; value: number; ev: number };
  settled: { count: number; staked: number; returned: number; profit: number };
  bonusBetsUsed: BonusBetsUsed;
  byOrigin: OriginBreakdown[];
  /** Leg price CLV by hours from placement to the leg's start. */
  byTiming: ClvGroup[];
  bySport: ClvGroup[];
  exposure: Exposure[];
}

const round4 = (x: number) => Math.round(x * 10000) / 10000;

/** Weighted mean of (value, weight) pairs; null when there are none. */
function weightedMean(xs: { v: number; w: number }[]): number | null {
  const w = xs.reduce((a, x) => a + x.w, 0);
  return xs.length && w > 0
    ? round4(xs.reduce((a, x) => a + x.v * x.w, 0) / w)
    : null;
}

export function clvGroup(
  key: string,
  legs: { leg: LegView; weight: number }[]
): ClvGroup {
  const priced = legs.filter((x) => x.leg.priceClv != null);
  const rec = legs.filter((x) => x.leg.recommendedPrice != null);
  const recClose = rec.filter((x) => x.leg.priceMove.placedToClose != null);
  return {
    key,
    legCount: legs.length,
    clvCount: priced.length,
    avgClv: weightedMean(
      priced.map((x) => ({ v: x.leg.priceClv!, w: x.weight }))
    ),
    pctBeatClose: priced.length
      ? round4(priced.filter((x) => x.leg.priceClv! > 0).length / priced.length)
      : null,
    priceMove: rec.length
      ? {
          count: rec.length,
          recToPlaced: weightedMean(
            rec.map((x) => ({ v: x.leg.priceMove.recToPlaced!, w: x.weight }))
          ),
          closeCount: recClose.length,
          placedToClose: weightedMean(
            recClose.map((x) => ({
              v: x.leg.priceMove.placedToClose!,
              w: x.weight,
            }))
          ),
        }
      : null,
  };
}

function exposureFor(e: EventRow, bets: BetWithLegs[]): Exposure {
  const outcomes: Exposure['outcomes'] = [
    { key: 'home', name: e.homeName },
    { key: 'away', name: e.awayName },
    ...(e.sport === 'soccer' ? [{ key: 'draw' as const, name: 'Draw' }] : []),
  ];
  const rows = bets.map(({ bet, legs }) => {
    const payout = winPayout(bet, legs).cents;
    let approx = false;
    const pnl: Record<string, number> = {};
    for (const o of outcomes) {
      let p = 1;
      for (const l of legs) {
        if (l.status === 'won' || l.status === 'push' || l.status === 'void')
          continue;
        if (isPickem(bet) && isDroppedPick(l)) continue;
        if (l.status === 'lost') {
          p = 0;
          continue;
        }
        const onEvent = l.eventId === e.id;
        const resultDecided =
          onEvent && (l.market === 'moneyline' || l.market === 'moneyline3way');
        if (resultDecided) {
          const backed = l.selectionKind === 'draw' ? 'draw' : l.side;
          p *= backed === o.key ? 1 : 0;
        } else {
          if (onEvent) approx = true;
          p *= l.pWin ?? 0.5;
        }
      }
      pnl[o.key] = dollars(p * payout - cashCostCents(bet));
    }
    return {
      betId: bet.id,
      label: betLabel(bet.betType, legs),
      stake: dollars(bet.stakeCents),
      pnl,
      approx,
    };
  });
  const net = Object.fromEntries(
    outcomes.map((o) => [
      o.key,
      dollars(rows.reduce((a, r) => a + r.pnl[o.key]! * 100, 0)),
    ])
  );
  return {
    eventId: e.id,
    label:
      e.sport === 'mma'
        ? `${e.homeName} v ${e.awayName}`
        : `${e.awayName} @ ${e.homeName}`,
    live: liveView(e),
    outcomes,
    rows,
    net,
  };
}

/** A leg is in a sport/timing filter (no filter: every leg). */
export const legFilter =
  ({ sport, timing }: PortfolioFilter) =>
  (l: LegView) =>
    (!sport || l.sport === sport) && (!timing || l.timing === timing);

/**
 * The bets a portfolio filter covers: one origin, and bets with at least one
 * leg in the sport/timing bucket.
 */
export function filteredBetViews(db: Db, f: PortfolioFilter): BetView[] {
  const matches = legFilter(f);
  return betViews(db, undefined, f.origin).filter(
    (v) => (!f.sport && !f.timing) || v.legs.some(matches)
  );
}

export function portfolio(
  db: Db,
  filter: OriginFilter | PortfolioFilter = {}
): Portfolio {
  const f = typeof filter === 'string' ? { origin: filter } : filter;
  const { origin, sport, timing } = f;
  const legMatches = legFilter(f);
  const allViews = filteredBetViews(db, f);
  const views = new Map(allViews.map((v) => [v.id, v]));
  const all = listBets(db, undefined, origin).filter((b) =>
    views.has(b.bet.id)
  );
  const open = all.filter((b) => b.bet.status === 'open');
  const settled = all.filter((b) => b.bet.status !== 'open');

  // Events touched by two or more open bets.
  const byEvent = new Map<string, BetWithLegs[]>();
  for (const b of open) {
    for (const id of new Set(
      b.legs.map((l) => l.eventId).filter((x): x is string => !!x)
    )) {
      byEvent.set(id, [...(byEvent.get(id) ?? []), b]);
    }
  }
  const shared = [...byEvent].filter(([, bs]) => bs.length > 1);
  const evs = shared.length
    ? db
        .select()
        .from(events)
        .where(
          inArray(
            events.id,
            shared.map(([id]) => id)
          )
        )
        .orderBy(asc(events.startTime))
        .all()
    : [];

  const sum = (xs: number[]) =>
    Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
  const ratio = (a: number, b: number) =>
    b > 0 ? Math.round((a / b) * 10000) / 10000 : null;
  const byOrigin = [...BET_ORIGINS, UNTAGGED].flatMap(
    (o): OriginBreakdown[] => {
      const vs = [...views.values()].filter(
        (v) => (v.origin ?? UNTAGGED) === o
      );
      if (!vs.length) return [];
      const op = vs.filter((v) => v.status === 'open');
      const st = vs.filter((v) => v.status !== 'open');
      const placed = st.filter((v) => v.atPlacement);
      const staked = sum(st.map((v) => v.cashStake));
      const profit = sum(st.map((v) => v.now.ev));
      const evAtPlacement = sum(placed.map((v) => v.atPlacement!.ev));
      const withClv = vs.filter((v) => v.clv != null);
      const clvStake = sum(withClv.map((v) => v.stake));
      const legClvs = vs.flatMap((v) => v.legs).filter((l) => l.clv != null);
      return [
        {
          origin: o,
          count: vs.length,
          staked: sum(vs.map((v) => v.cashStake)),
          bonusBetsUsed: bonusBetsUsed(vs),
          open: {
            count: op.length,
            staked: sum(op.map((v) => v.cashStake)),
            ev: sum(op.map((v) => v.now.ev)),
          },
          settled: {
            count: st.length,
            staked,
            returned: sum(st.map((v) => v.now.value)),
            profit,
            roi: ratio(profit, staked),
            evAtPlacement,
            expectedRoi: ratio(
              evAtPlacement,
              sum(placed.map((v) => v.cashStake))
            ),
            realizedVsExpected: sum([
              ...placed.map((v) => v.now.ev),
              -evAtPlacement,
            ]),
            withoutPlacement: st.length - placed.length,
          },
          clvCount: withClv.length,
          avgClv: ratio(
            withClv.reduce((a, v) => a + v.clv! * v.stake, 0),
            clvStake
          ),
          clvLegCount: legClvs.length,
          pctBeatClose: legClvs.length
            ? ratio(legClvs.filter((l) => l.clv! > 0).length, legClvs.length)
            : null,
          evAtClose: sum(withClv.map((v) => v.atClose!.ev!)),
          evAtPlacementWithClv: sum(withClv.map((v) => v.atPlacement?.ev ?? 0)),
          profitWithClv: sum(
            withClv.filter((v) => v.status !== 'open').map((v) => v.now.ev)
          ),
        },
      ];
    }
  );
  const legs = allViews.flatMap((v) =>
    v.legs
      .filter(legMatches)
      .map((leg) => ({ leg, weight: v.stake / v.legs.length }))
  );
  const byTiming = [...TIMING_BUCKETS, 'unknown' as const].flatMap((b) => {
    const xs = legs.filter((x) => (x.leg.timing ?? 'unknown') === b);
    return xs.length ? [clvGroup(b, xs)] : [];
  });
  const bySport = [...new Set(legs.map((x) => x.leg.sport))].sort().map((sp) =>
    clvGroup(
      sp,
      legs.filter((x) => x.leg.sport === sp)
    )
  );
  return {
    ...(origin ? { origin } : {}),
    ...(sport ? { sport } : {}),
    ...(timing ? { timing } : {}),
    open: {
      count: open.length,
      staked: sum(open.map((b) => views.get(b.bet.id)!.cashStake)),
      value: sum(open.map((b) => views.get(b.bet.id)!.now.value)),
      ev: sum(open.map((b) => views.get(b.bet.id)!.now.ev)),
    },
    settled: {
      count: settled.length,
      staked: sum(settled.map((b) => views.get(b.bet.id)!.cashStake)),
      returned: sum(settled.map((b) => views.get(b.bet.id)!.now.value)),
      profit: sum(settled.map((b) => views.get(b.bet.id)!.now.ev)),
    },
    bonusBetsUsed: bonusBetsUsed(allViews),
    byOrigin,
    byTiming,
    bySport,
    exposure: evs.map((e) => exposureFor(e, byEvent.get(e.id)!)),
  };
}

export function eventRow(db: Db, id: string): EventRow | undefined {
  return db.select().from(events).where(eq(events.id, id)).get();
}
