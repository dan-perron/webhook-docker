import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  lt,
  notExists,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import {
  PROMO_BET_TYPES,
  PROMO_KINDS,
  PROMO_STATUSES,
  type PromoStatus,
} from '../domain/types.js';
import type { DbOrTx } from './client.js';
import { bets, promoBets, promos, type PromoRow } from './schema.js';
import { toCents } from './bets.js';

// Sportsbook promos (boost tokens, bonus bets, early wins...). Units at this
// edge: dollars and American odds; cents in the DB. Times are ISO 8601 with
// an offset in, UTC ISO stored.

const american = z
  .number()
  .int()
  .refine(
    (n) => n <= -100 || n >= 100,
    'American odds must be <= -100 or >= +100'
  );
const dollars = z.number().positive().multipleOf(0.01);
const when = z.iso.datetime({ offset: true });

/** Every editable promo field; add_promo requires book, name and kind. */
export const promoFieldsSchema = z.object({
  book: z
    .string()
    .min(1)
    .describe('FanDuel | DraftKings | Caesars | any other book name'),
  name: z.string().min(1).describe('e.g. "30% NFL 3+ leg parlay"'),
  externalId: z
    .string()
    .min(1)
    .nullable()
    .describe('The book\'s promo id, e.g. DraftKings "JG036V"'),
  kind: z.enum(PROMO_KINDS),
  boostPct: z
    .number()
    .positive()
    .nullable()
    .describe('Profit/odds boost in percent, e.g. 30'),
  bonusAmount: dollars.nullable().describe('Bonus bet face value, dollars'),
  betType: z
    .enum(PROMO_BET_TYPES)
    .describe('any | straight | parlay | sgp (same-game parlay)'),
  minLegs: z.number().int().positive().nullable(),
  sport: z
    .string()
    .min(1)
    .nullable()
    .describe('e.g. nfl, nba, soccer; null = any sport'),
  eventScope: z
    .string()
    .min(1)
    .nullable()
    .describe('Free text, e.g. "NFL games on 12/13"'),
  minOdds: american.nullable().describe('Minimum odds, American (e.g. 300)'),
  maxOdds: american.nullable().describe('Maximum odds, American'),
  maxStake: dollars.nullable().describe('Maximum stake, dollars'),
  feeCents: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe('Per-wager fee in cents (e.g. 25)'),
  expiresAt: when
    .nullable()
    .describe('ISO 8601 with offset; null = unknown/no expiry'),
  expiryNote: z
    .string()
    .min(1)
    .nullable()
    .describe('e.g. "Caesars dates are wrong — go by drawer badge"'),
  status: z.enum(PROMO_STATUSES),
  terms: z.string().min(1).nullable(),
  notes: z.string().min(1).nullable(),
});

export const promoInputSchema = promoFieldsSchema
  .partial()
  .required({ book: true, name: true, kind: true });
export type PromoInput = z.input<typeof promoInputSchema>;
export type PromoUpdate = Partial<z.input<typeof promoFieldsSchema>>;

const isoOrNull = (s: string | null | undefined) =>
  s ? new Date(s).toISOString() : null;
const centsOrNull = (d: number | null | undefined) =>
  d == null ? null : toCents(d);

/** The DB columns for a validated patch (only the keys present). */
function columns(u: PromoUpdate): Partial<typeof promos.$inferInsert> {
  const set: Partial<typeof promos.$inferInsert> = {};
  const copy = [
    'book',
    'name',
    'externalId',
    'kind',
    'boostPct',
    'betType',
    'minLegs',
    'sport',
    'eventScope',
    'minOdds',
    'maxOdds',
    'feeCents',
    'expiryNote',
    'status',
    'terms',
    'notes',
  ] as const;
  for (const k of copy)
    if (u[k] !== undefined) (set as Record<string, unknown>)[k] = u[k];
  if (u.bonusAmount !== undefined)
    set.bonusAmountCents = centsOrNull(u.bonusAmount);
  if (u.maxStake !== undefined) set.maxStakeCents = centsOrNull(u.maxStake);
  if (u.expiresAt !== undefined) set.expiresAt = isoOrNull(u.expiresAt);
  return set;
}

export function createPromo(
  db: DbOrTx,
  input: PromoInput,
  now: Date = new Date()
): PromoRow {
  const p = promoInputSchema.parse(input);
  const at = now.toISOString();
  const status = p.status ?? 'open';
  return db
    .insert(promos)
    .values({
      ...columns(p),
      book: p.book,
      name: p.name,
      kind: p.kind,
      status,
      resolvedAt: status === 'open' ? null : at,
      createdAt: at,
      updatedAt: at,
    })
    .returning()
    .get();
}

export function getPromo(db: DbOrTx, id: number): PromoRow | undefined {
  return db.select().from(promos).where(eq(promos.id, id)).get();
}

/** Bet ids linked to each promo. */
export function promoBetIds(
  db: DbOrTx,
  promoIds: number[]
): Map<number, number[]> {
  const out = new Map<number, number[]>(promoIds.map((id) => [id, []]));
  if (!promoIds.length) return out;
  const rows = db
    .select()
    .from(promoBets)
    .where(inArray(promoBets.promoId, promoIds))
    .orderBy(asc(promoBets.betId))
    .all();
  for (const r of rows) out.get(r.promoId)?.push(r.betId);
  return out;
}

/** Promo ids each bet uses. */
export function betPromoIds(
  db: DbOrTx,
  betIds: number[]
): Map<number, number[]> {
  const out = new Map<number, number[]>();
  if (!betIds.length) return out;
  const rows = db
    .select()
    .from(promoBets)
    .where(inArray(promoBets.betId, betIds))
    .orderBy(asc(promoBets.promoId))
    .all();
  for (const r of rows)
    out.set(r.betId, [...(out.get(r.betId) ?? []), r.promoId]);
  return out;
}

/**
 * Link bets to a promo (already-linked pairs are kept) and, unless
 * markUsed is false, set it used with resolvedAt now. Throws if the promo or
 * a bet doesn't exist; callers run it in a transaction.
 */
export function linkPromoBets(
  db: DbOrTx,
  promoId: number,
  betIds: number[],
  now: Date = new Date(),
  markUsed = true
) {
  if (!getPromo(db, promoId)) throw new Error(`Promo ${promoId} not found`);
  for (const betId of betIds) {
    if (!db.select({ id: bets.id }).from(bets).where(eq(bets.id, betId)).get())
      throw new Error(`Bet ${betId} not found`);
    db.insert(promoBets).values({ promoId, betId }).onConflictDoNothing().run();
  }
  if (markUsed && betIds.length) {
    const at = now.toISOString();
    db.update(promos)
      .set({ status: 'used', resolvedAt: at, updatedAt: at })
      .where(eq(promos.id, promoId))
      .run();
  }
}

/**
 * Patch a promo. Status changes stamp resolvedAt (cleared when reopened).
 * addBetIds links bets and marks it used, unless the patch sets a status.
 */
export function updatePromo(
  db: DbOrTx,
  id: number,
  u: PromoUpdate & { addBetIds?: number[]; removeBetIds?: number[] },
  now: Date = new Date()
): PromoRow | undefined {
  const { addBetIds, removeBetIds, ...fields } = u;
  const parsed = promoFieldsSchema.partial().parse(fields);
  return db.transaction((tx) => {
    const before = getPromo(tx, id);
    if (!before) return undefined;
    const at = now.toISOString();
    if (addBetIds?.length)
      linkPromoBets(tx, id, addBetIds, now, parsed.status === undefined);
    if (removeBetIds?.length)
      tx.delete(promoBets)
        .where(
          and(eq(promoBets.promoId, id), inArray(promoBets.betId, removeBetIds))
        )
        .run();
    const set = columns(parsed);
    if (parsed.status !== undefined && parsed.status !== before.status)
      set.resolvedAt = parsed.status === 'open' ? null : at;
    if (Object.keys(set).length)
      tx.update(promos)
        .set({ ...set, updatedAt: at })
        .where(eq(promos.id, id))
        .run();
    return getPromo(tx, id);
  });
}

/** Delete a promo (its bet links go with it). */
export function removePromo(db: DbOrTx, id: number): boolean {
  return (
    db
      .delete(promos)
      .where(eq(promos.id, id))
      .returning({ id: promos.id })
      .all().length > 0
  );
}

/**
 * Expire open promos whose expiresAt has passed and that no bet uses. Run on
 * read (list_promos, the web page). resolvedAt = the expiry time. Returns the
 * ids expired.
 */
export function sweepExpiredPromos(
  db: DbOrTx,
  now: Date = new Date()
): number[] {
  const at = now.toISOString();
  return db
    .update(promos)
    .set({
      status: 'expired',
      resolvedAt: sql`${promos.expiresAt}`,
      updatedAt: at,
    })
    .where(
      and(
        eq(promos.status, 'open'),
        isNotNull(promos.expiresAt),
        lt(promos.expiresAt, at),
        notExists(
          db
            .select({ one: sql`1` })
            .from(promoBets)
            .where(eq(promoBets.promoId, promos.id))
        )
      )
    )
    .returning({ id: promos.id })
    .all()
    .map((r) => r.id);
}

export interface PromoFilter {
  /** Default open; 'all' = every status. */
  status?: PromoStatus | 'all';
  /** Book name, case-insensitive. */
  book?: string;
  /** Promos for this sport, plus any-sport ones (sport null). */
  sport?: string;
  /** Only promos expiring within this many hours (expiresAt set). */
  expiringWithinHours?: number;
}

/**
 * Promos after the expiry sweep, by expiresAt ascending (no expiry last),
 * then id.
 */
export function listPromos(
  db: DbOrTx,
  f: PromoFilter = {},
  now: Date = new Date()
): PromoRow[] {
  sweepExpiredPromos(db, now);
  const status = f.status ?? 'open';
  const rows = db
    .select()
    .from(promos)
    .where(status === 'all' ? undefined : eq(promos.status, status))
    .orderBy(
      sql`${promos.expiresAt} IS NULL`,
      asc(promos.expiresAt),
      asc(promos.id)
    )
    .all();
  const book = f.book?.toLowerCase();
  const sport = f.sport?.toLowerCase();
  const horizon =
    f.expiringWithinHours == null
      ? null
      : now.getTime() + f.expiringWithinHours * 3600_000;
  return rows.filter(
    (p) =>
      (!book || p.book.toLowerCase() === book) &&
      (!sport || p.sport == null || p.sport.toLowerCase() === sport) &&
      (horizon == null ||
        (p.expiresAt != null && Date.parse(p.expiresAt) <= horizon))
  );
}
