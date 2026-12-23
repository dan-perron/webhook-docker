import type { BetStatus, Market, Sport } from '../domain/types.js';
import { KALSHI_SERIES } from './kalshi.js';

export interface HedgeCandidate {
  type: string;
  status: BetStatus;
  bonusBet: boolean;
  legs: {
    sport: Sport;
    market: Market;
    status: BetStatus;
    eventId: string | null;
  }[];
}

/**
 * Why a bet has no hedge screen, or null when it qualifies: an open cash
 * parlay with every leg won but one, the last an open two-way moneyline on
 * a matched game. A pushed or voided leg disqualifies it.
 */
export function notEligible(b: HedgeCandidate): string | null {
  if (b.type !== 'parlay') return 'not a parlay';
  if (b.status !== 'open') return `the parlay is ${b.status}`;
  if (b.bonusBet) return 'a bonus bet';
  const open = b.legs.filter((l) => l.status === 'open');
  if (open.length !== 1) return `${open.length} legs are still open`;
  if (b.legs.some((l) => l.status !== 'open' && l.status !== 'won'))
    return 'a leg did not win';
  const last = open[0]!;
  if (last.market !== 'moneyline' || !KALSHI_SERIES[last.sport])
    return 'the last leg is not a two-way moneyline';
  if (!last.eventId) return 'the last leg is not matched to a game';
  return null;
}
