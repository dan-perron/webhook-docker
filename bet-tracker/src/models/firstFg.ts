import type {
  FirstFieldGoal,
  GameState,
  TeamShooting,
} from '../gamestate/types.js';
import { devigSingle } from '../odds/math.js';
import type { LegStatus, SelectionKind } from '../domain/types.js';

// DraftKings "Quick Hits" first field goal type: is a team's first made field
// goal a 2 or a 3? Pregame, from the team's season shooting: of its field
// goal attempts a share r are threes, made at p3, the rest twos made at p2,
// so the first make is a 3 with probability r p3 / (r p3 + (1 - r) p2)
// (each attempt is a make of either kind independently, and the first make
// is whichever kind it is). Once the game starts the play-by-play decides it.

export interface ShootingRates {
  /** Share of field goal attempts that are threes (3PA / FGA). */
  r: number;
  /** 3P%. */
  p3: number;
  /** 2P%. */
  p2: number;
}

/** Division I men's averages: the shrink target for teams with few games. */
export const LEAGUE_SHOOTING: ShootingRates = { r: 0.41, p3: 0.34, p2: 0.52 };
/** Games at which a team's own rates carry full weight. */
export const SHRINK_GAMES = 5;
/** Hold assumed when de-vigging the entered price (no team stats). */
export const FIRST_FG_HOLD = 0.07;

/**
 * The team's rates, shrunk toward the league average while it has played
 * fewer than SHRINK_GAMES games: weight w = games / SHRINK_GAMES on its own
 * rate, 1 - w on the league's (each of r, p3, p2).
 */
export function shootingRates(s: TeamShooting): ShootingRates & { w: number } {
  const w = Math.min(1, Math.max(0, s.games) / SHRINK_GAMES);
  const own = (made: number, att: number, league: number) =>
    att > 0 ? made / att : league;
  const blend = (own: number, league: number) => w * own + (1 - w) * league;
  return {
    r: blend(own(s.threePa, s.fga, LEAGUE_SHOOTING.r), LEAGUE_SHOOTING.r),
    p3: blend(
      own(s.threePm, s.threePa, LEAGUE_SHOOTING.p3),
      LEAGUE_SHOOTING.p3
    ),
    p2: blend(own(s.twoPm, s.twoPa, LEAGUE_SHOOTING.p2), LEAGUE_SHOOTING.p2),
    w,
  };
}

/** P(the first made field goal is a 3) = r p3 / (r p3 + (1 - r) p2). */
export function pFirstFgThree({ r, p3, p2 }: ShootingRates): number {
  const three = r * p3;
  const two = (1 - r) * p2;
  return three + two > 0 ? three / (three + two) : 0.5;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

export interface FirstFgPregame {
  p: number;
  source: 'team_stats' | 'entered_price';
  detail: string;
}

/**
 * Pregame P(win) of a made2 / made3 leg: from the team's shooting when
 * known, else the entered price de-vigged at FIRST_FG_HOLD.
 */
export function firstFgPregame(
  kind: SelectionKind,
  shooting: TeamShooting | null,
  price: number
): FirstFgPregame {
  if (!shooting) {
    const p = devigSingle(price, FIRST_FG_HOLD);
    return {
      p,
      source: 'entered_price',
      detail: `${price > 0 ? '+' : ''}${price} de-vigged at ${FIRST_FG_HOLD * 100}% assumed hold (no team shooting stats)`,
    };
  }
  const rates = shootingRates(shooting);
  const three = pFirstFgThree(rates);
  const p = kind === 'made3' ? three : 1 - three;
  const shrunk =
    rates.w < 1
      ? `, shrunk ${pct(1 - rates.w)} toward the league (${shooting.games} games)`
      : ` (${shooting.games} games)`;
  return {
    p,
    source: 'team_stats',
    detail: `${shooting.team} season: 3PA/FGA ${pct(rates.r)}, 3P% ${pct(rates.p3)}, 2P% ${pct(rates.p2)}${shrunk} -> first FG a 3 ${pct(three)}`,
  };
}

export interface FirstFgEval {
  outcome: { win: number; push: number };
  status: LegStatus;
  model: string;
  inputs: Record<string, number | string | null>;
}

/**
 * A made2 / made3 leg now: decided by the team's first made field goal as
 * soon as there is one (the game may go on), else the pregame P. A game
 * called off is void; a final with no field goal for the team stays open
 * (settle by hand).
 */
export function evaluateFirstFg(
  kind: SelectionKind,
  team: string | null,
  state: GameState,
  firstFgs: FirstFieldGoal[] | undefined,
  pregame: number,
  sameTeam: (a: string, b: string) => boolean
): FirstFgEval {
  if (state.cancelled)
    return {
      outcome: { win: 0, push: 1 },
      status: 'void',
      model: 'first_fg_type',
      inputs: { note: 'game cancelled' },
    };
  const fg = team ? firstFgs?.find((f) => sameTeam(f.team, team)) : undefined;
  if (fg) {
    const won = (fg.points === 3) === (kind === 'made3');
    return {
      outcome: { win: won ? 1 : 0, push: 0 },
      status: won ? 'won' : 'lost',
      model: 'first_fg_type',
      inputs: {
        firstFgPoints: fg.points,
        period: fg.period,
        clock: fg.clock,
        play: fg.text,
      },
    };
  }
  return {
    outcome: { win: pregame, push: 0 },
    status: 'open',
    model: 'first_fg_type',
    inputs: {
      pregame,
      ...(state.status === 'final'
        ? {
            note: 'final with no field goal found for the team: settle by hand',
          }
        : {}),
    },
  };
}
