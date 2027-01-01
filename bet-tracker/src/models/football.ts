import type { Side } from '../domain/types.js';
import type { JointOutcome } from '../domain/value.js';
import type { FootballSituation, GameState } from '../gamestate/types.js';
import nflKeyNumbers from './data/nfl-key-numbers.json' with { type: 'json' };
import {
  isBasketball,
  type FootballSigmas,
  type LiveMarginShape,
  type MarginSport,
  type Prior,
} from './prior.js';
import { leastSquares, logit, normalCdf } from './stats.js';
import {
  beatLine,
  legResult,
  type ModelSelection,
  type Outcome,
} from './types.js';

// Football (NFL/NCAAF), and basketball through the same machinery. The final
// margin is an integer pmf:
//   P(m) ∝ φ((m − mean) / sd) · w(|m|)
//   mean = current margin + pregame expected margin x fraction remaining
//          + possession value
//   sd   = σ x sqrt(fraction remaining), σ fitted per game so the pregame
//          model matches the de-vigged moneyline (else the league default)
// Basketball live uses its fitted LiveMarginShape instead (prior.ts): leads
// partly come back and the sd shrinks slower than sqrt(f).
// w = NFL key-number weights fitted on historical results
// (scripts/fit_key_numbers.py); NCAAF uses none. Live, the weights fade with
// the fraction remaining. Totals ~ Normal discretized to integers; live, only
// totals the game can still end on (liveTotalPmf). Spreads,
// moneylines and totals are all read off these distributions, and same-game
// parlays off their joint (footballJoint).

/**
 * Expected points of a possession by yards to the opponent's goal on 1st &
 * 10 (gross: what this drive is expected to score). Linear in between.
 */
export const EP_TABLE: ReadonlyArray<readonly [number, number]> = [
  [1, 6.0],
  [5, 5.4],
  [10, 4.9],
  [20, 4.1],
  [30, 3.4],
  [40, 2.9],
  [50, 2.4],
  [60, 2.0],
  [70, 1.6],
  [80, 1.3],
  [90, 0.9],
  [99, 0.5],
];

/**
 * What an average fresh possession is worth (1st & 10 at ~own 28). The
 * fraction-remaining term already includes average possessions, so only the
 * current drive's excess over this counts.
 */
export const BASELINE_DRIVE_EP = 1.5;

/** Below this share of regulation left (OT, end of 4th) keep a little spread. */
const MIN_FRACTION = 0.02;

export function firstDownEp(yardsToGoal: number): number {
  const y = Math.min(99, Math.max(1, yardsToGoal));
  for (let i = 1; i < EP_TABLE.length; i++) {
    const [x1, e1] = EP_TABLE[i]!;
    const [x0, e0] = EP_TABLE[i - 1]!;
    if (y <= x1) return e0 + ((y - x0) / (x1 - x0)) * (e1 - e0);
  }
  return EP_TABLE[EP_TABLE.length - 1]![1];
}

/** Field goal make probability by yards to goal (kick is ~17 yards longer). */
export function fieldGoalProb(yardsToGoal: number): number {
  if (yardsToGoal <= 15) return 0.9;
  if (yardsToGoal <= 25) return 0.8;
  if (yardsToGoal <= 35) return 0.6;
  return 0;
}

/** Fourth-down conversion probability by distance. */
function conversionProb(distance: number): number {
  if (distance <= 1) return 0.7;
  if (distance <= 3) return 0.55;
  if (distance <= 5) return 0.45;
  return 0.3;
}

/** Credit for punting: no points, but the opponent starts deep. */
const PUNT_EP = 0.5;

/**
 * Gross expected points of the current drive, adjusted for down/distance:
 * later downs and longer distances cost value; on 4th down take the best of
 * punting, a field goal try, or going for it.
 */
export function driveEp(s: FootballSituation): number {
  if (s.yardsToGoal == null) return BASELINE_DRIVE_EP;
  const ytg = s.yardsToGoal;
  const dist = s.distance ?? 10;
  const ep = firstDownEp(ytg);
  switch (s.down ?? 1) {
    case 1:
      return ep - 0.05 * Math.max(0, dist - 10);
    case 2:
      return ep - 0.3 - 0.04 * Math.max(0, dist - 5);
    case 3:
      return ep - 0.8 - 0.06 * Math.max(0, dist - 3);
    default: {
      const conv = conversionProb(dist);
      const goForIt =
        conv * firstDownEp(Math.max(1, ytg - dist)) - (1 - conv) * 1.0;
      const fg = 3 * fieldGoalProb(ytg);
      const punt = ytg > 40 ? PUNT_EP : -Infinity;
      return Math.max(goForIt, fg, punt);
    }
  }
}

/** Key-number weights by |margin| (last entry for every larger margin). */
export const NFL_KEY_WEIGHTS: readonly number[] = nflKeyNumbers.weights;

const keyWeightsFor = (sport: GameState['sport']) =>
  sport === 'nfl' ? NFL_KEY_WEIGHTS : null;

/** Margins evaluated in [-MARGIN_RANGE, MARGIN_RANGE]. */
const MARGIN_RANGE = 80;

/** A pmf over integer margins m in [-MARGIN_RANGE, MARGIN_RANGE]; index = m + MARGIN_RANGE. */
export type MarginPmf = Float64Array;
export const pAt = (pmf: MarginPmf, m: number) =>
  Math.abs(m) > MARGIN_RANGE ? 0 : pmf[m + MARGIN_RANGE]!;

/**
 * Integer margin pmf: normal density x key-number weight, renormalized.
 * `weightScale` blends weights toward 1 (0 = plain discretized normal).
 */
export function marginPmf(
  mean: number,
  sd: number,
  weights: readonly number[] | null,
  weightScale = 1
): MarginPmf {
  const out = new Float64Array(2 * MARGIN_RANGE + 1);
  let sum = 0;
  for (let m = -MARGIN_RANGE; m <= MARGIN_RANGE; m++) {
    const z = (m - mean) / sd;
    let p = Math.exp(-0.5 * z * z);
    if (weights) {
      const w = weights[Math.min(Math.abs(m), weights.length - 1)]!;
      p *= 1 + (w - 1) * weightScale;
    }
    out[m + MARGIN_RANGE] = p;
    sum += p;
  }
  for (let i = 0; i < out.length; i++) out[i]! /= sum;
  return out;
}

/** P(home wins | not a tie): what a de-vigged 2-way moneyline prices. */
export function homeWinShare(pmf: MarginPmf): number {
  let win = 0;
  for (let m = 1; m <= MARGIN_RANGE; m++) win += pAt(pmf, m);
  return win / (1 - pAt(pmf, 0));
}

/**
 * σ that makes the pregame margin pmf (mean = expected margin) price the
 * moneyline at `target`, clamped to `range` so a stale or odd line can't
 * blow it up. Unidentifiable (pick'em, or ML and spread disagree on the
 * favorite) -> `fallback`.
 */
export function fitMarginSigma(
  mean: number,
  target: number,
  weights: readonly number[] | null,
  fallback: number,
  range: readonly [number, number]
): number {
  if (mean === 0 || mean > 0 !== target > 0.5) return fallback;
  const share = (s: number) => homeWinShare(marginPmf(mean, s, weights));
  // The favorite's share falls toward 0.5 as σ grows.
  const favored = (s: number) =>
    mean > 0 ? share(s) - target : target - share(s);
  let [lo, hi] = range;
  if (favored(lo) < 0) return lo;
  if (favored(hi) > 0) return hi;
  for (let i = 0; i < 50; i++) {
    const mid = (lo + hi) / 2;
    if (favored(mid) > 0) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export interface FootballDistribution {
  /** Expected final margin, home minus away (before key numbers). */
  marginMean: number;
  marginSd: number;
  /** σ used: fitted to this game's moneyline, or the league default. */
  sigma: number;
  /** Final margin pmf (live: a regulation tie is resolved as OT, ±3). */
  margin: MarginPmf;
  totalMean: number;
  totalSd: number;
  /** Possession value added to the margin (signed toward home). */
  possessionEp: number;
  /** Basketball live: expected points of the lead that come back (toward home). */
  reversion: number;
}

/**
 * Mean shift and sd of the rest of the game under a fitted live shape
 * (see LiveMarginShape). `lead` is home − away now.
 */
export function liveRemaining(
  shape: LiveMarginShape,
  lead: number,
  f: number,
  gameSigma: number
): { reversion: number; sd: number } {
  const c = shape.reversionCap;
  const reversion =
    -shape.reversion * f ** shape.reversionPower * c * Math.tanh(lead / c);
  const sigma = shape.sigma + (gameSigma - shape.sigma) * f;
  return { reversion, sd: sigma * f ** shape.sdPower };
}

/**
 * P(backed side wins a game still tied after regulation). Overtime is close
 * to a coin flip; lean halfway toward the pregame favorite.
 */
function overtimeWin(prior: Prior, side: Side): number {
  const p = side === 'home' ? prior.homeWin : prior.awayWin;
  return 0.5 + (p - 0.5) * 0.5;
}

/** OT winners most often win by a field goal. */
const OVERTIME_MARGIN = 3;

export function footballDistribution(
  state: GameState,
  prior: Prior,
  sigmas: FootballSigmas
): FootballDistribution {
  const pre = state.status === 'pre';
  const shape = pre ? null : (sigmas.live ?? null);
  // Basketball at 0:00 (end of regulation or of an OT, not yet final): the
  // margin is what it is, and a tie goes to (another) overtime.
  const f = pre
    ? 1
    : shape && state.fractionRemaining <= 0
      ? 0
      : Math.max(shape?.minFraction ?? MIN_FRACTION, state.fractionRemaining);
  const sit = state.situation?.kind === 'football' ? state.situation : null;
  const excess = sit?.possession ? driveEp(sit) - BASELINE_DRIVE_EP : 0;
  const signed =
    sit?.possession === 'home'
      ? excess
      : sit?.possession === 'away'
        ? -excess
        : 0;
  const sigma = prior.marginSigma ?? sigmas.marginSigma;
  const lead = state.home.score - state.away.score;
  const live = shape ? liveRemaining(shape, lead, f, sigma) : null;
  const marginMean =
    lead + (prior.expectedMargin ?? 0) * f + signed + (live?.reversion ?? 0);
  // A point mass at f = 0 (0.05 keeps the pmf finite; neighbors get ~e^-200).
  const marginSd = live ? Math.max(0.05, live.sd) : sigma * Math.sqrt(f);
  // NFL pregame: m = 0 is a true tie (historical finals include OT). Live,
  // and always in NCAAF/NBA/WNBA (no ties), a regulation tie goes to overtime.
  const margin = marginPmf(
    marginMean,
    marginSd,
    keyWeightsFor(state.sport),
    pre ? 1 : f
  );
  if (!pre || state.sport !== 'nfl') {
    const tie = pAt(margin, 0);
    const home = overtimeWin(prior, 'home');
    margin[MARGIN_RANGE] = 0;
    margin[MARGIN_RANGE + OVERTIME_MARGIN]! += tie * home;
    margin[MARGIN_RANGE - OVERTIME_MARGIN]! += tie * (1 - home);
  }
  return {
    marginMean,
    marginSd,
    sigma,
    margin,
    totalMean:
      state.home.score +
      state.away.score +
      (prior.expectedTotal ?? 0) * f +
      excess,
    totalSd: sigmas.totalSigma * Math.sqrt(f),
    possessionEp: signed,
    reversion: live?.reversion ?? 0,
  };
}

/** Integer total pmf: Normal(mean, sd) with continuity correction. */
function totalPmf(mean: number, sd: number): { from: number; p: number[] } {
  const from = Math.max(0, Math.floor(mean - 8 * sd));
  const to = Math.ceil(mean + 8 * sd);
  const p: number[] = [];
  for (let t = from; t <= to; t++) {
    const lo = t === from ? 0 : normalCdf((t - 0.5 - mean) / sd);
    const hi = t === to ? 1 : normalCdf((t + 0.5 - mean) / sd);
    p.push(hi - lo);
  }
  return { from, p };
}

/** Share of NFL regular-season games level at the end that finish as ties. */
const NFL_TIE_SHARE = 0.05;

/** Football scores 1 only on a try, so otherwise no team can add just 1. */
const canAddOne = (state: GameState) =>
  isBasketball(state.sport) ||
  (state.situation?.kind === 'football' && !!state.situation.conversionPending);

/**
 * Live total pmf: totalPmf moved onto totals the game can still end on.
 * - Points on the board stay there: mass below the current total is "no more
 *   scoring" and goes to the current total.
 * - Football can't add exactly 1 (unless a try is pending): that mass goes
 *   to +0 and +3, 2:1, which keeps the mean.
 * - A level game can't end as it stands: "no more scoring" means overtime,
 *   won by OVERTIME_MARGIN. Only the NFL regular season keeps some ties.
 */
function liveTotalPmf(
  state: GameState,
  mean: number,
  sd: number
): { from: number; p: number[] } {
  const now = state.home.score + state.away.score;
  const raw = totalPmf(mean, sd);
  const p = new Array<number>(
    Math.max(OVERTIME_MARGIN + 1, raw.from + raw.p.length - now)
  ).fill(0);
  raw.p.forEach((x, i) => {
    p[Math.max(0, raw.from + i - now)]! += x;
  });
  if (!canAddOne(state)) {
    p[0]! += (p[1]! * 2) / 3;
    p[3]! += p[1]! / 3;
    p[1] = 0;
  }
  if (state.home.score === state.away.score) {
    const ties = state.sport === 'nfl' && !state.postseason ? NFL_TIE_SHARE : 0;
    p[OVERTIME_MARGIN]! += p[0]! * (1 - ties);
    p[0]! *= ties;
  }
  return { from: now, p };
}

/** Whether the game can still end with this margin (home − away) and total. */
function reachable(state: GameState, margin: number, total: number): boolean {
  const home = (total + margin) / 2 - state.home.score;
  const away = (total - margin) / 2 - state.away.score;
  if (!Number.isInteger(home) || home < 0 || away < 0) return false;
  return canAddOne(state) || (home !== 1 && away !== 1);
}

/**
 * Joint outcome of several legs on one game, summed exactly over (margin,
 * total). `totalLink` shifts the expected total per point of |margin| away
 * from its mean (close games run lower-scoring when > 0); default 0 =
 * independent. Live, each margin's totals are limited to final scores still
 * reachable from the current one (the margin's own probability is kept).
 * Returns every non-losing outcome with the legs (indices into
 * `sels`) that push in it.
 */
export function footballJoint(
  state: GameState,
  prior: Prior,
  sels: ModelSelection[],
  sigmas: FootballSigmas,
  totalLink = 0
): JointOutcome[] {
  const d = footballDistribution(state, prior, sigmas);
  const usesTotal = sels.some((s) => s.market === 'total');
  let meanAbs = 0;
  if (totalLink !== 0) {
    for (let m = -MARGIN_RANGE; m <= MARGIN_RANGE; m++)
      meanAbs += Math.abs(m) * pAt(d.margin, m);
  }
  const live = state.status !== 'pre';
  const totals = (mean: number) =>
    live ? liveTotalPmf(state, mean, d.totalSd) : totalPmf(mean, d.totalSd);
  const base = usesTotal ? totals(d.totalMean) : { from: 0, p: [1] };
  const checkScores =
    live && usesTotal && sels.some((s) => s.market !== 'total');
  const acc = new Map<string, JointOutcome>();
  for (let m = -MARGIN_RANGE; m <= MARGIN_RANGE; m++) {
    const pm = pAt(d.margin, m);
    if (pm < 1e-12) continue;
    const tp =
      usesTotal && totalLink !== 0
        ? totals(d.totalMean + totalLink * (Math.abs(m) - meanAbs))
        : base;
    let scale = pm;
    if (checkScores) {
      let sum = 0;
      for (let i = 0; i < tp.p.length; i++)
        if (reachable(state, m, tp.from + i)) sum += tp.p[i]!;
      if (sum <= 0) continue;
      scale = pm / sum;
    }
    for (let i = 0; i < tp.p.length; i++) {
      if (checkScores && !reachable(state, m, tp.from + i)) continue;
      const p = scale * tp.p[i]!;
      if (p < 1e-14) continue;
      const pushed: number[] = [];
      let lost = false;
      for (let j = 0; j < sels.length && !lost; j++) {
        const r = legResult(sels[j]!, m, tp.from + i);
        if (r === 'lost') lost = true;
        else if (r === 'push') pushed.push(j);
      }
      if (lost) continue;
      const key = pushed.join(',');
      const o = acc.get(key);
      if (o) o.p += p;
      else acc.set(key, { p, pushed });
    }
  }
  return [...acc.values()];
}

/** One leg's win/push probability, from the same distributions. */
export function footballProbability(
  state: GameState,
  prior: Prior,
  sel: ModelSelection,
  sigmas: FootballSigmas
): Outcome {
  let win = 0;
  let push = 0;
  for (const o of footballJoint(state, prior, [sel], sigmas)) {
    if (o.pushed.length) push += o.p;
    else win += o.p;
  }
  return { win, push };
}

export interface MarginFit {
  /** Mean final margin, home − away. */
  mean: number;
  sigma: number;
  /** Mean final total. */
  total: number;
}

/**
 * Fit the margin mean and σ so the pregame model prices the moneyline (ties
 * excluded) and the main spread at the market's fair probabilities, and the
 * total's mean so it prices the main total. Without a spread, σ stays at
 * the league default and only the mean moves.
 */
export function fitMarginModel(
  prior: Prior,
  sport: MarginSport,
  sigmas: FootballSigmas
): MarginFit {
  const pre = {
    sport,
    status: 'pre',
    home: { score: 0 },
    away: { score: 0 },
    fractionRemaining: 1,
    situation: null,
  } as unknown as GameState;
  const spread = prior.spread ?? null;
  const resid = (mean: number, sigma: number) => {
    const d = footballDistribution(
      pre,
      { ...prior, expectedMargin: mean, marginSigma: sigma },
      sigmas
    );
    const r = [logit(homeWinShare(d.margin)) - logit(prior.homeWin)];
    if (spread) {
      // Home covers when m + line > 0.
      let win = 0;
      let lose = 0;
      for (let m = -MARGIN_RANGE; m <= MARGIN_RANGE; m++) {
        const x = m + spread.line;
        if (x > 0) win += pAt(d.margin, m);
        else if (x < 0) lose += pAt(d.margin, m);
      }
      r.push(logit(win / (win + lose)) - logit(spread.p));
    }
    return r;
  };
  const startMean = prior.expectedMargin ?? (spread ? -spread.line : 0);
  const [lo, hi] = sigmas.sigmaRange;
  let mean = startMean;
  let sigma = sigmas.marginSigma;
  if (spread) {
    const { x } = leastSquares(
      (v) => resid(v[0]!, v[1]!),
      [startMean, Math.min(hi, Math.max(lo, sigmas.marginSigma))],
      [
        { lo: -60, hi: 60 },
        { lo, hi },
      ]
    );
    [mean, sigma] = [x[0]!, x[1]!];
  } else {
    mean = leastSquares(
      (v) => resid(v[0]!, sigma),
      [startMean],
      [{ lo: -60, hi: 60 }]
    ).x[0]!;
  }

  // Total: P(over | no push) at the line, from the discretized normal.
  const t = prior.totalLine ?? null;
  let total = t?.line ?? prior.expectedTotal ?? 0;
  if (t) {
    const sd = sigmas.totalSigma;
    const over = (mu: number) => {
      const o = beatLine(t.line, (y) => normalCdf((y - mu) / sd));
      return o.win / (1 - o.push);
    };
    let a = t.line - 4 * sd;
    let b = t.line + 4 * sd;
    for (let k = 0; k < 60; k++) {
      const mid = (a + b) / 2;
      if (over(mid) < t.p) a = mid;
      else b = mid;
    }
    total = (a + b) / 2;
  }
  return { mean, sigma, total };
}
