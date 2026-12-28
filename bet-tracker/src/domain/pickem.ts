import { cashCostCents, refundCents, type PayoutBet } from './payout.js';
import type { BetStatus, BetType, LegStatus } from './types.js';

// DraftKings Pick6 entries (bet type 'pickem'): 2-8 More/Less player picks,
// a stake and a minimum payout ("$60 or more"). No American odds anywhere:
// each pick has the pregame P(win) Dan entered. Every pick must win.

export const isPickem = (bet: { betType?: BetType }) =>
  bet.betType === 'pickem';

/** Pregame P(win) when none is entered: an ordinary pick, and a Gimme. */
export const DEFAULT_PICK_P = 0.5;
export const DEFAULT_GIMME_P = 0.99;

/**
 * An entry's status from its picks': one miss loses it, whatever the others
 * do; it wins only when every pick has won. A pushed or voided pick is
 * dropped by Pick6, which also shrinks the payout by an amount we don't know,
 * so such an entry stays open for settle_bet.
 */
export function pickemStatus(picks: { status: LegStatus }[]): BetStatus {
  if (picks.some((p) => p.status === 'lost')) return 'lost';
  return picks.every((p) => p.status === 'won') ? 'won' : 'open';
}

/**
 * Pick6 drops (or probably drops) this pick: pushed, voided, or its game is
 * final and the player has no box score line (or did not play).
 */
export const isDroppedPick = (l: {
  status: LegStatus;
  model?: string | null;
}) =>
  l.status === 'push' ||
  l.status === 'void' ||
  (l.status === 'open' && l.model === 'prop_unverified');

/** The minimum payout with any winnings boost: 6x + 50% = 9x. */
export const pickemMinPayoutCents = (bet: PayoutBet) =>
  Math.round((bet.statedPayoutCents ?? 0) * (1 + (bet.boostPct ?? 0) / 100));

export interface PickValueInput {
  status: LegStatus;
  /** P(win) now (ignored once settled). */
  p: number;
  dropped: boolean;
}

/**
 * P(win) = the product of the picks' probabilities, picks on one game
 * included (no correlation is modeled). A dropped pick is left out.
 */
export function valuePickem(
  bet: PayoutBet,
  picks: PickValueInput[],
  payoutCents: number
) {
  const status = pickemStatus(picks);
  const left = picks.filter((p) => !p.dropped);
  // Every pick dropped: the entry is refunded.
  const refunded = left.length === 0;
  const pWin = refunded
    ? 0
    : left.reduce(
        (a, l) => a * (l.status === 'won' ? 1 : l.status === 'lost' ? 0 : l.p),
        1
      );
  const valueCents = refunded ? refundCents(bet) : pWin * payoutCents;
  return {
    status,
    pWin,
    pPush: refunded ? 1 : 0,
    valueCents,
    evCents: valueCents - cashCostCents(bet),
  };
}
