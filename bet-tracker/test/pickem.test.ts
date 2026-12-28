import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { appConfig } from '../src/config.js';
import {
  createPickem,
  getBet,
  settleBet,
  settleLeg,
  updateBet,
} from '../src/db/bets.js';
import { openDb, type Db } from '../src/db/client.js';
import {
  legInputSchema,
  pickemInputSchema,
  type PickemInput,
  type PickInput,
} from '../src/domain/betInput.js';
import { winPayout } from '../src/domain/payout.js';
import { valueBet } from '../src/domain/value.js';
import { createProviders } from '../src/gamestate/registry.js';
import type { PlayerStatLine, PlayerStats } from '../src/gamestate/types.js';
import { matchLegs } from '../src/matching/service.js';
import { createMcpServer, type Services } from '../src/mcp/server.js';
import {
  evaluateProp,
  normalMean,
  normalOverUnder,
  type PropLeg,
  type PropParams,
} from '../src/models/props.js';
import { OddsApiClient } from '../src/odds/oddsApi.js';
import { Tracker } from '../src/tracker/tracker.js';
import { betViewById, portfolio, type BetView } from '../src/tracker/views.js';
import { fakeFetcher } from './helpers/fixtures.js';
import { scoreService } from './helpers/scores.js';
import { PARAMS, state } from './helpers/states.js';

// NFL yardage props and Pick6 entries. Recorded ESPN data: Lions @ Panthers
// 10/4 final (Goff 412 passing yards, Gibbs 46 rushing and 4 catches, Young
// 329 passing, Hubbard 122 rushing with 2 rushing TDs, Reed 0 catches for 0
// yards) and Bears @ Packers 10/11 at 1:53 of the 2nd quarter (Love 100
// passing yards, Watson a TD catch).

// Round SDs, so the expected numbers below can be checked by hand.
const NFL: Partial<PropParams> = {
  nfl: {
    sd: {
      passing_yards: 60,
      rushing_yards: 30,
      receiving_yards: 30,
      receptions: 2,
    },
  },
};

const OVER = 'over the line, settles at final';

// Φ from a normal table.
const PHI = { 0.5: 0.6915, 1: 0.8413, 2: 0.9772 };

const line = (stats: PlayerStatLine['stats'], name = 'A Back') => ({
  name,
  team: 'Home',
  stats,
});
const box = (players: PlayerStatLine[], final = false): PlayerStats => ({
  final,
  players,
  touchdowns: [],
  fetchedAt: '2026-10-04T20:00:00.000Z',
});
const rush = (over: Partial<PropLeg> = {}): PropLeg => ({
  propType: 'rushing_yards',
  player: 'A Back',
  team: 'Home',
  kind: 'over',
  line: 60.5,
  ...over,
});
const live = (f: number) => state('nfl', { fractionRemaining: f });
const fin = state('nfl', { status: 'final', fractionRemaining: 0 });

describe('NFL yardage model', () => {
  it('backs the pregame mean out of the line and P(over)', () => {
    expect(normalMean(60.5, 0.5, 30)).toBeCloseTo(60.5, 6);
    // Φ⁻¹(0.8413) = 1: one SD above the line.
    expect(normalMean(60.5, PHI[1], 30)).toBeCloseTo(90.5, 1);
  });

  it('live: stat so far + mean x game left, SD x sqrt(game left)', () => {
    // 45 yards with 1/4 left at a pregame mean of 60.5: 45 + 15.125 =
    // 60.125 expected, SD 30 x 0.5 = 15; z = (60.125 - 60.5)/15 = -0.025,
    // Φ(-0.025) = 0.4900.
    const r = evaluateProp(
      rush(),
      live(0.25),
      box([line({ rushingYards: 45 })]),
      0.5,
      NFL
    );
    expect(r.status).toBe('open');
    expect(r.outcome.win).toBeCloseTo(0.49, 3);
    expect(r.inputs).toMatchObject({
      'rushing yards': 45,
      pregameMean: 60.5,
      expectedFinal: 60.1,
      sd: 15,
    });
  });

  it('More and Less at the start of the game are the pregame P', () => {
    for (const kind of ['over', 'under'] as const) {
      const r = evaluateProp(
        rush({ kind }),
        live(1),
        box([line({ rushingYards: 0 })]),
        0.6,
        NFL
      );
      expect(r.outcome.win).toBeCloseTo(0.6, 6);
    }
  });

  it('yardage going down: past the line is not settled, and P falls with it', () => {
    // 1/16 left: SD 30/4 = 7.5, still to come 60.5/16 = 3.78.
    const at = (yds: number) =>
      evaluateProp(
        rush(),
        live(1 / 16),
        box([line({ rushingYards: yds })]),
        0.5,
        NFL
      );
    const ahead = at(64);
    const after = at(58);
    // 64 is past 60.5: P = 1 while it stays there, but still open.
    expect(ahead).toMatchObject({
      status: 'open',
      model: 'prop_live',
      outcome: { win: 1, push: 0 },
      inputs: { note: OVER },
    });
    // 58 -> (61.78 - 60.5)/7.5 = 0.171, Φ = 0.568.
    expect(after.outcome.win).toBeCloseTo(0.568, 2);
    expect(after.inputs.note).toBeUndefined();
    // Final below the line after having been above it: lost.
    expect(
      evaluateProp(
        rush(),
        fin,
        box([line({ rushingYards: 58 })], true),
        0.5,
        NFL
      ).status
    ).toBe('lost');
  });

  it('just over the line with lots of time left: Less 0, More 1, open', () => {
    for (const [propType, key, ln, now] of [
      ['passing_yards', 'passingYards', 268.5, 269],
      ['rushing_yards', 'rushingYards', 60.5, 61],
      ['receiving_yards', 'receivingYards', 60.5, 61],
      ['receptions', 'receptions', 4.5, 5],
    ] as const)
      for (const kind of ['over', 'under'] as const)
        expect(
          evaluateProp(
            rush({ propType, kind, line: ln }),
            live(0.75),
            box([line({ [key]: now })]),
            0.5,
            NFL
          )
        ).toMatchObject({
          status: 'open',
          model: 'prop_live',
          outcome: { win: kind === 'over' ? 1 : 0, push: 0 },
          inputs: { note: OVER },
        });
  });

  it('back under the line: Less is priced normally again', () => {
    const at = (yds: number) =>
      evaluateProp(
        rush({ kind: 'under' }),
        live(1 / 16),
        box([line({ rushingYards: yds })]),
        0.5,
        NFL
      );
    expect(at(62).outcome.win).toBe(0);
    // 58 -> 1 - Φ(0.171) = 0.432 (the More case is worked below).
    expect(at(58).outcome.win).toBeCloseTo(0.432, 2);
    expect(at(58).inputs.note).toBeUndefined();
  });

  it('exactly on a whole-number line: Less can only push', () => {
    // 60 yards, line 60, 1/4 left: mean 60 + 15 = 75, SD 15. More needs 61+:
    // Φ((75 - 60.5)/15) = Φ(0.967) = 0.833; the rest is the push.
    const at = (kind: 'over' | 'under') =>
      evaluateProp(
        rush({ kind, line: 60 }),
        live(0.25),
        box([line({ rushingYards: 60 })]),
        0.5,
        NFL
      );
    expect(at('under').outcome.win).toBe(0);
    expect(at('under').outcome.push).toBeCloseTo(0.167, 2);
    expect(at('over').outcome.win).toBeCloseTo(0.833, 2);
    expect(at('over').inputs.note).toBeUndefined();
  });

  it('stays open until ESPN marks the box score final', () => {
    const r = evaluateProp(
      rush(),
      fin,
      box([line({ rushingYards: 90 })], false),
      0.5,
      NFL
    );
    expect(r.status).toBe('open');
    expect(r.outcome.win).toBe(1);
  });

  it('keeps negative yardage below zero', () => {
    const r = evaluateProp(
      rush({ kind: 'under', line: 0.5 }),
      fin,
      box([line({ rushingYards: -3 })], true),
      0.5,
      NFL
    );
    expect(r.status).toBe('won');
    expect(r.inputs['rushing yards']).toBe(-3);
  });

  it('receptions past the line are 1 / 0, settled at final', () => {
    const leg = rush({ propType: 'receptions', line: 4.5 });
    const players = [line({ receptions: 5 })];
    const over = evaluateProp(leg, live(0.5), box(players), 0.5, NFL);
    expect(over).toMatchObject({ status: 'open', outcome: { win: 1 } });
    const under = evaluateProp(
      { ...leg, kind: 'under' },
      live(0.5),
      box(players),
      0.5,
      NFL
    );
    expect(under).toMatchObject({ status: 'open', outcome: { win: 0 } });
  });

  it('a whole-number line can push', () => {
    // SD 1, mean on the line: P(±0.5) = 2 Φ(0.5) - 1 = 0.383.
    const o = normalOverUnder('over', 60, 60, 1);
    expect(o.push).toBeCloseTo(2 * PHI[0.5] - 1, 3);
    expect(o.win).toBeCloseTo(1 - PHI[0.5], 3);
    expect(normalOverUnder('under', 60, 60, 0).push).toBe(1);
  });

  it('no SD configured is an error, and the app config has all four', () => {
    expect(() =>
      evaluateProp(rush(), live(0.5), box([line({ rushingYards: 1 })]), 0.5)
    ).toThrow(/no SD configured/);
    expect(Object.keys(appConfig.props.nfl!.sd).sort()).toEqual([
      'passing_yards',
      'receiving_yards',
      'receptions',
      'rushing_yards',
    ]);
  });

  it('sportsbook legs take over/under with a line', () => {
    const leg = {
      sport: 'nfl',
      eventDate: '2026-10-04',
      participants: ['Detroit Lions', 'Carolina Panthers'],
      market: 'player_prop',
      prop: {
        type: 'passing_yards',
        player: 'Jared Goff',
        team: 'Detroit Lions',
      },
      selection: { kind: 'over' },
      line: 250.5,
      price: -110,
    };
    expect(legInputSchema.safeParse(leg).success).toBe(true);
    expect(legInputSchema.safeParse({ ...leg, line: undefined }).success).toBe(
      false
    );
  });
});

describe('Pick6 touchdown picks', () => {
  const td = (kind: 'over' | 'under', pick6 = true): PropLeg => ({
    propType: 'anytime_td',
    player: 'A Back',
    team: 'Home',
    kind,
    line: 0.5,
    pick6,
  });
  const returned = box([line({ kickReturnTouchdowns: 1 })], true);

  it('return TDs do not count; they still do for a sportsbook bet', () => {
    expect(evaluateProp(td('over'), fin, returned, 0.5).status).toBe('lost');
    expect(evaluateProp(td('under'), fin, returned, 0.5).status).toBe('won');
    expect(
      evaluateProp({ ...td('over', false), kind: 'yes' }, fin, returned, 0.5)
        .status
    ).toBe('won');
  });

  it('a return TD play does not count either, but shows he played', () => {
    const stats: PlayerStats = {
      ...box([], true),
      touchdowns: [
        {
          type: 'Kickoff Return Touchdown',
          text: 'A Back 98 Yd Kickoff Return',
          scorer: 'A Back',
          team: 'Home',
          period: 1,
          clock: '1:00',
        },
      ],
    };
    expect(evaluateProp(td('over'), fin, stats, 0.5).status).toBe('lost');
  });

  it('Less live: pregame^f, and 0 once he scores', () => {
    // 0.64^0.5 = 0.8.
    expect(
      evaluateProp(td('under'), live(0.5), box([line({})]), 0.64).outcome.win
    ).toBeCloseTo(0.8, 12);
    expect(
      evaluateProp(
        td('under'),
        live(0.5),
        box([line({ rushingTouchdowns: 1 })]),
        0.64
      ).outcome.win
    ).toBe(0);
    expect(
      evaluateProp(
        td('under'),
        live(0.5),
        box([line({ rushingTouchdowns: 1 })]),
        0.64
      )
    ).toMatchObject({ status: 'open', inputs: { note: OVER } });
  });
});

// --- Entries ----------------------------------------------------------------

const routes: Record<string, string> = {};
let db: Db;
let clock: Date;
let tracker: Tracker;
let providers: ReturnType<typeof createProviders>;
let services: Services;

const PRE = {
  'football/nfl/scoreboard?dates=20261004': 'espn/nfl-20261004-pre.json',
};
const FINAL = {
  'football/nfl/scoreboard?dates=20261004': 'espn/nfl-20261004-final.json',
  'football/nfl/summary?event=401872978':
    'espn/summary-nfl-401872978-final.json',
};
const LIVE = {
  'football/nfl/scoreboard?dates=20261011': 'espn/nfl-20261011-live.json',
  'football/nfl/summary?event=401872990':
    'espn/summary-nfl-401872990-live.json',
};
const useRoutes = (r: Record<string, string>) => {
  for (const k of Object.keys(routes)) delete routes[k];
  Object.assign(routes, r);
};

beforeEach(() => {
  useRoutes(PRE);
  db = openDb(':memory:');
  providers = createProviders(fakeFetcher(routes).fetcher);
  clock = new Date('2026-10-04T15:00:00.000Z');
  tracker = new Tracker(db, providers, {
    params: PARAMS,
    props: NFL,
    polling: { liveSeconds: 30, scheduledSeconds: 600 },
    now: () => clock,
  });
  services = {
    db,
    providers,
    tracker,
    scores: scoreService(db, providers, tracker),
    odds: new OddsApiClient(db, {
      apiKey: '',
      baseUrl: 'x',
      regions: 'us',
      cacheSeconds: 60,
    }),
    confirmAboveCost: 3,
  };
});

const LIONS = 'Detroit Lions';
const PANTHERS = 'Carolina Panthers';
const pick = (
  player: string,
  team: string,
  stat: PickInput['stat'],
  side: 'more' | 'less',
  line: number,
  over: Partial<PickInput> = {}
): PickInput => ({
  sport: 'nfl',
  eventDate: '2026-10-04',
  participants: [LIONS, PANTHERS],
  player,
  team,
  stat,
  side,
  line,
  ...over,
});
/** A pick on the 10/11 game, in progress on the recorded board. */
const watson = (over: Partial<PickInput> = {}): PickInput =>
  pick('Christian Watson', 'Green Bay Packers', 'anytime_td', 'more', 0.5, {
    eventDate: '2026-10-11',
    participants: ['Chicago Bears', 'Green Bay Packers'],
    ...over,
  });
const goffLess = pick('Jared Goff', LIONS, 'passing_yards', 'less', 250.5);
const goffMore = pick('Jared Goff', LIONS, 'passing_yards', 'more', 250.5);
const gibbsLess = pick('Jahmyr Gibbs', LIONS, 'rushing_yards', 'less', 60.5);
const reed = (side: 'more' | 'less') =>
  pick("Ja'seem Reed", PANTHERS, 'receiving_yards', side, 0.5);

const entry = (
  picks: PickInput[],
  over: Partial<PickemInput> = {}
): PickemInput => ({
  type: 'pickem',
  book: 'DraftKings',
  placedAt: '2026-10-04T14:00:00Z',
  stake: 10,
  minPayout: 60,
  picks,
  ...over,
});

async function add(input: PickemInput) {
  const b = createPickem(db, input);
  await matchLegs(
    db,
    providers,
    b.legs.map((l) => l.id)
  );
  return b.bet.id;
}
const view = (id: number) => betViewById(db, getBet(db, id)!);
async function finish(routesNow: Record<string, string> = FINAL) {
  useRoutes(routesNow);
  clock = new Date('2026-10-04T21:30:00.000Z');
  await tracker.tick();
}

describe('Pick6 input', () => {
  it('defaults: multiplier 1, pregameP 0.5, a Gimme 0.99', () => {
    const p = pickemInputSchema.parse(
      entry([goffLess, { ...gibbsLess, gimme: true }])
    );
    expect(p.picks[0]).toMatchObject({
      multiplier: 1,
      pregameP: 0.5,
      gimme: false,
    });
    expect(p.picks[1]).toMatchObject({ pregameP: 0.99, gimme: true });
  });

  it('takes 2 to 8 picks and no American odds', () => {
    const ok = (x: unknown) => pickemInputSchema.safeParse(x).success;
    expect(ok(entry([goffLess]))).toBe(false);
    expect(ok(entry(Array(8).fill(goffLess)))).toBe(true);
    expect(ok(entry(Array(9).fill(goffLess)))).toBe(false);
    expect(ok({ ...entry([goffLess, gibbsLess]), price: 500 })).toBe(false);
    expect(ok({ ...entry([goffLess, gibbsLess]), statedPayout: 60 })).toBe(
      false
    );
    expect(ok(entry([goffLess, { ...gibbsLess, sport: 'nba' }]))).toBe(false);
    expect(ok(entry([goffLess, watson({ line: 1.5 })]))).toBe(false);
  });
});

describe('Pick6 value', () => {
  it('product of the entered P, same game included; flags the shared game', async () => {
    const id = await add(
      entry([
        { ...goffLess, pregameP: 0.6 },
        { ...gibbsLess, pregameP: 0.5 },
      ])
    );
    await tracker.tick();
    const v = view(id);
    // 0.6 x 0.5 = 0.3; 0.3 x $60 = $18; EV 18 - 10 = $8.
    expect(v.now).toMatchObject({
      source: 'pick_product',
      pWin: 0.3,
      value: 18,
      ev: 8,
    });
    expect(v.atPlacement).toMatchObject({ pWin: 0.3, ev: 8 });
    expect(v).toMatchObject({
      type: 'pickem',
      label: '2-pick Pick6',
      priceAmerican: null,
      pickem: { minPayout: 60, picksShareGame: true, actualPayout: null },
    });
    expect(v.legs[0]).toMatchObject({
      selection: 'Jared Goff Less 250.5 passing yards',
      priceAmerican: null,
      pick: { side: 'less', pregameP: 0.6, multiplier: 1, gimme: false },
    });
    expect(v.atClose).toBeNull();
    expect(getBet(db, id)!.legs[0]!.priorSource).toBe('entered_p');
    // Read models that walk every bet cope with an entry without odds.
    expect(portfolio(db).open).toMatchObject({ count: 1, ev: 8 });
  });

  it('is valued before its picks are matched', () => {
    const { bet } = createPickem(
      db,
      entry([
        { ...goffLess, pregameP: 0.6 },
        { ...gibbsLess, pregameP: 0.5 },
      ])
    );
    expect(view(bet.id).now).toMatchObject({ pWin: 0.3, ev: 8 });
    expect(view(bet.id).pickem!.picksShareGame).toBe(true);
  });

  it('picks on different games are not flagged', async () => {
    useRoutes({ ...PRE, ...LIVE });
    const id = await add(entry([goffLess, watson()]));
    expect(view(id).pickem!.picksShareGame).toBe(false);
  });

  it('a winnings boost multiplies the whole payout: 6x + 50% = 9x', () => {
    const bet = {
      betType: 'pickem' as const,
      stakeCents: 1000,
      priceAmerican: 0,
      boostPct: 50,
      boostedPriceAmerican: null,
      statedPayoutCents: 6000,
    };
    expect(winPayout(bet, [])).toEqual({ cents: 9000, source: 'minimum' });
    // 46%: $87.60.
    expect(winPayout({ ...bet, boostPct: 46 }, []).cents).toBe(8760);
    const half = {
      priceAmerican: 0,
      status: 'open' as const,
      outcome: { win: 0.5, push: 0 },
      eventId: 'x',
    };
    // 0.25 x $90 = $22.50, less the $10 stake.
    expect(valueBet(bet, [half, half])).toMatchObject({
      pWin: 0.25,
      valueCents: 2250,
      evCents: 1250,
      pWinSource: 'pick_product',
    });
  });
});

describe('Pick6 settlement', () => {
  it('wins when every pick has won; a Less pick settles at the final', async () => {
    // Gibbs 46 rushing (Less 60.5), Goff 412 passing (More 250.5).
    const id = await add(entry([gibbsLess, goffMore], { boostPct: 50 }));
    await finish();
    const v = view(id);
    expect(v.legs.map((l) => l.status)).toEqual(['won', 'won']);
    expect(v.legs[0]!.prop!.stat).toEqual({ name: 'rushing yards', value: 46 });
    expect(v).toMatchObject({ status: 'won', payout: 90, now: { ev: 80 } });
  });

  it('a pick exactly at 0 stats: Less wins, More loses', async () => {
    const less = await add(entry([reed('less'), goffMore]));
    const more = await add(entry([reed('more'), goffMore]));
    await finish();
    expect(view(less)).toMatchObject({ status: 'won' });
    expect(view(less).legs[0]!.prop!.stat!.value).toBe(0);
    expect(view(more)).toMatchObject({ status: 'lost', now: { ev: -10 } });
  });

  it('one missed pick loses the entry with another game still on', async () => {
    useRoutes({ ...PRE, ...LIVE });
    const id = await add(entry([goffLess, watson()]));
    await finish({ ...FINAL, ...LIVE });
    const v = view(id);
    expect(v.legs.map((l) => l.status)).toEqual(['lost', 'open']);
    expect(v).toMatchObject({ status: 'lost', now: { pWin: 0, ev: -10 } });
  });

  it('a same-game entry stays open mid-game with the product of live P', async () => {
    useRoutes(LIVE);
    clock = new Date('2026-10-11T18:20:00.000Z');
    const id = await add(
      entry([
        watson(),
        watson({ player: 'Jordan Love', stat: 'passing_yards', line: 220.5 }),
      ])
    );
    await tracker.tick();
    const v = view(id);
    // Watson has his TD (P = 1), so the entry is Love's P.
    expect(v.legs[0]).toMatchObject({ status: 'open', pWin: 1 });
    expect(v.legs[1]!.prop!.stat!.value).toBe(100);
    expect(v.now.pWin).toBe(v.legs[1]!.pWin);
    expect(v.now.pWin).toBeGreaterThan(0.1);
    expect(v.now.pWin).toBeLessThan(0.9);
    expect(v.status).toBe('open');
  });

  it('no box score line: flagged, open, valued on the other picks', async () => {
    const id = await add(
      entry([pick('Nobody Atall', LIONS, 'receptions', 'more', 2.5), goffMore])
    );
    await finish();
    const v = view(id);
    expect(v.status).toBe('open');
    expect(v.legs[0]).toMatchObject({
      status: 'open',
      model: 'prop_unverified',
      pick: { dropped: true },
    });
    expect(v.pickem).toMatchObject({
      needsSettling: true,
      droppedLegIds: [v.legs[0]!.id],
    });
    expect(v.now.pWin).toBe(1);

    // Voiding the pick by hand still doesn't win the entry: the payout is
    // Dan's to enter, and a recompute keeps his result.
    settleLeg(db, v.legs[0]!.id, 'void');
    expect(view(id)).toMatchObject({
      status: 'open',
      pickem: { needsSettling: true },
    });
    settleBet(db, id, 'won', 30);
    tracker.recomputeBet(id);
    expect(view(id)).toMatchObject({
      status: 'won',
      payout: 30,
      payoutSource: 'actual',
      now: { value: 30, ev: 20 },
    });
  });

  it('a dropped pick does not save an entry with a miss', async () => {
    const id = await add(
      entry([pick('Nobody Atall', LIONS, 'receptions', 'more', 2.5), goffLess])
    );
    await finish();
    expect(view(id)).toMatchObject({ status: 'lost', now: { ev: -10 } });
    expect(view(id).pickem!.needsSettling).toBeUndefined();
  });

  it('an actual payout on a settled win keeps its settle time', async () => {
    const id = await add(entry([gibbsLess, goffMore]));
    await finish();
    const at = view(id).settledAt;
    expect(at).not.toBeNull();
    settleBet(db, id, 'won', 64.5);
    expect(view(id)).toMatchObject({
      settledAt: at,
      payout: 64.5,
      now: { ev: 54.5 },
      // What it was worth when placed doesn't move with what it paid.
      atPlacement: { ev: 5 },
    });
    updateBet(db, id, { actualPayout: null });
    expect(view(id).payout).toBe(60);
    expect(() => settleBet(db, id, 'lost', 5)).toThrow(/result won/);
  });
});

describe('Pick6 over MCP and the web page', () => {
  /** The open bets page, logged in. */
  const page = async () => {
    const app = createApp(services, {
      appToken: 't',
      publicOrigin: 'https://djperron.com',
      now: () => clock,
    });
    const login = await app.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ app_token: 't' }).toString(),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    return (await app.request('/', { headers: { cookie } })).text();
  };
  let call: <T>(
    name: string,
    args: Record<string, unknown>
  ) => Promise<{ isError: boolean; text: string; data: T }>;
  beforeEach(async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(services).connect(a);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
    call = async <T>(name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[])[0]!.text;
      return {
        isError: !!r.isError,
        text,
        data: (r.isError ? null : JSON.parse(text)) as T,
      };
    };
  });

  it('add_bet links promos and keeps origin, token and notes', async () => {
    const promo = await call<{ id: number }>('add_promo', {
      book: 'DraftKings',
      name: 'Pick6 50% Winnings Boost',
      kind: 'profit_boost',
      boostPct: 50,
    });
    expect(promo.isError, promo.text).toBe(false);
    const promoId =
      promo.data.id ??
      (promo.data as unknown as { promo: { id: number } }).promo.id;
    const r = await call<{ bet: BetView; matching: unknown }>('add_bet', {
      ...entry([goffLess, gibbsLess]),
      boostPct: 50,
      origin: 'recommended',
      tokenInfo: '50% boost',
      notes: 'n',
      promoIds: [promoId],
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.data.matching).toBe('all legs matched');
    expect(r.data.bet).toMatchObject({
      type: 'pickem',
      payout: 90,
      boost: { pct: 50, kind: 'winnings_boost', unboostedPayout: 60 },
      origin: 'recommended',
      tokenInfo: '50% boost',
      notes: 'n',
      promoIds: [promoId],
    });
  });

  it('refuses mixed shapes', async () => {
    const e = entry([goffLess, gibbsLess]);
    expect((await call('add_bet', { ...e, price: 500 })).isError).toBe(true);
    const { type: _t, ...untyped } = e;
    expect((await call('add_bet', untyped)).text).toMatch(/type "pickem"/);
  });

  it('settle_bet takes the actual payout; update_leg the pregame P', async () => {
    const id = await add(entry([gibbsLess, goffMore]));
    const legId = getBet(db, id)!.legs[0]!.id;
    const u = await call<BetView>('update_leg', {
      legId,
      fields: { pregameP: 0.8 },
    });
    // 0.8 x 0.5 x $60 = $24.
    expect(u.data.now).toMatchObject({ pWin: 0.4, value: 24 });
    expect(
      (await call('update_leg', { legId, fields: { price: 100 } })).isError
    ).toBe(true);
    const s = await call<BetView>('settle_bet', {
      id,
      result: 'won',
      actualPayout: 72.25,
    });
    expect(s.data).toMatchObject({ status: 'won', payout: 72.25 });
  });

  it('a pick over the line: note on the leg and page, entry open at 0', async () => {
    useRoutes(LIVE);
    clock = new Date('2026-10-11T18:20:00.000Z');
    // Love has 100 passing yards with the 2nd quarter still on.
    const id = await add(
      entry([
        watson({
          player: 'Jordan Love',
          stat: 'passing_yards',
          side: 'less',
          line: 99.5,
        }),
        watson(),
      ])
    );
    await tracker.tick();
    expect(view(id)).toMatchObject({ status: 'open', now: { pWin: 0 } });
    expect(view(id).legs[0]).toMatchObject({
      status: 'open',
      pWin: 0,
      prop: { note: OVER },
    });
    const html = await page();
    expect(html).toContain(`Jordan Love: 100 passing yards · ${OVER}`);
    expect(html).toContain(`Christian Watson: 1 TD · ${OVER}`);
  });

  it('the page shows each pick: More/Less, line, stat so far and P', async () => {
    useRoutes(LIVE);
    clock = new Date('2026-10-11T18:20:00.000Z');
    const id = await add(
      entry([
        watson({ player: 'Jordan Love', stat: 'passing_yards', line: 220.5 }),
        watson({ gimme: true }),
      ])
    );
    await tracker.tick();
    const html = await page();
    expect(html).toContain('Jordan Love More 220.5 passing yards');
    expect(html).toContain('Jordan Love: 100 passing yards');
    expect(html).toContain('Christian Watson More 0.5 rush+rec TDs');
    expect(html).toContain('Gimme');
    expect(html).toContain(`${(view(id).legs[0]!.pWin! * 100).toFixed(1)}%`);
    expect(html).toContain('Picks share a game');
    expect(html).toContain('Minimum payout $60');
  });
});
