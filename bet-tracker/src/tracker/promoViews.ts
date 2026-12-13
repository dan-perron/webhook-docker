import { asc, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { listPromos, promoBetIds, type PromoFilter } from '../db/promos.js';
import { bets, legs, type PromoRow } from '../db/schema.js';
import { selectionLabel } from './views.js';

// Read model for promos (MCP and web). Money in dollars, odds American,
// times ISO (UTC).

/** An open promo is "expiring soon" with less than this many hours left. */
export const EXPIRING_SOON_HOURS = 6;

export interface PromoBetRef {
  id: number;
  label: string;
  status: string;
}

export interface PromoView {
  id: number;
  book: string;
  name: string;
  externalId: string | null;
  kind: PromoRow['kind'];
  boostPct: number | null;
  /** Bonus bet face value, dollars. */
  bonusAmount: number | null;
  betType: PromoRow['betType'];
  minLegs: number | null;
  sport: string | null;
  eventScope: string | null;
  minOdds: number | null;
  maxOdds: number | null;
  /** Dollars. */
  maxStake: number | null;
  feeCents: number | null;
  expiresAt: string | null;
  expiryNote: string | null;
  /** Hours until expiresAt (1 decimal; negative = past); null = no expiry. */
  hoursLeft: number | null;
  /** Open with under EXPIRING_SOON_HOURS left. */
  expiringSoon: boolean;
  status: PromoRow['status'];
  bets: PromoBetRef[];
  terms: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

const dollars = (cents: number | null) => (cents == null ? null : cents / 100);

/** Short labels for bets: the selection (singles) or "N-leg parlay". */
function betRefs(db: Db, ids: number[]): Map<number, PromoBetRef> {
  if (!ids.length) return new Map();
  const betRows = db.select().from(bets).where(inArray(bets.id, ids)).all();
  const legRows = db
    .select()
    .from(legs)
    .where(inArray(legs.betId, ids))
    .orderBy(asc(legs.legIndex))
    .all();
  return new Map(
    betRows.map((b) => {
      const own = legRows.filter((l) => l.betId === b.id);
      return [
        b.id,
        {
          id: b.id,
          label:
            own.length === 1
              ? selectionLabel(own[0]!)
              : `${own.length}-leg parlay`,
          status: b.status,
        },
      ];
    })
  );
}

export function promoViews(
  db: Db,
  rows: PromoRow[],
  now: Date = new Date()
): PromoView[] {
  const links = promoBetIds(
    db,
    rows.map((p) => p.id)
  );
  const refs = betRefs(db, [...new Set([...links.values()].flat())]);
  return rows.map((p) => {
    const hoursLeft =
      p.expiresAt == null
        ? null
        : Math.round((Date.parse(p.expiresAt) - now.getTime()) / 360_000) / 10;
    return {
      id: p.id,
      book: p.book,
      name: p.name,
      externalId: p.externalId,
      kind: p.kind,
      boostPct: p.boostPct,
      bonusAmount: dollars(p.bonusAmountCents),
      betType: p.betType,
      minLegs: p.minLegs,
      sport: p.sport,
      eventScope: p.eventScope,
      minOdds: p.minOdds,
      maxOdds: p.maxOdds,
      maxStake: dollars(p.maxStakeCents),
      feeCents: p.feeCents,
      expiresAt: p.expiresAt,
      expiryNote: p.expiryNote,
      hoursLeft,
      expiringSoon:
        p.status === 'open' &&
        hoursLeft != null &&
        hoursLeft < EXPIRING_SOON_HOURS,
      status: p.status,
      bets: (links.get(p.id) ?? []).map((id) => refs.get(id)!),
      terms: p.terms,
      notes: p.notes,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      resolvedAt: p.resolvedAt,
    };
  });
}

/** listPromos (with its expiry sweep) as views. */
export function promoList(
  db: Db,
  f: PromoFilter = {},
  now: Date = new Date()
): PromoView[] {
  return promoViews(db, listPromos(db, f, now), now);
}
