import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Db, DbOrTx } from '../db/client.js';
import { events, legs, series, type LegRow } from '../db/schema.js';
import {
  isSeriesMarket,
  resolvesSide,
  type Side,
  type Sport,
} from '../domain/types.js';
import type { SeriesListing } from '../gamestate/espnSeries.js';
import type { Providers } from '../gamestate/registry.js';
import type { ProviderEvent } from '../gamestate/types.js';
import { recordLines } from '../tracker/lines.js';
import {
  isSwapped,
  reorientEvent,
  sideOfTeam,
  type Team,
} from '../tracker/orientation.js';
import { matchEvent, type Candidate } from './match.js';

/**
 * What we store/return per candidate so a later confirm needs no refetch.
 * Series legs: eventId is the series id and `series` replaces `event`.
 */
export interface StoredCandidate {
  eventId: string;
  label: string;
  startTime: string;
  score: number;
  sides: [Side, Side];
  event?: ProviderEvent;
  series?: SeriesListing;
}

export interface LegMatchOutcome {
  legId: number;
  betId: number;
  eventLabel: string;
  status: LegRow['matchStatus'];
  eventId: string | null;
  /** Series legs: the series matched. */
  seriesId?: string | null;
  side: Side | null;
  candidates: Omit<StoredCandidate, 'event' | 'series'>[];
}

const eventLabel = (e: ProviderEvent) =>
  e.sport === 'mma'
    ? `${e.home.name} v ${e.away.name}`
    : `${e.away.name} @ ${e.home.name}`;

/**
 * Insert or refresh an event row from a provider listing. A listing that
 * swaps the stored home/away re-orients the event (and its legs) first.
 */
export function upsertEvent(db: DbOrTx, e: ProviderEvent): void {
  const now = new Date().toISOString();
  const stored = db.select().from(events).where(eq(events.id, e.id)).get();
  if (stored && isSwapped(stored, e.home, e.away)) {
    const r = reorientEvent(db, e.id, e);
    if (r) console.warn(`reoriented ${r.eventId}: ${r.from} -> ${r.to}`);
  }
  const tagged = e.pregameLines && {
    ...e.pregameLines,
    homeName: e.home.name,
    awayName: e.away.name,
  };
  const lines =
    e.status === 'pre' && tagged
      ? {
          providerLinesJson: JSON.stringify(tagged),
          providerLinesAt: now,
        }
      : {};
  db.insert(events)
    .values({
      id: e.id,
      sport: e.sport,
      provider: e.provider,
      providerEventId: e.providerEventId,
      league: e.league,
      startTime: e.startTime,
      homeName: e.home.name,
      awayName: e.away.name,
      homeAbbr: e.home.abbr,
      awayAbbr: e.away.abbr,
      status: e.status,
      ...lines,
    })
    .onConflictDoUpdate({
      target: events.id,
      set: {
        league: e.league,
        startTime: e.startTime,
        homeName: e.home.name,
        awayName: e.away.name,
        homeAbbr: e.home.abbr,
        awayAbbr: e.away.abbr,
        ...lines,
        updatedAt: now,
      },
    })
    .run();
  if (e.status === 'pre' && tagged) {
    recordLines(db, e.id, 'espn', tagged, now);
  }
}

/** Insert or refresh a series row from a listing. */
export function upsertSeries(db: DbOrTx, s: SeriesListing): void {
  const now = new Date().toISOString();
  const row = {
    sport: s.sport,
    season: s.season,
    title: s.title,
    bestOf: s.bestOf,
    homeTeamId: s.home.id,
    awayTeamId: s.away.id,
    homeName: s.home.name,
    awayName: s.away.name,
    homeAbbr: s.home.abbr,
    awayAbbr: s.away.abbr,
    startTime: s.startTime,
  };
  db.insert(series)
    .values({ id: s.id, ...row })
    .onConflictDoUpdate({ target: series.id, set: { ...row, updatedAt: now } })
    .run();
}

const seriesLabel = (s: SeriesListing) =>
  `${s.away.name} v ${s.home.name}${s.title ? ` (${s.title})` : ''}`;

/**
 * Home/away of the backed team (a player prop's: the player's team): the
 * team's name against the event's own home/away competitors, never the
 * order the leg's participants were written in ("UConn @ Duke" promo text
 * for a game ESPN lists as Duke @ UConn). Falls back to which side each
 * participant matched when the name alone is not conclusive.
 */
export function selectionSide(
  leg: Pick<
    LegRow,
    | 'selectionKind'
    | 'market'
    | 'selectionTeam'
    | 'participantA'
    | 'participantB'
  >,
  teams: { home: Team; away: Team } | null,
  sides?: [Side, Side]
): Side | null {
  if (!resolvesSide(leg)) return null;
  if (!leg.selectionTeam) return null;
  const byName = teams
    ? sideOfTeam(leg.selectionTeam, teams.home, teams.away)
    : null;
  if (byName) return byName;
  if (!sides) return null;
  if (leg.selectionTeam === leg.participantA) return sides[0];
  if (leg.selectionTeam === leg.participantB) return sides[1];
  return null;
}

function toStored(c: Candidate): StoredCandidate {
  return {
    eventId: c.event.id,
    label: eventLabel(c.event),
    startTime: c.event.startTime,
    score: Math.round(c.score * 100) / 100,
    sides: c.sides,
    event: c.event,
  };
}

function outcome(leg: LegRow, stored: StoredCandidate[] = []): LegMatchOutcome {
  return {
    legId: leg.id,
    betId: leg.betId,
    eventLabel: leg.eventLabel,
    status: leg.matchStatus,
    eventId: leg.eventId,
    ...(leg.seriesId ? { seriesId: leg.seriesId } : {}),
    side: leg.side,
    candidates: stored.map(({ event: _e, series: _s, ...rest }) => rest),
  };
}

/** An event's home/away as stored, for deriving a leg's side. */
export function storedTeams(
  db: DbOrTx,
  eventId: string
): { home: Team; away: Team } | null {
  const e = db.select().from(events).where(eq(events.id, eventId)).get();
  return e
    ? {
        home: { name: e.homeName, abbr: e.homeAbbr },
        away: { name: e.awayName, abbr: e.awayAbbr },
      }
    : null;
}

function applyMatch(db: DbOrTx, leg: LegRow, c: StoredCandidate): LegRow {
  if (c.series) {
    upsertSeries(db, c.series);
    return db
      .update(legs)
      .set({
        seriesId: c.series.id,
        side: selectionSide(leg, c.series, c.sides),
        matchStatus: 'matched',
        matchCandidatesJson: null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(legs.id, leg.id))
      .returning()
      .get();
  }
  upsertEvent(db, c.event!);
  return db
    .update(legs)
    .set({
      eventId: c.eventId,
      // The event row as stored (upsertEvent may have re-oriented it).
      side: selectionSide(leg, storedTeams(db, c.eventId), c.sides),
      matchStatus: 'matched',
      matchCandidatesJson: null,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(legs.id, leg.id))
    .returning()
    .get();
}

/**
 * Match unmatched legs (optionally only `legIds`) to provider events. Exactly
 * one confident match is applied; otherwise candidates are stored on the leg
 * and returned for confirmation.
 */
export async function matchLegs(
  db: Db,
  providers: Providers,
  legIds?: number[]
): Promise<LegMatchOutcome[]> {
  const pending = db
    .select()
    .from(legs)
    .where(
      and(
        ne(legs.matchStatus, 'matched'),
        // Futures have no event to match.
        ne(legs.market, 'future'),
        legIds ? inArray(legs.id, legIds) : undefined
      )
    )
    .all();

  // One listing per sport/date for the whole batch.
  const listings = new Map<string, Promise<ProviderEvent[]>>();
  const list = (sport: Sport, date: string) => {
    const key = `${sport}|${date}`;
    if (!listings.has(key)) {
      listings.set(key, providers.forSport(sport).listEvents(sport, date));
    }
    return listings.get(key)!;
  };

  const results: LegMatchOutcome[] = [];
  for (const leg of pending) {
    if (isSeriesMarket(leg.market)) {
      results.push(await matchSeriesLeg(db, providers, leg));
      continue;
    }
    const listed = await list(leg.sport, leg.eventDate);
    const r = matchEvent([leg.participantA, leg.participantB], listed);
    if (r.status === 'matched') {
      results.push(outcome(applyMatch(db, leg, toStored(r.candidate))));
      continue;
    }
    const stored = r.candidates.map(toStored);
    const updated = db
      .update(legs)
      .set({
        matchStatus:
          r.status === 'needs_confirmation'
            ? 'needs_confirmation'
            : 'unmatched',
        matchCandidatesJson: stored.length ? JSON.stringify(stored) : null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(legs.id, leg.id))
      .returning()
      .get();
    results.push(outcome(updated, stored));
  }
  return results;
}

/** Match a series-market leg to a playoff series. */
async function matchSeriesLeg(
  db: Db,
  providers: Providers,
  leg: LegRow
): Promise<LegMatchOutcome> {
  const r = await providers.series.findSeries(
    leg.sport,
    [leg.participantA, leg.participantB],
    leg.eventDate
  );
  const stored = (
    c: { series: SeriesListing; sides: [Side, Side]; score: number },
    score = c.score
  ): StoredCandidate => ({
    eventId: c.series.id,
    label: seriesLabel(c.series),
    startTime: c.series.startTime,
    score: Math.round(score * 100) / 100,
    sides: c.sides,
    series: c.series,
  });
  if (r.status === 'matched')
    return outcome(applyMatch(db, leg, stored({ ...r, score: 1 })));
  const cands = r.status === 'needs_confirmation' ? r.candidates : [];
  const list = cands.map((c) => stored(c));
  const updated = db
    .update(legs)
    .set({
      matchStatus: list.length ? 'needs_confirmation' : 'unmatched',
      matchCandidatesJson: list.length ? JSON.stringify(list) : null,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(legs.id, leg.id))
    .returning()
    .get();
  return outcome(updated, list);
}

/** Confirm one of a leg's stored candidates. */
export function confirmLegMatch(
  db: Db,
  legId: number,
  eventId: string
): LegMatchOutcome {
  const leg = db.select().from(legs).where(eq(legs.id, legId)).get();
  if (!leg) throw new Error(`Leg ${legId} not found`);
  const stored: StoredCandidate[] = leg.matchCandidatesJson
    ? JSON.parse(leg.matchCandidatesJson)
    : [];
  const c = stored.find((s) => s.eventId === eventId);
  if (!c) {
    throw new Error(
      `Event ${eventId} is not a candidate for leg ${legId}; candidates: ${
        stored.map((s) => s.eventId).join(', ') || 'none'
      }`
    );
  }
  return db.transaction((tx) => outcome(applyMatch(tx, leg, c)));
}
