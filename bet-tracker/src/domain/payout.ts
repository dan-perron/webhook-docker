import {
  americanToDecimal,
  boostDecimal,
  parlayDecimal,
  payoutCents,
} from '../odds/math.js';
import { isPickem, pickemMinPayoutCents } from './pickem.js';
import type { BetStatus, BetType } from './types.js';

export interface PayoutBet {
  /** 'pickem': statedPayoutCents is the minimum before any boost. */
  betType?: BetType;
  /** Pickem: what a won entry actually paid, once entered. */
  actualPayoutCents?: number | null;
  stakeCents: number;
  priceAmerican: number;
  boostPct: number | null;
  boostedPriceAmerican: number | null;
  statedPayoutCents: number | null;
  /**
   * Placed with a sportsbook bonus bet: the stake isn't Dan's cash and isn't
   * returned on a win, so the payout is profit only (DK's "To Pay").
   */
  bonusBet?: boolean;
  /**
   * Per-wager fee (e.g. the Illinois wager tax): cash, not stake; not
   * returned on a win, push or void.
   */
  feeCents?: number | null;
}

/** Cash staked: the stake, or nothing for a bonus bet. Fees excluded. */
export const cashStakeCents = (bet: PayoutBet) =>
  bet.bonusBet ? 0 : bet.stakeCents;

/** The bet's per-wager fee (0 when none). */
export const feeCents = (bet: PayoutBet) => bet.feeCents ?? 0;

/** Cash out of pocket: the cash stake plus any fee (what EV is net of). */
export const cashCostCents = (bet: PayoutBet) =>
  cashStakeCents(bet) + feeCents(bet);

/**
 * Cash back when the whole bet pushes or voids: the stake, or nothing for a
 * bonus bet (the book may return the bonus bet itself, which isn't cash).
 * The fee is not returned.
 */
export const refundCents = cashStakeCents;

export interface PayoutLeg {
  priceAmerican: number;
  status: BetStatus;
}

export type PayoutSource =
  | 'stated'
  | 'boosted_price'
  | 'price'
  | 'recomputed_after_push'
  // Pickem: the minimum shown (boost applied), or what it actually paid.
  | 'minimum'
  | 'actual';

export interface Payout {
  /**
   * Cash returned if the bet wins, in cents: stake included for a cash bet,
   * profit only for a bonus bet.
   */
  cents: number;
  source: PayoutSource;
}

/**
 * How the book priced the parlay relative to multiplying its legs: below 1
 * when it discounted correlated legs (e.g. a UFC card: legs multiply to +699,
 * priced +541 -> 6.41 / 7.99 = 0.80).
 */
export function parlayPriceFactor(bet: PayoutBet, legs: PayoutLeg[]): number {
  return (
    americanToDecimal(bet.priceAmerican) /
    parlayDecimal(legs.map((l) => l.priceAmerican))
  );
}

/** stake x decimal, less the stake for a bonus bet (it isn't returned). */
function fromDecimal(bet: PayoutBet, decimal: number): number {
  return payoutCents(bet.stakeCents, bet.bonusBet ? decimal - 1 : decimal);
}

/**
 * What the bet returns if it wins. The book's stated payout wins over any
 * price math (for a bonus bet it is taken as profit only, as DK states it). If parlay legs pushed/voided, the price is recomputed from the
 * remaining legs' stored odds, scaled by the book's original parlay pricing
 * factor, with the same boost percentage applied.
 */
export function winPayout(bet: PayoutBet, legs: PayoutLeg[]): Payout {
  if (isPickem(bet))
    return bet.actualPayoutCents != null
      ? { cents: bet.actualPayoutCents, source: 'actual' }
      : { cents: pickemMinPayoutCents(bet), source: 'minimum' };
  const dropped = legs.filter(
    (l) => l.status === 'push' || l.status === 'void'
  );
  if (legs.length > 1 && dropped.length > 0) {
    const remaining = legs.filter((l) => !dropped.includes(l));
    if (remaining.length === 0) {
      return { cents: refundCents(bet), source: 'recomputed_after_push' };
    }
    let decimal =
      parlayDecimal(remaining.map((l) => l.priceAmerican)) *
      parlayPriceFactor(bet, legs);
    if (bet.boostPct) decimal = boostDecimal(decimal, bet.boostPct);
    return {
      cents: fromDecimal(bet, decimal),
      source: 'recomputed_after_push',
    };
  }
  if (bet.statedPayoutCents != null) {
    return { cents: bet.statedPayoutCents, source: 'stated' };
  }
  if (bet.boostedPriceAmerican != null) {
    return {
      cents: fromDecimal(bet, americanToDecimal(bet.boostedPriceAmerican)),
      source: 'boosted_price',
    };
  }
  return {
    cents: fromDecimal(bet, americanToDecimal(bet.priceAmerican)),
    source: 'price',
  };
}

/**
 * What the bet would return if it won without its boost: the entered price,
 * pushes recomputed the same way. A stated payout includes the boost, so it
 * is ignored here.
 */
export function unboostedWinPayout(bet: PayoutBet, legs: PayoutLeg[]): Payout {
  if (isPickem(bet))
    return { cents: bet.statedPayoutCents ?? 0, source: 'minimum' };
  return winPayout(
    {
      ...bet,
      boostPct: null,
      boostedPriceAmerican: null,
      statedPayoutCents: null,
    },
    legs
  );
}
