import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { meta } from '../db/schema.js';
import { betProfit } from '../tracker/performance.js';
import { betViews, type BetView } from '../tracker/views.js';

// The hedge screen's settings and bankroll, in the meta table.

const SETTINGS = 'hedge_settings';
const BANKROLL = 'hedge_bankroll';

export interface HedgeSettings {
  /** A hedge bet's fee (dollars) at a book without its own. */
  defaultFee: number;
  /** Fee by book (dollars), keyed by `bookKey`. */
  bookFees: Record<string, number>;
  alerts: boolean;
}

export const DEFAULT_SETTINGS: HedgeSettings = {
  defaultFee: 0.5,
  bookFees: {},
  alerts: true,
};

/** "FanDuel", "fanduel" and "Fan Duel" are one book. */
export const bookKey = (book: string) =>
  book.toLowerCase().replace(/[^a-z0-9]/g, '');

const read = <T>(db: Db, key: string): T | null => {
  const row = db.select().from(meta).where(eq(meta.key, key)).get();
  return row ? (JSON.parse(row.value) as T) : null;
};

const write = (db: Db, key: string, value: unknown) => {
  const v = JSON.stringify(value);
  db.insert(meta)
    .values({ key, value: v })
    .onConflictDoUpdate({
      target: meta.key,
      set: {
        value: v,
        updatedAt: sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      },
    })
    .run();
};

export const getHedgeSettings = (db: Db): HedgeSettings => ({
  ...DEFAULT_SETTINGS,
  ...read<Partial<HedgeSettings>>(db, SETTINGS),
});

export const setHedgeSettings = (db: Db, s: HedgeSettings) =>
  write(db, SETTINGS, s);

export const feeFor = (s: HedgeSettings, book?: string | null) =>
  (book ? s.bookFees[bookKey(book)] : undefined) ?? s.defaultFee;

export interface Bankroll {
  /** Entered amount + net result of the bets settled since (dollars). */
  current: number;
  /** As entered: cash across books plus stakes on open bets. */
  entered: number;
  setAt: string;
  /** Net profit/loss, after fees, since setAt. */
  settledSince: number;
  betsSettledSince: number;
}

export function setBankroll(db: Db, amount: number, now: Date) {
  if (!(Number.isFinite(amount) && amount > 0))
    throw new RangeError('The bankroll must be more than $0.');
  write(db, BANKROLL, { amount, setAt: now.toISOString() });
}

/** Net result after fees; a void returns the cash stake, never the fee. */
const netProfit = (v: BetView) =>
  v.status === 'void' ? -(v.feeCents ?? 0) / 100 : betProfit(v);

/** The bankroll now, worked out on every read; null until it is entered. */
export function getBankroll(db: Db): Bankroll | null {
  const b = read<{ amount: number; setAt: string }>(db, BANKROLL);
  if (!b) return null;
  const since = Date.parse(b.setAt);
  const settled = betViews(db).filter(
    (v) => v.status !== 'open' && v.settledAt && Date.parse(v.settledAt) > since
  );
  const cents = settled.reduce((n, v) => n + Math.round(netProfit(v) * 100), 0);
  return {
    current: (Math.round(b.amount * 100) + cents) / 100,
    entered: b.amount,
    setAt: b.setAt,
    settledSince: cents / 100,
    betsSettledSince: settled.length,
  };
}
