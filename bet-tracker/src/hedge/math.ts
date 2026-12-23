import { americanToDecimal } from '../odds/math.js';

// Is a hedge on the last leg of a parlay worth it? Pure arithmetic in
// dollars. The parlay's stake is sunk, so it is not an input.
//   stake = payout / D
//   cost  = payout / D - payout x p + fee      (EV given up)
//   worth = payout^2 x p x (1 - p) / (2 x B)   (value of the variance removed)
// Hedge when cost < worth. public/hedge.js repeats this in the browser for
// the odds input; test/hedge.test.ts holds the two together.

export interface HedgeInput {
  /** The parlay's payout if it wins (dollars). */
  payout: number;
  /** Fair P(hedge side wins). */
  p: number;
  /** Bankroll (dollars). */
  bankroll: number;
  /** The hedge bet's fee (dollars). */
  fee: number;
}

/** What removing the risk is worth to this bankroll (dollars). */
export const hedgeWorth = ({ payout, p, bankroll }: HedgeInput) =>
  (payout ** 2 * p * (1 - p)) / (2 * bankroll);

export type Verdict = 'HEDGE' | 'LET IT RIDE';

export interface HedgeAtPrice {
  stake: number;
  cost: number;
  worth: number;
  verdict: Verdict;
}

/** The hedge at decimal odds `decimal` (> 1). */
export function hedgeAt(i: HedgeInput, decimal: number): HedgeAtPrice {
  if (!(decimal > 1)) throw new RangeError(`Invalid decimal odds: ${decimal}`);
  const stake = i.payout / decimal;
  const cost = stake - i.payout * i.p + i.fee;
  const worth = hedgeWorth(i);
  return {
    stake,
    cost,
    worth,
    verdict: cost < worth ? 'HEDGE' : 'LET IT RIDE',
  };
}

export type WorstPrice =
  | { kind: 'price'; decimal: number; american: number }
  /** The fee alone outweighs the benefit. */
  | { kind: 'none' }
  /** Even a price paying nothing back would pass. */
  | { kind: 'any' };

/**
 * The lowest whole American price that is still a hedge: rounded towards the
 * better price, so the price shown always passes.
 */
export function worstPrice(i: HedgeInput): WorstPrice {
  const denominator = i.payout * i.p + hedgeWorth(i) - i.fee;
  if (denominator <= 0) return { kind: 'none' };
  const decimal = i.payout / denominator;
  if (decimal <= 1) return { kind: 'any' };
  const exact = decimal >= 2 ? (decimal - 1) * 100 : -100 / (decimal - 1);
  return { kind: 'price', decimal, american: Math.floor(exact + 1e-9) + 1 };
}

export const worstPriceLabel = (w: WorstPrice): string =>
  w.kind === 'none'
    ? 'no price works'
    : w.kind === 'any'
      ? 'any price works'
      : `${w.american > 0 ? '+' : ''}${w.american}`;

/** A sportsbook's usual price for a side whose fair P(win) is p. */
export const BOOK_PRICE_FACTOR = 0.945;

/** Estimated decimal odds at a book; null when no price could exist (<= 1). */
export function estimatedBookDecimal(p: number): number | null {
  const d = BOOK_PRICE_FACTOR / p;
  return Number.isFinite(d) && d > 1 ? d : null;
}

/** Net result either way, after both stakes and every fee (dollars). */
export function hedgeProfits(
  payout: number,
  parlayCost: number,
  hedgeStake: number,
  hedgePrice: number,
  fee: number
): { ifParlayWins: number; ifHedgeWins: number } {
  const out = parlayCost + hedgeStake + fee;
  return {
    ifParlayWins: payout - out,
    ifHedgeWins: hedgeStake * americanToDecimal(hedgePrice) - out,
  };
}
