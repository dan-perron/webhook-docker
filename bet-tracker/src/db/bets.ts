import { and, asc, count, eq, inArray, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import {
  type addBetInputSchema,
  betInputSchema,
  legInputSchema,
  pickemInputSchema,
  pickInputSchema,
  type BetInput,
  type LegInput,
  type ParsedPick,
  type PickemInput,
} from '../domain/betInput.js';
import {
  resolvesSide,
  UNTAGGED,
  type BetOrigin,
  type BetStatus,
  type OriginFilter,
} from '../domain/types.js';
import { isPickem } from '../domain/pickem.js';
import { statusFromLegs } from '../domain/value.js';
import { sideOfTeam } from '../tracker/orientation.js';
import type { DbOrTx } from './client.js';
import { linkPromoBets } from './promos.js';
import {
  bets,
  events,
  legs,
  predictionSnapshots,
  series,
  type BetRow,
  type LegRow,
} from './schema.js';

export interface BetWithLegs {
  bet: BetRow;
  legs: LegRow[];
}

export const toCents = (dollars: number) => Math.round(dollars * 100);

/**
 * A validated leg's descriptive columns. A future has no event: its
 * description is the label, its pick the selection (kind yes) and its settle
 * date the event date; participantA repeats the pick, participantB is empty.
 */
function legColumns(leg: LegInput) {
  if (leg.market === 'future') {
    const f = leg.future!;
    return {
      sport: leg.sport,
      eventDate: f.settlesOn,
      eventLabel: leg.eventLabel ?? f.description,
      participantA: f.selection,
      participantB: '',
      market: leg.market,
      propType: null,
      playerName: null,
      selectionKind: 'yes' as const,
      selectionTeam: f.selection,
      line: null,
      priceAmerican: leg.price,
    };
  }
  const [a, b] = leg.participants!;
  return {
    sport: leg.sport,
    eventDate: leg.eventDate!,
    eventLabel: leg.eventLabel ?? `${a} v ${b}`,
    participantA: a,
    participantB: b,
    market: leg.market,
    propType: leg.prop?.type ?? null,
    playerName: leg.prop?.player ?? null,
    selectionKind: leg.selection!.kind,
    // A prop's team is the player's (resolves home/away when matched).
    selectionTeam: leg.prop?.team ?? leg.selection!.team ?? null,
    line: leg.line ?? null,
    priceAmerican: leg.price,
  };
}

/** Validate structured input and insert a bet with its legs (unmatched). */
export function createBet(db: DbOrTx, input: BetInput): BetWithLegs {
  const parsed = betInputSchema.parse(input);
  return db.transaction((tx) => {
    const bet = tx
      .insert(bets)
      .values({
        book: parsed.book,
        externalBetId: parsed.externalBetId ?? null,
        placedAt: parsed.placedAt
          ? new Date(parsed.placedAt).toISOString()
          : null,
        placedLive: parsed.placedLive,
        stakeCents: toCents(parsed.stake),
        betType: parsed.legs.length > 1 ? 'parlay' : 'single',
        priceAmerican: parsed.price,
        boostPct: parsed.boostPct ?? null,
        boostKind: parsed.boostKind ?? null,
        boostedPriceAmerican: parsed.boostedPrice ?? null,
        statedPayoutCents:
          parsed.statedPayout != null ? toCents(parsed.statedPayout) : null,
        bonusBet: parsed.bonusBet,
        feeCents: parsed.feeCents ?? null,
        tokenInfo: parsed.tokenInfo ?? null,
        notes: parsed.notes ?? null,
        origin: parsed.origin ?? null,
        recommendedAt: parsed.recommendedAt
          ? new Date(parsed.recommendedAt).toISOString()
          : null,
      })
      .returning()
      .get();

    const legRows = parsed.legs.map((leg, i) =>
      tx
        .insert(legs)
        .values({
          betId: bet.id,
          legIndex: i,
          recommendedPrice: leg.recommendedPrice ?? null,
          ...legColumns(leg),
        })
        .returning()
        .get()
    );
    for (const promoId of parsed.promoIds ?? [])
      linkPromoBets(tx, promoId, [bet.id]);
    return { bet, legs: legRows };
  });
}

/** MCP add_bet's input: a Pick6 entry (type pickem) or a sportsbook bet. */
export function addBet(
  db: DbOrTx,
  { type, picks, minPayout, ...rest }: z.output<typeof addBetInputSchema>
): BetWithLegs {
  if (type === 'pickem')
    return createPickem(db, {
      ...rest,
      type,
      picks,
      minPayout,
    } as PickemInput);
  if (picks || minPayout != null)
    throw new Error('picks and minPayout are for type "pickem"');
  return createBet(db, rest as BetInput);
}

/** A validated pick's leg columns: an over/under player prop with no price. */
export function pickColumns(p: ParsedPick) {
  const [a, b] = p.participants;
  return {
    sport: p.sport,
    eventDate: p.eventDate,
    eventLabel: p.eventLabel ?? `${a} v ${b}`,
    participantA: a,
    participantB: b,
    market: 'player_prop' as const,
    propType: p.stat,
    playerName: p.player,
    selectionKind: p.side === 'more' ? ('over' as const) : ('under' as const),
    selectionTeam: p.team,
    line: p.line,
    priceAmerican: 0,
    pregameP: p.pregameP,
    multiplier: p.multiplier,
    gimme: p.gimme,
  };
}

/** Validate a Pick6 entry and insert it with its picks (unmatched legs). */
export function createPickem(db: DbOrTx, input: PickemInput): BetWithLegs {
  const parsed = pickemInputSchema.parse(input);
  return db.transaction((tx) => {
    const bet = tx
      .insert(bets)
      .values({
        book: parsed.book,
        externalBetId: parsed.externalBetId ?? null,
        placedAt: parsed.placedAt
          ? new Date(parsed.placedAt).toISOString()
          : null,
        placedLive: parsed.placedLive,
        stakeCents: toCents(parsed.stake),
        betType: 'pickem',
        priceAmerican: 0,
        boostPct: parsed.boostPct ?? null,
        boostKind: parsed.boostPct != null ? 'winnings_boost' : null,
        statedPayoutCents: toCents(parsed.minPayout),
        bonusBet: parsed.bonusBet,
        feeCents: parsed.feeCents ?? null,
        tokenInfo: parsed.tokenInfo ?? null,
        notes: parsed.notes ?? null,
        origin: parsed.origin ?? null,
        recommendedAt: parsed.recommendedAt
          ? new Date(parsed.recommendedAt).toISOString()
          : null,
      })
      .returning()
      .get();
    const legRows = parsed.picks.map((p, i) =>
      tx
        .insert(legs)
        .values({ betId: bet.id, legIndex: i, ...pickColumns(p) })
        .returning()
        .get()
    );
    for (const promoId of parsed.promoIds ?? [])
      linkPromoBets(tx, promoId, [bet.id]);
    return { bet, legs: legRows };
  });
}

export function getBet(db: DbOrTx, id: number): BetWithLegs | undefined {
  const bet = db.select().from(bets).where(eq(bets.id, id)).get();
  if (!bet) return undefined;
  const legRows = db
    .select()
    .from(legs)
    .where(eq(legs.betId, id))
    .orderBy(asc(legs.legIndex))
    .all();
  return { bet, legs: legRows };
}

/** Bets, optionally by status and origin ("untagged" = no origin). */
export function listBets(
  db: DbOrTx,
  status?: BetStatus,
  origin?: OriginFilter
): BetWithLegs[] {
  const betRows = db
    .select()
    .from(bets)
    .where(
      and(
        status ? eq(bets.status, status) : undefined,
        origin === UNTAGGED
          ? isNull(bets.origin)
          : origin
            ? eq(bets.origin, origin)
            : undefined
      )
    )
    .orderBy(asc(bets.id))
    .all();
  if (betRows.length === 0) return [];
  const legRows = db
    .select()
    .from(legs)
    .where(
      inArray(
        legs.betId,
        betRows.map((b) => b.id)
      )
    )
    .orderBy(asc(legs.betId), asc(legs.legIndex))
    .all();
  return betRows.map((bet) => ({
    bet,
    legs: legRows.filter((l) => l.betId === bet.id),
  }));
}

export function countBets(db: DbOrTx): number {
  return db.select({ n: count() }).from(bets).get()?.n ?? 0;
}

/** Bet-level fields editable after creation (dollars at this edge). */
export interface BetUpdate {
  book?: string;
  externalBetId?: string | null;
  placedAt?: string | null;
  placedLive?: boolean;
  stake?: number;
  price?: number;
  boostPct?: number | null;
  boostKind?: BetRow['boostKind'];
  boostedPrice?: number | null;
  statedPayout?: number | null;
  /** Pickem: the minimum payout before any boost (dollars). */
  minPayout?: number;
  /** Pickem: what a won entry paid (dollars); null clears. */
  actualPayout?: number | null;
  bonusBet?: boolean;
  /** Per-wager fee in cents; null clears. */
  feeCents?: number | null;
  tokenInfo?: string | null;
  notes?: string | null;
  /** recommended | own; null = untagged. */
  origin?: BetOrigin | null;
  /** When Claude recommended it (any ISO offset; null clears). */
  recommendedAt?: string | null;
  /** Correct when a settled bet settled (any ISO offset; null clears). */
  settledAt?: string | null;
}

export function updateBet(
  db: DbOrTx,
  id: number,
  u: BetUpdate
): BetWithLegs | undefined {
  const set: Partial<typeof bets.$inferInsert> = {};
  const current = db.select().from(bets).where(eq(bets.id, id)).get();
  if (!current) return undefined;
  if (isPickem(current)) {
    if (
      u.price !== undefined ||
      u.boostedPrice !== undefined ||
      u.statedPayout !== undefined
    )
      throw new Error(
        'A pickem entry has no price, boostedPrice or statedPayout: use minPayout, boostPct and actualPayout'
      );
    if (u.boostKind != null && u.boostKind !== 'winnings_boost')
      throw new Error('A pickem entry takes boostKind winnings_boost only');
    if (u.actualPayout != null && current.status !== 'won')
      throw new Error(
        `Bet ${id} is ${current.status}: actualPayout is for a won entry (settle_bet won with actualPayout)`
      );
    // The kind follows the percent.
    if (u.boostPct !== undefined)
      set.boostKind = u.boostPct == null ? null : 'winnings_boost';
  } else {
    if (u.minPayout !== undefined || u.actualPayout !== undefined)
      throw new Error(
        'minPayout and actualPayout are for pickem entries (use statedPayout)'
      );
    if (u.boostKind === 'winnings_boost')
      throw new Error('winnings_boost is for pickem entries only');
  }
  if (u.minPayout !== undefined) set.statedPayoutCents = toCents(u.minPayout);
  if (u.actualPayout !== undefined)
    set.actualPayoutCents =
      u.actualPayout == null ? null : toCents(u.actualPayout);
  if (u.book !== undefined) set.book = u.book;
  if (u.externalBetId !== undefined) set.externalBetId = u.externalBetId;
  if (u.placedAt !== undefined)
    set.placedAt = u.placedAt ? new Date(u.placedAt).toISOString() : null;
  if (u.placedLive !== undefined) set.placedLive = u.placedLive;
  if (u.stake !== undefined) set.stakeCents = toCents(u.stake);
  if (u.price !== undefined) set.priceAmerican = u.price;
  if (u.boostPct !== undefined) set.boostPct = u.boostPct;
  if (u.boostKind !== undefined && !isPickem(current))
    set.boostKind = u.boostKind;
  if (u.boostedPrice !== undefined) set.boostedPriceAmerican = u.boostedPrice;
  if (u.statedPayout !== undefined)
    set.statedPayoutCents =
      u.statedPayout == null ? null : toCents(u.statedPayout);
  if (u.bonusBet !== undefined) set.bonusBet = u.bonusBet;
  if (u.feeCents !== undefined) set.feeCents = u.feeCents;
  if (u.tokenInfo !== undefined) set.tokenInfo = u.tokenInfo;
  if (u.notes !== undefined) set.notes = u.notes;
  if (u.origin !== undefined) set.origin = u.origin;
  if (u.recommendedAt !== undefined)
    set.recommendedAt = u.recommendedAt
      ? new Date(u.recommendedAt).toISOString()
      : null;
  if (u.settledAt !== undefined) {
    const bet = db.select().from(bets).where(eq(bets.id, id)).get();
    if (bet?.status === 'open' && u.settledAt)
      throw new Error(`Bet ${id} is open; settle it before setting settledAt`);
    set.settledAt = u.settledAt ? new Date(u.settledAt).toISOString() : null;
  }
  if (Object.keys(set).length === 0) return getBet(db, id);
  if (u.placedLive !== undefined) {
    // Placement probabilities depend on it (prior vs entered price): redo.
    // A live bet has no close, so its close is re-resolved too.
    db.update(legs)
      .set({ pWinPlacement: null, pPushPlacement: null, closeJson: null })
      .where(eq(legs.betId, id))
      .run();
  }
  const updated = db
    .update(bets)
    .set({ ...set, updatedAt: new Date().toISOString() })
    .where(eq(bets.id, id))
    .returning()
    .get();
  return updated ? getBet(db, id) : undefined;
}

/**
 * Record a result by hand (overrides what the legs say). A single bet's open
 * player prop, first field goal type or future leg takes the same result
 * (they may have no box score or plays to settle from; a future has no game
 * at all), so recomputes keep it. A pickem entry can take what it actually
 * paid (dollars) when won; entering it on an entry already won keeps the
 * settle time.
 */
export function settleBet(
  db: DbOrTx,
  id: number,
  result: Exclude<BetStatus, 'open'> | 'open',
  actualPayout?: number
): BetWithLegs | undefined {
  const now = new Date().toISOString();
  return db.transaction((tx) => {
    const before = tx.select().from(bets).where(eq(bets.id, id)).get();
    if (!before) return undefined;
    const pickem = isPickem(before);
    if (actualPayout != null && !(pickem && result === 'won'))
      throw new Error(
        pickem
          ? 'actualPayout goes with result won'
          : 'actualPayout is for pickem entries (update_bet statedPayout otherwise)'
      );
    const settledAt =
      result === 'open'
        ? null
        : pickem && before.status === result && before.settledAt
          ? before.settledAt
          : now;
    const updated = tx
      .update(bets)
      .set({
        status: result,
        settledAt,
        ...(pickem
          ? {
              actualPayoutCents:
                actualPayout != null
                  ? toCents(actualPayout)
                  : result === 'won'
                    ? before.actualPayoutCents
                    : null,
            }
          : {}),
        updatedAt: now,
      })
      .where(eq(bets.id, id))
      .returning()
      .get();
    if (!updated) return undefined;
    if (updated.betType === 'single' && result !== 'open') {
      const prop = tx
        .select()
        .from(legs)
        .where(
          and(
            eq(legs.betId, id),
            inArray(legs.market, ['player_prop', 'first_fg_type', 'future'])
          )
        )
        .get();
      if (prop?.status === 'open') settleLegRow(tx, prop, result, now);
    }
    return getBet(tx, id);
  });
}

/** A leg settled by hand: certain outcome, calibration outcome stamped. */
function settleLegRow(
  tx: DbOrTx,
  leg: LegRow,
  result: Exclude<BetStatus, 'open'>,
  now: string
) {
  tx.update(legs)
    .set({
      status: result,
      pWin: result === 'won' ? 1 : 0,
      pPush: result === 'push' || result === 'void' ? 1 : 0,
      model: 'manual',
      evaluatedAt: now,
      updatedAt: now,
    })
    .where(eq(legs.id, leg.id))
    .run();
  tx.update(predictionSnapshots)
    .set({ outcome: result === 'won' ? 1 : result === 'lost' ? 0 : null })
    .where(eq(predictionSnapshots.legId, leg.id))
    .run();
}

/**
 * Settle one leg by hand (e.g. a player prop with no box score), then
 * re-derive the bet's status from its legs; "open" reopens the leg for the
 * tracker. Returns the bet.
 */
export function settleLeg(
  db: DbOrTx,
  legId: number,
  result: Exclude<BetStatus, 'open'> | 'open'
): BetWithLegs {
  const now = new Date().toISOString();
  return db.transaction((tx) => {
    const leg = tx.select().from(legs).where(eq(legs.id, legId)).get();
    if (!leg) throw new Error(`Leg ${legId} not found`);
    if (result === 'open') {
      tx.update(legs)
        .set({ status: 'open', model: null, evaluatedAt: null, updatedAt: now })
        .where(eq(legs.id, legId))
        .run();
    } else {
      settleLegRow(tx, leg, result, now);
    }
    const bet = tx.select().from(bets).where(eq(bets.id, leg.betId)).get()!;
    const status = statusFromLegs(
      bet.betType,
      tx
        .select({ status: legs.status })
        .from(legs)
        .where(eq(legs.betId, leg.betId))
        .all()
    );
    if (status !== bet.status)
      tx.update(bets)
        .set({
          status,
          settledAt: status === 'open' ? null : now,
          updatedAt: now,
        })
        .where(eq(bets.id, bet.id))
        .run();
    return getBet(tx, leg.betId)!;
  });
}

/** Delete a bet with its legs and snapshots. Returns whether it existed. */
export function removeBet(db: DbOrTx, id: number): boolean {
  return (
    db.delete(bets).where(eq(bets.id, id)).returning({ id: bets.id }).all()
      .length > 0
  );
}

/** Editable leg fields (American odds; line from the selection's side). */
export interface LegUpdate {
  price?: number;
  line?: number | null;
  /** Player props and Pick6 picks: the player's name as the box score has it. */
  player?: string;
  selection?: { kind: LegRow['selectionKind']; team?: string };
  /** The price when recommended (American); null clears. */
  recommendedPrice?: number | null;
  /** Pickem picks only. */
  pregameP?: number;
  multiplier?: number;
  gimme?: boolean;
}

/** The home/away teams of a leg's matched event or series, as stored. */
function matchedTeams(db: DbOrTx, leg: LegRow) {
  const row = leg.eventId
    ? db.select().from(events).where(eq(events.id, leg.eventId)).get()
    : leg.seriesId
      ? db.select().from(series).where(eq(series.id, leg.seriesId)).get()
      : undefined;
  return row
    ? {
        home: { name: row.homeName, abbr: row.homeAbbr },
        away: { name: row.awayName, abbr: row.awayAbbr },
      }
    : null;
}

/**
 * Edit a leg's price, line or selection, re-validated like a new leg. A
 * single bet's price follows its leg. Changing the selection or line drops
 * the leg's calibration snapshots (they predicted a different outcome).
 * Callers recompute the bet afterwards (Tracker.recomputeBet).
 */
export function updateLeg(db: DbOrTx, legId: number, u: LegUpdate): LegRow {
  const leg = db.select().from(legs).where(eq(legs.id, legId)).get();
  if (!leg) throw new Error(`Leg ${legId} not found`);
  if (leg.pregameP != null) return updatePick(db, leg, u);
  if (u.pregameP != null || u.multiplier != null || u.gimme != null)
    throw new Error('pregameP, multiplier and gimme are for pickem picks');
  const isProp = leg.market === 'player_prop';
  if (u.player != null && !isProp)
    throw new Error('player is for player props and pickem picks');
  if (leg.market === 'future') return updateFutureLeg(db, leg, u);
  const selection = u.selection
    ? // A prop's selectionTeam is the player's team, not a pick.
      isProp
      ? { kind: u.selection.kind }
      : u.selection
    : {
        kind: leg.selectionKind,
        ...(leg.selectionTeam && !isProp ? { team: leg.selectionTeam } : {}),
      };
  const parsed = legInputSchema.parse({
    sport: leg.sport,
    eventDate: leg.eventDate,
    participants: [leg.participantA, leg.participantB],
    market: leg.market,
    ...(isProp
      ? {
          prop: {
            type: leg.propType,
            player: u.player ?? leg.playerName,
            team: leg.selectionTeam,
          },
        }
      : {}),
    selection,
    ...((u.line !== undefined ? u.line : leg.line) != null
      ? { line: u.line !== undefined ? u.line : leg.line }
      : {}),
    price: u.price ?? leg.priceAmerican,
    recommendedPrice:
      u.recommendedPrice !== undefined
        ? u.recommendedPrice
        : leg.recommendedPrice,
  });
  const parsedSelection = parsed.selection!;
  const newTeam = isProp ? leg.selectionTeam : (parsedSelection.team ?? null);
  const selectionChanged =
    parsedSelection.kind !== leg.selectionKind || newTeam !== leg.selectionTeam;
  // Home/away of a team pick: the team's name against the matched event's
  // (or series') own home/away, re-derived on every edit so a wrong stored
  // side is fixed by restating the selection; else the other side when it
  // switched teams; re-match when the side can't be known.
  let side = leg.side;
  let matchStatus = leg.matchStatus;
  const matched = matchedTeams(db, leg);
  const byName =
    matched && newTeam ? sideOfTeam(newTeam, matched.home, matched.away) : null;
  if (
    !resolvesSide({ market: leg.market, selectionKind: parsedSelection.kind })
  )
    side = null;
  else if (byName) side = byName;
  else if (!isProp && newTeam !== leg.selectionTeam) {
    if (leg.side) side = leg.side === 'home' ? 'away' : 'home';
    else if (leg.eventId || leg.seriesId) matchStatus = 'unmatched';
  }
  const marketChanged =
    selectionChanged ||
    (parsed.prop?.player ?? null) !== leg.playerName ||
    side !== leg.side ||
    parsed.line !== (leg.line ?? undefined);
  return db.transaction((tx) => {
    const updated = tx
      .update(legs)
      .set({
        priceAmerican: parsed.price,
        recommendedPrice: parsed.recommendedPrice ?? null,
        line: parsed.line ?? null,
        playerName: parsed.prop?.player ?? null,
        selectionKind: parsedSelection.kind,
        selectionTeam: newTeam,
        side,
        matchStatus,
        // A close priced a different market: re-resolve it (missed if started).
        ...(marketChanged ? { closeJson: null } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(legs.id, legId))
      .returning()
      .get();
    if (marketChanged) {
      tx.delete(predictionSnapshots)
        .where(eq(predictionSnapshots.legId, legId))
        .run();
    }
    const bet = tx.select().from(bets).where(eq(bets.id, leg.betId)).get()!;
    if (bet.betType === 'single' && bet.priceAmerican !== parsed.price) {
      tx.update(bets)
        .set({ priceAmerican: parsed.price })
        .where(eq(bets.id, bet.id))
        .run();
    }
    return updated;
  });
}

/**
 * A Pick6 pick's line, side (selection over = More, under = Less), pregame P,
 * multiplier or Gimme flag, re-validated like a new pick. A changed line or
 * side drops its calibration snapshots.
 */
function updatePick(db: DbOrTx, leg: LegRow, u: LegUpdate): LegRow {
  if (u.price !== undefined || u.recommendedPrice != null)
    throw new Error('A pickem pick has no price: use pregameP');
  const kind = u.selection?.kind ?? leg.selectionKind;
  if (kind !== 'over' && kind !== 'under')
    throw new Error('A pickem pick is over (More) or under (Less)');
  const parsed = pickInputSchema.parse({
    sport: leg.sport,
    eventDate: leg.eventDate,
    participants: [leg.participantA, leg.participantB],
    eventLabel: leg.eventLabel,
    player: u.player ?? leg.playerName,
    team: leg.selectionTeam,
    stat: leg.propType,
    line: u.line !== undefined ? u.line : leg.line,
    side: kind === 'over' ? 'more' : 'less',
    multiplier: u.multiplier ?? leg.multiplier ?? 1,
    pregameP: u.pregameP ?? leg.pregameP,
    gimme: u.gimme ?? !!leg.gimme,
  });
  const cols = pickColumns(parsed);
  return db.transaction((tx) => {
    if (
      cols.line !== leg.line ||
      cols.playerName !== leg.playerName ||
      cols.selectionKind !== leg.selectionKind
    )
      tx.delete(predictionSnapshots)
        .where(eq(predictionSnapshots.legId, leg.id))
        .run();
    return tx
      .update(legs)
      .set({ ...cols, updatedAt: new Date().toISOString() })
      .where(eq(legs.id, leg.id))
      .returning()
      .get();
  });
}

/**
 * A future's price (and recommended price) only: it has no line, and its
 * pick is restated with update_leg selection.team (the pick's text).
 */
function updateFutureLeg(db: DbOrTx, leg: LegRow, u: LegUpdate): LegRow {
  if (u.line != null) throw new Error('A future takes no line');
  const pick = u.selection?.team ?? leg.selectionTeam!;
  const parsed = legInputSchema.parse({
    sport: leg.sport,
    market: 'future',
    eventLabel: leg.eventLabel,
    future: {
      description: leg.eventLabel,
      selection: pick,
      settlesOn: leg.eventDate,
    },
    price: u.price ?? leg.priceAmerican,
    recommendedPrice:
      u.recommendedPrice !== undefined
        ? u.recommendedPrice
        : leg.recommendedPrice,
  });
  return db.transaction((tx) => {
    const updated = tx
      .update(legs)
      .set({
        priceAmerican: parsed.price,
        recommendedPrice: parsed.recommendedPrice ?? null,
        selectionTeam: pick,
        participantA: pick,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(legs.id, leg.id))
      .returning()
      .get();
    const bet = tx.select().from(bets).where(eq(bets.id, leg.betId)).get()!;
    if (bet.betType === 'single' && bet.priceAmerican !== parsed.price)
      tx.update(bets)
        .set({ priceAmerican: parsed.price })
        .where(eq(bets.id, bet.id))
        .run();
    return updated;
  });
}
