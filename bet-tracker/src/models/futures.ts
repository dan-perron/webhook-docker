import { devigSingle } from '../odds/math.js';

// Futures (market 'future'): no game, no live model. P(win) is the entered
// price de-vigged with an assumed hold. Futures books carry far more hold
// than a two-way line (an outright's prices often sum to 125%+), so the
// default is 15%; config `futures.hold` (env FUTURES_HOLD) overrides it at
// startup.

export const DEFAULT_FUTURE_HOLD = 0.15;

let hold = DEFAULT_FUTURE_HOLD;

/** The hold futures are de-vigged with (fraction, e.g. 0.15). */
export const futureHold = () => hold;

/** Set the futures hold (from config at startup; tests). */
export function setFutureHold(h: number) {
  if (!(h >= 0 && h < 1)) throw new Error(`futures hold must be in [0, 1)`);
  hold = h;
}

/** P(win) of a future at its entered price (American odds). */
export const futurePWin = (priceAmerican: number) =>
  devigSingle(priceAmerican, hold);
