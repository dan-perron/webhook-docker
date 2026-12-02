import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createBet, getBet } from '../src/db/bets.js';
import { openDb, type Db } from '../src/db/client.js';
import { legs, meta } from '../src/db/schema.js';
import { betInputSchema, type BetInput } from '../src/domain/betInput.js';
import { valueBet } from '../src/domain/value.js';
import {
  firstFieldGoals,
  parsePlayerStats,
  parseTeamShooting,
  type EspnSummaryStats,
  type EspnTeamStatistics,
} from '../src/gamestate/espn.js';
import { createProviders, type Providers } from '../src/gamestate/registry.js';
import { matchLegs } from '../src/matching/service.js';
import {
  firstFgPregame,
  pFirstFgThree,
  shootingRates,
} from '../src/models/firstFg.js';
import { OddsApiClient, type OddsFetch } from '../src/odds/oddsApi.js';
import { OddsPapiClient } from '../src/odds/oddsPapi.js';
import { closeMarket, type LegClose } from '../src/tracker/clv.js';
import { betProfit } from '../src/tracker/performance.js';
import { Tracker } from '../src/tracker/tracker.js';
import { betViewById, portfolio } from '../src/tracker/views.js';
import { fakeFetcher, fixture } from './helpers/fixtures.js';
import { PARAMS } from './helpers/states.js';

// DraftKings "Quick Hits" first field goal type (made2 / made3). Recorded
// ESPN data, trimmed (no network):
// - UMBC @ Army 12/2 (401912233), in progress at 19:08 of the 1st half:
//   Army's first field goal is a three (Dillon Watt, 19:30); UMBC has none
//   yet. Scoreboard, summary (header + all 5 plays) and Army's team
//   statistics (9 games).
// - Washington Adventist @ North Carolina A&T 12/1 (401921159), final: both
//   teams score first from the line; Washington Adventist's first field goal
//   is a 2 (18:12). The summary keeps only the first 31 plays (to 16:44 of
//   the 1st half), so A&T, whose first field goal comes later, has none in
//   this fixture: it stands in for a final with no field goal found.
//   Washington Adventist's team statistics (1 game, so shrunk).

const ARMY_STATS = 'espn/team-stats-ncaab-349.json';
const WAU_STATS = 'espn/team-stats-ncaab-50024.json';

const leg = (
  over: Partial<BetInput['legs'][number]> = {}
): BetInput['legs'][number] => ({
  sport: 'ncaab',
  eventDate: '2026-12-02',
  participants: ['UMBC', 'Army'],
  market: 'first_fg_type',
  selection: { kind: 'made2', team: 'Army' },
  price: -170,
  ...over,
});

/** The bet as placed on DraftKings (CBB Quick Hits 30% profit boost). */
const armyBet = (over: Partial<BetInput> = {}): BetInput => ({
  book: 'DraftKings',
  externalBetId: 'DK639318241114520063',
  placedAt: '2026-12-02T16:01:52Z',
  stake: 25,
  feeCents: 50,
  price: -170,
  boostPct: 30,
  boostKind: 'profit_boost',
  boostedPrice: -130,
  statedPayout: 44.25,
  origin: 'recommended',
  recommendedAt: '2026-12-02T16:00:00Z',
  tokenInfo: 'DK CBB Quick Hits 30% profit boost, $25 max',
  legs: [leg({ recommendedPrice: -170 })],
  ...over,
});

describe('first_fg_type input', () => {
  const issues = (l: Partial<BetInput['legs'][number]>) => {
    const r = betInputSchema.safeParse({
      book: 'DraftKings',
      stake: 10,
      price: l.price ?? -170,
      legs: [leg(l)],
    });
    return r.success ? [] : r.error.issues.map((i) => i.message);
  };

  it('takes made2 / made3 on a team, nba or ncaab, no line', () => {
    expect(issues({})).toEqual([]);
    expect(
      issues({ selection: { kind: 'made3', team: 'UMBC' }, price: 140 })
    ).toEqual([]);
    expect(
      issues({
        sport: 'nba',
        participants: ['Indiana Pacers', 'Cleveland Cavaliers'],
        selection: { kind: 'made2', team: 'Indiana Pacers' },
      })
    ).toEqual([]);
  });

  it('refuses other sports, kinds, lines and teams', () => {
    expect(issues({ sport: 'wnba' })).toEqual([
      'first_fg_type: nba, ncaab only',
    ]);
    expect(issues({ selection: { kind: 'team', team: 'Army' } })).toEqual([
      'first_fg_type selections: made2, made3',
    ]);
    expect(issues({ line: 0.5 })).toEqual(['first_fg_type takes no line']);
    expect(issues({ selection: { kind: 'made2' } })).toEqual([
      'first_fg_type needs selection.team',
    ]);
    expect(issues({ selection: { kind: 'made2', team: 'Navy' } })).toEqual([
      'selection.team "Navy" is not one of participants',
    ]);
    expect(
      issues({
        market: 'moneyline',
        selection: { kind: 'made2', team: 'Army' },
      })
    ).toEqual(['made2/made3 selections are for first_fg_type only']);
  });

  it('feeCents is whole, non-negative cents', () => {
    const fee = (feeCents: number) =>
      betInputSchema.safeParse({ ...armyBet(), feeCents }).success;
    expect(fee(50)).toBe(true);
    expect(fee(0)).toBe(true);
    expect(fee(-1)).toBe(false);
    expect(fee(0.5)).toBe(false);
  });
});

describe('pregame P(first made FG is a 3)', () => {
  const army = parseTeamShooting(
    fixture<EspnTeamStatistics>(ARMY_STATS),
    '349'
  )!;
  const wau = parseTeamShooting(
    fixture<EspnTeamStatistics>(WAU_STATS),
    '50024'
  )!;

  it('reads season totals from ESPN team statistics', () => {
    expect(army).toEqual({
      teamId: '349',
      team: 'Army Black Knights',
      games: 9,
      fga: 529,
      threePa: 244,
      threePm: 81,
      twoPa: 285,
      twoPm: 154,
    });
    expect(parseTeamShooting({}, '1')).toBeNull();
  });

  it('5+ games: r p3 / (r p3 + (1 - r) p2) from the team alone', () => {
    // r = 244/529, p3 = 81/244, p2 = 154/285; FGA = 3PA + 2PA, so
    // r p3 = 81/529 and (1 - r) p2 = 154/529: P(3) = 81 / 235 = 0.344681.
    const rates = shootingRates(army);
    expect(rates.w).toBe(1);
    expect(rates.r).toBeCloseTo(244 / 529, 12);
    expect(rates.p3).toBeCloseTo(81 / 244, 12);
    expect(rates.p2).toBeCloseTo(154 / 285, 12);
    expect(pFirstFgThree(rates)).toBeCloseTo(81 / 235, 12);
    const made2 = firstFgPregame('made2', army, -170);
    expect(made2.p).toBeCloseTo(154 / 235, 12); // 0.655319
    expect(made2.source).toBe('team_stats');
    expect(made2.detail).toBe(
      'Army Black Knights season: 3PA/FGA 46.1%, 3P% 33.2%, 2P% 54.0% (9 games) -> first FG a 3 34.5%'
    );
    expect(firstFgPregame('made3', army, 140).p).toBeCloseTo(81 / 235, 12);
  });

  it('under 5 games: each rate shrunk toward the league, w = games / 5', () => {
    // 1 game: w = 0.2 on own (r 8/51, p3 3/8, p2 22/43), 0.8 on the league
    // (0.41, 0.34, 0.52):
    //   r  = 0.2 x 0.156863 + 0.8 x 0.41 = 0.359373
    //   p3 = 0.2 x 0.375    + 0.8 x 0.34 = 0.347
    //   p2 = 0.2 x 0.511628 + 0.8 x 0.52 = 0.518326
    //   P(3) = 0.124702 / (0.124702 + 0.640627 x 0.518326) = 0.273017
    const rates = shootingRates(wau);
    expect(rates.w).toBeCloseTo(0.2, 12);
    expect(rates.r).toBeCloseTo(0.2 * (8 / 51) + 0.8 * 0.41, 12);
    expect(rates.p3).toBeCloseTo(0.2 * (3 / 8) + 0.8 * 0.34, 12);
    expect(rates.p2).toBeCloseTo(0.2 * (22 / 43) + 0.8 * 0.52, 12);
    expect(pFirstFgThree(rates)).toBeCloseTo(0.273017, 6);
    expect(firstFgPregame('made3', wau, 200).detail).toContain(
      'shrunk 80.0% toward the league (1 games)'
    );
  });

  it('no stats: the entered price de-vigged at a 7% assumed hold', () => {
    // -170: (170/270) / 1.07 = 0.588439
    const p = firstFgPregame('made2', null, -170);
    expect(p.p).toBeCloseTo(170 / 270 / 1.07, 12);
    expect(p.source).toBe('entered_price');
  });
});

describe('first made field goal from the play-by-play', () => {
  it('a three (Army); none yet for UMBC', () => {
    const s = fixture<EspnSummaryStats>(
      'espn/summary-ncaab-401912233-live.json'
    );
    expect(firstFieldGoals(s)).toEqual([
      {
        team: 'Army Black Knights',
        points: 3,
        period: 1,
        clock: '19:30',
        text: 'Dillon Watt makes 24-foot three point jumper (Ryan Curry assists)',
      },
    ]);
    // No player box score in the trimmed summary: plays alone are enough.
    expect(
      parsePlayerStats(s, '2026-12-02T16:10:00Z')!.firstFieldGoals
    ).toEqual(firstFieldGoals(s));
  });

  it('free throws first (a missed one is still typed MadeFreeThrow), then a 2', () => {
    // Washington Adventist: 19:11 FT missed, FT made, then misses (scored
    // plays only count: a missed layup carries scoreValue 2 too), then
    // Craig McCord Jr.'s layup at 18:12. A&T: two FTs at 16:57, no FG here.
    const s = fixture<EspnSummaryStats>(
      'espn/summary-ncaab-401921159-final.json'
    );
    expect(firstFieldGoals(s)).toEqual([
      {
        team: 'Washington Adventist Shock',
        points: 2,
        period: 1,
        clock: '18:12',
        text: 'Craig McCord Jr. makes driving layup',
      },
    ]);
  });
});

describe('fee in value and EV', () => {
  const bet = {
    stakeCents: 2500,
    priceAmerican: -170,
    boostPct: 30,
    boostedPriceAmerican: -130,
    statedPayoutCents: 4425,
    feeCents: 50,
  };
  const one = (status: 'open' | 'push', win: number) => [
    {
      priceAmerican: -170,
      status,
      outcome: { win, push: 0 },
      eventId: 'e',
    },
  ];

  it('EV is net of the fee; a push refunds the stake, not the fee', () => {
    // 0.6 x $44.25 = $26.55; ev = 26.55 - 25 - 0.50 = $1.05
    const v = valueBet(bet, one('open', 0.6));
    expect(v.valueCents).toBeCloseTo(2655, 9);
    expect(v.evCents).toBeCloseTo(105, 9);
    const push = valueBet(bet, one('push', 0));
    expect(push.valueCents).toBe(2500);
    expect(push.evCents).toBe(-50);
    // Without a fee: ev = value - stake.
    expect(valueBet({ ...bet, feeCents: null }, one('open', 0.6)).evCents).toBe(
      155
    );
  });
});

describe('Tracker: first field goal type', () => {
  let db: Db;
  let providers: Providers;
  let requested: string[];
  let routes: Record<string, string>;
  let clock: Date;

  const tracker = (clv?: ConstructorParameters<typeof Tracker>[2]['clv']) =>
    new Tracker(db, providers, {
      params: PARAMS,
      polling: { liveSeconds: 30, scheduledSeconds: 600 },
      now: () => clock,
      ...(clv ? { clv } : {}),
    });

  beforeEach(() => {
    db = openDb(':memory:');
    routes = {};
    const fake = fakeFetcher(routes);
    providers = createProviders(fake.fetcher);
    requested = fake.requested;
  });

  async function add(input: BetInput) {
    const b = createBet(db, input);
    await matchLegs(
      db,
      providers,
      b.legs.map((l) => l.id)
    );
    return b.bet.id;
  }
  const legOf = (betId: number) =>
    db.select().from(legs).where(eq(legs.betId, betId)).get()!;

  const army = () => {
    Object.assign(routes, {
      'mens-college-basketball/scoreboard?dates=20261202':
        'espn/ncaab-20261202-live.json',
      'mens-college-basketball/summary?event=401912233':
        'espn/summary-ncaab-401912233-live.json',
      'mens-college-basketball/teams/349/statistics': ARMY_STATS,
    });
    clock = new Date('2026-12-02T16:10:00.000Z');
  };

  it("Army's first FG is a 3: made2 lost and made3 won mid-game; one stats call", async () => {
    army();
    const made2 = await add(armyBet());
    const made3 = await add({
      book: 'DraftKings',
      stake: 10,
      price: 140,
      legs: [leg({ selection: { kind: 'made3', team: 'Army' }, price: 140 })],
    });
    expect(legOf(made2)).toMatchObject({
      matchStatus: 'matched',
      eventId: 'espn:ncaab:401912233',
      side: 'home',
    });
    const t = tracker();
    await t.tick();
    await t.tick();

    const l2 = legOf(made2);
    expect(l2.status).toBe('lost');
    expect(l2.pWinPlacement).toBeCloseTo(154 / 235, 12);
    expect(JSON.parse(l2.placementJson!)).toEqual({
      source: 'team_stats',
      detail:
        'Army Black Knights season: 3PA/FGA 46.1%, 3P% 33.2%, 2P% 54.0% (9 games) -> first FG a 3 34.5%',
    });
    expect(l2.priorSource).toBe('team_stats');
    const l3 = legOf(made3);
    expect(l3.status).toBe('won');
    expect(l3.pWinPlacement).toBeCloseTo(81 / 235, 12);

    // Settled while the game goes on.
    const v2 = betViewById(db, getBet(db, made2)!);
    expect(v2.status).toBe('lost');
    expect(v2.legs[0]!.live?.status).toBe('in');
    // Settled when the leg was decided, not at the (unfinished) game's end:
    // a null settledAt drops the bet from the settled tab and daily results.
    expect(v2.settledAt).toBe(clock.toISOString());
    expect(v2.settledAt).toBe(l2.evaluatedAt);
    expect(v2.legs[0]!.selection).toBe('Army first field goal: made 2');
    expect(v2.legs[0]!.firstFieldGoal).toEqual({
      points: 3,
      period: 1,
      clock: '19:30',
      play: 'Dillon Watt makes 24-foot three point jumper (Ryan Curry assists)',
    });
    expect(betViewById(db, getBet(db, made3)!).status).toBe('won');

    // Both legs on Army: one team statistics call for the day, cached.
    expect(
      requested.filter((u) => u.includes('/teams/349/statistics'))
    ).toHaveLength(1);
    const cached = db
      .select()
      .from(meta)
      .where(eq(meta.key, 'team_shooting:ncaab:Army Black Knights'))
      .get()!;
    expect(JSON.parse(cached.value)).toMatchObject({ day: '2026-12-02' });
  });

  it('evaluated before its stats were tried: waits for the next tick', async () => {
    // A bet added while a tick is past its stats step: evaluate (here via
    // recomputeBet, no fetches) must not lock in the entered-price fallback.
    army();
    const id = await add(armyBet());
    const t = tracker();
    t.recomputeBet(id);
    expect(legOf(id)).toMatchObject({
      status: 'open',
      pWinPlacement: null,
      evaluatedAt: null,
    });
    await t.tick();
    expect(legOf(id).status).toBe('lost');
    expect(legOf(id).priorSource).toBe('team_stats');
    expect(legOf(id).pWinPlacement).toBeCloseTo(154 / 235, 12);
  });

  it('the $0.50 fee: cost in EV and P&L, not stake', async () => {
    army();
    const id = await add(armyBet());
    const won = await add({
      book: 'DraftKings',
      stake: 10,
      price: 140,
      legs: [leg({ selection: { kind: 'made3', team: 'Army' }, price: 140 })],
    });
    await tracker().tick();
    const v = betViewById(db, getBet(db, id)!);
    expect(v.stake).toBe(25);
    expect(v.cashStake).toBe(25);
    expect(v.feeCents).toBe(50);
    expect(v.payout).toBe(44.25);
    // Lost: $0 back, ev = -25 - 0.50.
    expect(v.now.value).toBe(0);
    expect(v.now.ev).toBe(-25.5);
    // At placement: 154/235 x 44.25 - 25.50 = $3.4979
    expect(v.atPlacement!.ev).toBe(3.5);
    expect(betProfit(v)).toBe(-25.5);
    expect(betViewById(db, getBet(db, won)!).feeCents).toBeUndefined();
    // Staked excludes the fee; profit includes it: -25.50 + 14 = -11.50.
    const p = portfolio(db);
    expect(p.settled.staked).toBe(35);
    expect(p.settled.profit).toBe(-11.5);
  });

  it('first points a free throw, first FG a 2: made2 won; shrunk stats', async () => {
    Object.assign(routes, {
      'mens-college-basketball/scoreboard?dates=20261201':
        'espn/ncaab-20261201-final.json',
      'mens-college-basketball/summary?event=401921159':
        'espn/summary-ncaab-401921159-final.json',
      'mens-college-basketball/teams/50024/statistics': WAU_STATS,
    });
    clock = new Date('2026-12-02T03:00:00.000Z');
    const participants: [string, string] = [
      'Washington Adventist',
      'North Carolina A&T',
    ];
    const wau = await add({
      book: 'DraftKings',
      stake: 10,
      price: -250,
      legs: [
        leg({
          eventDate: '2026-12-01',
          participants,
          selection: { kind: 'made2', team: 'Washington Adventist' },
          price: -250,
        }),
      ],
    });
    // A&T has no field goal in the (truncated) plays of a final; and no
    // team statistics are served for it: entered price, 7% hold.
    const ncat = await add({
      book: 'DraftKings',
      stake: 10,
      price: -160,
      legs: [
        leg({
          eventDate: '2026-12-01',
          participants,
          selection: { kind: 'made2', team: 'North Carolina A&T' },
          price: -160,
        }),
      ],
    });
    await tracker().tick();

    const w = legOf(wau);
    expect(w.status).toBe('won');
    // made2 = 1 - 0.273017 (shrunk, see above).
    expect(w.pWinPlacement).toBeCloseTo(1 - 0.273017, 6);
    expect(JSON.parse(w.placementJson!).detail).toContain(
      'shrunk 80.0% toward the league (1 games)'
    );

    const n = legOf(ncat);
    expect(n.status).toBe('open');
    expect(n.pWinPlacement).toBeCloseTo(160 / 260 / 1.07, 12);
    expect(n.priorSource).toBe('entered_price');
    expect(JSON.parse(n.modelInputsJson!).note).toBe(
      'final with no field goal found for the team: settle by hand'
    );
    const nv = betViewById(db, getBet(db, ncat)!);
    expect(nv.status).toBe('open');
    expect(nv.now.source).toBe('entered_price');
  });

  describe('CLV: no market for it, stamped unsupported', () => {
    let calls: string[];
    const fetch: OddsFetch = async (url) => {
      calls.push(url);
      throw new Error(`unexpected odds call ${url}`);
    };
    const clv = (source: 'oddsapi' | 'oddspapi') => ({
      client: new OddsApiClient(db, {
        apiKey: 'k',
        baseUrl: 'http://odds',
        regions: 'us',
        cacheSeconds: 0,
        fetch,
      }),
      enabled: true,
      leadMinutes: 5,
      windowMinutes: 15,
      retrySeconds: 60,
      quotaFloor: 40,
      historical: false,
      source,
      papi: new OddsPapiClient({
        apiKey: 'p',
        baseUrl: 'http://papi',
        books: ['draftkings'],
        fetch,
        sleep: async () => {},
      }),
    });
    const closeOf = (betId: number) =>
      JSON.parse(legOf(betId).closeJson!) as LegClose;

    beforeEach(() => {
      calls = [];
    });

    it('closeMarket has none', () => {
      expect(
        closeMarket({ market: 'first_fg_type', sport: 'ncaab' })
      ).toBeNull();
    });

    it('Odds API snapshot path (closingSnapshots)', async () => {
      army();
      const id = await add(armyBet());
      await tracker(clv('oddsapi')).tick();
      expect(closeOf(id).source).toBe('unsupported');
      expect(calls).toEqual([]);
    });

    it('OddsPapi path (papiCloses)', async () => {
      army();
      const id = await add(armyBet());
      await tracker(clv('oddspapi')).papiCloses();
      expect(closeOf(id).source).toBe('unsupported');
      expect(calls).toEqual([]);
    });
  });
});
