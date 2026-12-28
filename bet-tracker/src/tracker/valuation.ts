import type { BetRow, LegRow } from '../db/schema.js';
import { THREE_WAY_HOLD } from '../models/prior.js';
import { FIRST_FG_HOLD } from '../models/firstFg.js';
import { futurePWin } from '../models/futures.js';
import { propPregame } from '../models/props.js';
import type { Outcome } from '../models/types.js';
import { devigSingle } from '../odds/math.js';
import {
  valueBet,
  type BetValuation,
  type JointOutcome,
} from '../domain/value.js';
import { isDroppedPick, isPickem } from '../domain/pickem.js';
import type { StoredJoint } from './tracker.js';

/** Stored joints (legs by id) -> valueBet's joints (legs by position). */
function joints(
  json: string | null,
  legRows: LegRow[]
): Map<string, JointOutcome[]> {
  if (!json) return new Map();
  const pos = new Map(legRows.map((l, i) => [l.id, i]));
  const stored = JSON.parse(json) as Record<string, StoredJoint[]>;
  return new Map(
    Object.entries(stored).map(([eventId, outs]) => [
      eventId,
      outs.map((o) => ({
        p: o.p,
        pushed: o.pushedLegIds.map((id) => pos.get(id)!),
      })),
    ])
  );
}

/** A bet valued now (latest model) and at placement (prior / entered price). */
export interface BetValuations {
  now: BetValuation;
  /** Null until every matched leg has a placement probability. */
  atPlacement: BetValuation | null;
  /** Open legs not matched to an event, valued at their entered price. */
  unmatchedLegIds: number[];
  /** Open player prop legs (valued from their entered price, de-vigged). */
  propLegIds: number[];
  /** Open futures (no model: entered price de-vigged at the futures hold). */
  futureLegIds: number[];
}

/** An unmatched leg has no model: its own price, de-vigged (a pick: its P). */
const enteredOutcome = (l: LegRow): Outcome => ({
  win:
    l.pregameP != null
      ? l.pregameP
      : l.market === 'future'
        ? futurePWin(l.priceAmerican)
        : l.market === 'player_prop'
          ? propPregame(l.propType!, l.priceAmerican).p
          : devigSingle(
              l.priceAmerican,
              l.market === 'moneyline3way'
                ? THREE_WAY_HOLD
                : l.market === 'first_fg_type'
                  ? FIRST_FG_HOLD
                  : undefined
            ),
  push: 0,
});

const isUnmatched = (l: LegRow) =>
  l.status === 'open' &&
  l.market !== 'future' &&
  (l.matchStatus !== 'matched' || (!l.eventId && !l.seriesId));

/** What a leg is on: legs sharing one are correlated (joint-valued). */
const groupKey = (l: LegRow) => l.eventId ?? l.seriesId;

/** Flag a model valuation that leans on entered prices. */
const withSource = (v: BetValuation, unmatched: boolean): BetValuation =>
  unmatched && v.status === 'open' && v.pWinSource === 'model'
    ? { ...v, pWinSource: 'entered_price' }
    : v;

export function valueBetRow(bet: BetRow, legRows: LegRow[]): BetValuations {
  const unmatchedLegIds = legRows.filter(isUnmatched).map((l) => l.id);
  const futureLegIds = legRows
    .filter((l) => l.market === 'future' && l.status === 'open')
    .map((l) => l.id);
  // Legs valued at their own price: unmatched legs and open futures.
  const unmatched = new Set([...unmatchedLegIds, ...futureLegIds]);
  const propLegIds = legRows
    .filter(
      (l) => l.market === 'player_prop' && l.status === 'open' && !isPickem(bet)
    )
    .map((l) => l.id);
  const now = valueBet(
    bet,
    legRows.map((l) => ({
      priceAmerican: l.priceAmerican,
      status: l.status,
      outcome: unmatched.has(l.id)
        ? enteredOutcome(l)
        : // Unevaluated legs count as a coin flip only until the first tick.
          { win: l.pWin ?? l.pregameP ?? 0.5, push: l.pPush ?? 0 },
      eventId: groupKey(l),
      dropped: isDroppedPick(l),
    })),
    joints(bet.jointJson, legRows)
  );
  const placed = legRows.every(
    (l) => unmatched.has(l.id) || l.pWinPlacement != null
  );
  const atPlacement = placed
    ? valueBet(
        // At placement a pickem entry was worth its minimum payout.
        { ...bet, actualPayoutCents: null },
        legRows.map((l) => ({
          priceAmerican: l.priceAmerican,
          status: 'open' as const,
          outcome: unmatched.has(l.id)
            ? enteredOutcome(l)
            : { win: l.pWinPlacement!, push: l.pPushPlacement ?? 0 },
          eventId: groupKey(l),
        })),
        joints(bet.jointPlacementJson, legRows)
      )
    : null;
  // A first field goal type leg without team stats rests on its own price.
  const enteredFirstFg = legRows.some(
    (l) =>
      l.market === 'first_fg_type' &&
      l.status === 'open' &&
      l.priorSource === 'entered_price'
  );
  const flagged = unmatched.size > 0 || propLegIds.length > 0 || enteredFirstFg;
  return {
    now: withSource(now, flagged),
    atPlacement: atPlacement && withSource(atPlacement, flagged),
    unmatchedLegIds,
    propLegIds,
    futureLegIds,
  };
}
