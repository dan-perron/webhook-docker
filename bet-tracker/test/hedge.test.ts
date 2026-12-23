import fs from 'node:fs';
import vm from 'node:vm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createBet, getBet, listBets } from '../src/db/bets.js';
import { openDb, type Db } from '../src/db/client.js';
import { bets, events, legs } from '../src/db/schema.js';
import type { BetInput } from '../src/domain/betInput.js';
import type { Sport } from '../src/domain/types.js';
import { createProviders } from '../src/gamestate/registry.js';
import {
  findMarkets,
  KalshiClient,
  kalshiCodes,
  type GameRef,
  type HttpGet,
  type KalshiMarket,
} from '../src/hedge/kalshi.js';
import {
  estimatedBookDecimal,
  hedgeAt,
  worstPrice,
  worstPriceLabel,
} from '../src/hedge/math.js';
import { HedgeService, type HedgeCheck } from '../src/hedge/service.js';
import {
  getBankroll,
  getHedgeSettings,
  setBankroll,
  setHedgeSettings,
} from '../src/hedge/settings.js';
import { createMcpServer, type Services } from '../src/mcp/server.js';
import { americanToDecimal } from '../src/odds/math.js';
import { OddsApiClient } from '../src/odds/oddsApi.js';
import { Tracker } from '../src/tracker/tracker.js';
import { fakeFetcher, fixture } from './helpers/fixtures.js';
import { recordingNotifier, scoreService } from './helpers/scores.js';
import { PARAMS } from './helpers/states.js';

// Hedging a parlay's last leg. Kalshi fixtures are recorded responses,
// trimmed (test/fixtures/kalshi/README.md); tests set only prices on them.

// 1180 is only this example's bankroll: the app has no default.
const EXAMPLE = { payout: 111.46, p: 0.2404, bankroll: 1180, fee: 0.5 };

describe('hedge math', () => {
  it('+298: stake 28.01, cost 1.71, worth 0.96, LET IT RIDE', () => {
    const h = hedgeAt(EXAMPLE, americanToDecimal(298));
    // 111.46 / 3.98; 28.005 - 26.795 + 0.5; 111.46^2 x .2404 x .7596 / 2360
    expect(h.stake).toBeCloseTo(28.005, 3);
    expect(h.cost).toBeCloseTo(1.71, 2);
    expect(h.worth).toBeCloseTo(0.96, 2);
    expect(h.verdict).toBe('LET IT RIDE');
  });

  it('+315: HEDGE', () => {
    expect(hedgeAt(EXAMPLE, americanToDecimal(315)).verdict).toBe('HEDGE');
  });

  it('the worst price is about +309, and it is itself a hedge', () => {
    const w = worstPrice(EXAMPLE);
    // 111.46 / (26.795 + 0.961 - 0.5) = 4.0894
    expect(w).toMatchObject({ kind: 'price', american: 309 });
    const at = (a: number) => hedgeAt(EXAMPLE, americanToDecimal(a)).verdict;
    expect(at(309)).toBe('HEDGE');
    expect(at(308)).toBe('LET IT RIDE');
  });

  it('favorites round to the better price too', () => {
    const i = { payout: 200, p: 0.7, bankroll: 1000, fee: 0.5 };
    const w = worstPrice(i);
    if (w.kind !== 'price') throw new Error(w.kind);
    expect(w.american).toBeLessThan(-100);
    const at = (a: number) => hedgeAt(i, americanToDecimal(a)).verdict;
    expect(at(w.american)).toBe('HEDGE');
    expect(at(w.american - 1)).toBe('LET IT RIDE');
  });

  it('no price works when the fee outweighs payout x p + worth', () => {
    // 10 x 0.02 + ~0.001 < 0.5
    const w = worstPrice({ payout: 10, p: 0.02, bankroll: 1000, fee: 0.5 });
    expect(worstPriceLabel(w)).toBe('no price works');
  });

  it('the estimated book price is 0.945 / p, or none at 1 or less', () => {
    expect(estimatedBookDecimal(0.25)).toBeCloseTo(3.78);
    expect(estimatedBookDecimal(0.95)).toBeNull();
  });

  it('public/hedge.js computes the same numbers', () => {
    const ctx = vm.createContext({});
    vm.runInContext(
      fs.readFileSync(new URL('../public/hedge.js', import.meta.url), 'utf8'),
      ctx
    );
    const compute = (
      ctx as {
        hedgeCompute: (
          i: object,
          a: number
        ) => { cost: number; worth: number; worst: string; verdict: string };
      }
    ).hedgeCompute;
    for (const payout of [12, 111.46, 900])
      for (const p of [0.02, 0.2404, 0.5, 0.81, 0.97])
        for (const bankroll of [150, 5000])
          for (const fee of [0, 0.5])
            for (const a of [-2500, -110, 100, 298, 1200]) {
              const i = { payout, p, bankroll, fee };
              const js = compute({ ...i, parlayCost: 10 }, a);
              const ts = hedgeAt(i, americanToDecimal(a));
              expect(js.cost).toBeCloseTo(ts.cost, 9);
              expect(js.worth).toBeCloseTo(ts.worth, 9);
              expect(js.verdict).toBe(ts.verdict);
              expect(js.worst).toBe(worstPriceLabel(worstPrice(i)));
            }
  });
});

// --- Matching -----------------------------------------------------------------

const marketsOf = (f: string) =>
  fixture<{ markets: KalshiMarket[] }>(`kalshi/${f}`).markets;

const game = (over: Partial<GameRef>): GameRef => ({
  sport: 'nba',
  // 9:00 PM Central on Dec 23 = 10:00 PM Eastern
  startTime: '2026-12-24T03:00:00.000Z',
  homeName: 'Los Angeles Lakers',
  awayName: 'Denver Nuggets',
  homeAbbr: 'LAL',
  awayAbbr: 'DEN',
  ...over,
});

describe('findMarkets', () => {
  const dec23 = marketsOf('nba-20261223-open.json');

  it('maps home and away to each team’s own market', () => {
    expect(findMarkets(game({}), dec23)).toEqual({
      home: 'KXNBAGAME-26DEC23DENLAL-LAL',
      away: 'KXNBAGAME-26DEC23DENLAL-DEN',
    });
  });

  it('follows our home/away, not the ticker order, when a game is swapped', () => {
    expect(
      findMarkets(
        game({
          homeName: 'Denver Nuggets',
          awayName: 'Los Angeles Lakers',
          homeAbbr: 'DEN',
          awayAbbr: 'LAL',
        }),
        dec23
      )
    ).toEqual({
      home: 'KXNBAGAME-26DEC23DENLAL-DEN',
      away: 'KXNBAGAME-26DEC23DENLAL-LAL',
    });
  });

  it('translates abbreviations and uses the Eastern date (DALGSW, Dec 22)', () => {
    const g = game({
      // Dec 23 in UTC, Dec 22 in New York
      startTime: '2026-12-23T03:30:00.000Z',
      homeName: 'Golden State Warriors',
      awayName: 'Dallas Mavericks',
      homeAbbr: 'GS',
      awayAbbr: 'DAL',
    });
    const list = marketsOf('nba-20261222-dalgsw.json');
    expect(findMarkets(g, list)).toEqual({
      home: 'KXNBAGAME-26DEC22DALGSW-GSW',
      away: 'KXNBAGAME-26DEC22DALGSW-DAL',
    });
    // The same teams another day are another game.
    expect(
      findMarkets({ ...g, startTime: '2026-12-25T03:30:00.000Z' }, list)
    ).toBeNull();
  });

  it('no match: null', () => {
    expect(
      findMarkets(game({ homeName: 'Utah Jazz', homeAbbr: 'UTAH' }), dec23)
    ).toBeNull();
  });

  it('college teams match by name', () => {
    const g = game({
      sport: 'ncaab',
      startTime: '2026-12-24T01:00:00.000Z',
      homeName: 'Seton Hall Pirates',
      awayName: "St. John's Red Storm",
      homeAbbr: 'HALL',
      awayAbbr: 'SJU',
    });
    expect(findMarkets(g, marketsOf('ncaab-20261223-open.json'))).toEqual({
      home: 'KXNCAAMBGAME-26DEC23SJUHALL-HALL',
      away: 'KXNCAAMBGAME-26DEC23SJUHALL-SJU',
    });
    expect(
      findMarkets(
        {
          ...g,
          sport: 'ncaaf',
          startTime: '2026-12-31T00:30:00.000Z',
          homeName: 'Utah Utes',
          awayName: 'Miami Hurricanes',
        },
        marketsOf('ncaaf-open.json')
      )
    ).toEqual({
      home: 'KXNCAAFGAME-26DEC30MIAUTAH-UTAH',
      away: 'KXNCAAFGAME-26DEC30MIAUTAH-MIA',
    });
  });

  it('fights match by fighter', () => {
    expect(
      findMarkets(
        game({
          sport: 'mma',
          startTime: '2026-12-13T00:00:00.000Z',
          homeName: 'King Green',
          awayName: 'Jared Gordon',
          homeAbbr: null,
          awayAbbr: null,
        }),
        marketsOf('ufc-20261212-settled.json')
      )
    ).toEqual({
      home: 'KXUFCFIGHT-26DEC12GREGOR-GRE',
      away: 'KXUFCFIGHT-26DEC12GREGOR-GOR',
    });
  });

  it('a doubleheader goes by the time in the ticker; without one, no guess', () => {
    const pair = (event: string): KalshiMarket[] =>
      ['MIL', 'TB'].map((t) => ({
        ticker: `${event}-${t}`,
        event_ticker: event,
        status: 'active',
        yes_sub_title: t,
      }));
    const g = game({
      sport: 'mlb',
      startTime: '2026-07-04T23:10:00.000Z', // 7:10 PM Eastern
      homeName: 'Tampa Bay Rays',
      awayName: 'Milwaukee Brewers',
      homeAbbr: 'TB',
      awayAbbr: 'MIL',
    });
    expect(
      findMarkets(g, [
        ...pair('KXMLBGAME-26JUL041310MILTB'),
        ...pair('KXMLBGAME-26JUL041910MILTB'),
      ])?.home
    ).toBe('KXMLBGAME-26JUL041910MILTB-TB');
    expect(
      findMarkets(g, [
        ...pair('KXMLBGAME-26JUL04MILTB'),
        ...pair('KXMLBGAME-26JUL04MILTBG2'),
      ])
    ).toBeNull();
  });

  // Our abbreviations: ESPN's team lists, and the MLB Stats API's.
  const OURS: Partial<Record<Sport, string>> = {
    nba: 'ATL BKN BOS CHA CHI CLE DAL DEN DET GS HOU IND LAC LAL MEM MIA MIL MIN NO NY OKC ORL PHI PHX POR SA SAC TOR UTAH WSH',
    nfl: 'ARI ATL BAL BUF CAR CHI CIN CLE DAL DEN DET GB HOU IND JAX KC LAC LAR LV MIA MIN NE NO NYG NYJ PHI PIT SEA SF TB TEN WSH',
    nhl: 'ANA BOS BUF CAR CBJ CGY CHI COL DAL DET EDM FLA LA MIN MTL NJ NSH NYI NYR OTT PHI PIT SEA SJ STL TB TOR UTA VAN VGK WPG WSH',
    mlb: 'ATH ATL AZ BAL BOS CHC CIN CLE COL CWS DET HOU KC LAA LAD MIA MIL MIN NYM NYY PHI PIT SD SEA SF STL TB TEX TOR WSH',
    // Houston has no Kalshi market yet.
    wnba: 'ATL CHI DAL GS IND LA LV MIN NY PHX POR SEA TOR WSH',
  };
  it.each(Object.entries(OURS))(
    '%s: every team maps to its own real code',
    (sport, abbrs) => {
      const real = fixture<Record<string, string[]>>('kalshi/team-codes.json')[
        sport
      ]!;
      const used = abbrs.split(' ').map((a) => {
        const hits = kalshiCodes(sport as Sport, a).filter((c) =>
          real.includes(c)
        );
        expect(hits, a).not.toEqual([]);
        return hits;
      });
      const flat = used.flat();
      expect(new Set(flat).size).toBe(flat.length);
    }
  );
});

// --- Client -------------------------------------------------------------------

const respond = (
  body: unknown,
  status = 200,
  headers: Record<string, string> = {}
) => ({
  ok: status === 200,
  status,
  headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
  json: async () => body,
});

describe('KalshiClient', () => {
  let clock = 0;
  const now = () => new Date(clock);
  beforeEach(() => {
    clock = Date.parse('2026-12-24T03:30:00.000Z');
  });

  it('follows pagination', async () => {
    const urls: string[] = [];
    const get: HttpGet = async (url) => {
      urls.push(url);
      return respond(
        url.includes('cursor=abc')
          ? { markets: [{ ticker: 'B' }], cursor: '' }
          : { markets: [{ ticker: 'A' }], cursor: 'abc' }
      );
    };
    const list = await new KalshiClient('https://k', get, now).openMarkets(
      'KXNBAGAME'
    );
    expect(list.map((m) => m.ticker)).toEqual(['A', 'B']);
    expect(urls[0]).toBe(
      'https://k/markets?series_ticker=KXNBAGAME&status=open&limit=1000'
    );
    expect(urls).toHaveLength(2);
  });

  it('backs off on 429, longer each time, without sending', async () => {
    let sent = 0;
    let status = 429;
    const get: HttpGet = async () => {
      sent++;
      return respond(fixture('kalshi/market-nba-denlal-lal.json'), status);
    };
    const k = new KalshiClient('https://k', get, now);
    const ask = () => k.quote('KXNBAGAME-26DEC23DENLAL-LAL');
    await expect(ask()).rejects.toThrow('429');
    clock += 4_000;
    await expect(ask()).rejects.toThrow('backing off');
    expect(sent).toBe(1);
    clock += 1_000; // 5 s: try again, refused again -> 10 s
    await expect(ask()).rejects.toThrow('rate limited');
    clock += 9_000;
    await expect(ask()).rejects.toThrow('backing off');
    expect(sent).toBe(2);
    clock += 1_000;
    status = 200;
    await expect(ask()).resolves.toMatchObject({ active: true });
  });

  it('a price is as old as the cache allows; 0 and 1 are nobody quoting', async () => {
    const get: HttpGet = async () =>
      respond(
        {
          market: {
            ticker: 'T',
            status: 'active',
            yes_bid_dollars: '0.0000',
            yes_ask_dollars: '0.0300',
          },
        },
        200,
        { 'cache-control': 'public, max-age=5' }
      );
    const q = await new KalshiClient('https://k', get, now).quote('T');
    expect(q).toMatchObject({ bid: null, ask: 0.03 });
    expect(q.asOf.getTime()).toBe(clock - 5_000);
  });
});

// --- Service ------------------------------------------------------------------

const TIP = '2026-12-24T03:00:00.000Z';
const NOW = new Date('2026-12-24T03:30:00.000Z');
const LAL = 'KXNBAGAME-26DEC23DENLAL-LAL';
const DEN = 'KXNBAGAME-26DEC23DENLAL-DEN';

let db: Db;
let clock: Date;
let prices: Record<string, [string, string]>;
let requested: string[];
let failing: boolean;

const now = () => clock;
const later = (seconds: number) => {
  clock = new Date(clock.getTime() + seconds * 1000);
};

const kalshi = () =>
  new KalshiClient(
    'https://k',
    async (url) => {
      requested.push(url);
      if (failing) return respond({}, 503);
      if (url.includes('series_ticker='))
        return respond(fixture('kalshi/nba-20261223-open.json'));
      const ticker = url.split('/').pop()!;
      const [bid, ask] = prices[ticker]!;
      return respond({
        market: {
          ticker,
          event_ticker: '',
          status: 'active',
          yes_sub_title: '',
          yes_bid_dollars: bid,
          yes_ask_dollars: ask,
        },
      });
    },
    now
  );

const service = (opts: { configured?: boolean; quietHours?: string } = {}) => {
  const push = recordingNotifier(opts.configured ?? true);
  const hedge = new HedgeService(db, kalshi(), {
    notifier: push.notifier,
    quietHours: opts.quietHours ?? '',
    timeZone: 'America/Chicago',
    clickUrl: 'https://djperron.com/bets/hedge',
    now,
  });
  return { hedge, sent: push.sent };
};

const leg = (a: string, b: string, team: string) => ({
  sport: 'nba' as const,
  eventDate: '2026-12-23',
  participants: [a, b] as [string, string],
  market: 'moneyline' as const,
  selection: { kind: 'team' as const, team },
  price: -150,
});

/** Heat (won) + Nuggets at the Lakers (open), like a real one of Dan's. */
function parlay(over: Partial<BetInput> = {}): number {
  const b = createBet(db, {
    book: 'FanDuel',
    stake: 20,
    price: 457,
    statedPayout: 111.46,
    feeCents: 50,
    legs: [
      leg('Miami Heat', 'Chicago Bulls', 'Miami Heat'),
      leg('Denver Nuggets', 'Los Angeles Lakers', 'Denver Nuggets'),
    ],
    ...over,
  });
  const [heat, nuggets] = b.legs;
  db.update(legs).set({ status: 'won' }).where(eq(legs.id, heat!.id)).run();
  db.update(legs)
    .set({
      eventId: 'espn:nba:1',
      matchStatus: 'matched',
      side: 'away',
      pWin: 0.7,
      pPush: 0,
    })
    .where(eq(legs.id, nuggets!.id))
    .run();
  return b.bet.id;
}

/** A settled bet: $10 at +100 with a 50-cent fee. */
function settled(status: 'won' | 'lost' | 'push' | 'void', at: Date) {
  const b = createBet(db, {
    book: 'FanDuel',
    stake: 10,
    price: 100,
    feeCents: 50,
    legs: [{ ...leg('A', 'B', 'A'), price: 100 }],
  });
  db.update(bets)
    .set({ status, settledAt: at.toISOString() })
    .where(eq(bets.id, b.bet.id))
    .run();
  db.update(legs).set({ status }).where(eq(legs.betId, b.bet.id)).run();
}

beforeEach(() => {
  db = openDb(':memory:');
  clock = NOW;
  requested = [];
  failing = false;
  // Midpoint 0.24
  prices = { [LAL]: ['0.2300', '0.2500'], [DEN]: ['0.7500', '0.7700'] };
  db.insert(events)
    .values({
      id: 'espn:nba:1',
      sport: 'nba',
      provider: 'espn',
      providerEventId: '1',
      startTime: TIP,
      homeName: 'Los Angeles Lakers',
      awayName: 'Denver Nuggets',
      homeAbbr: 'LAL',
      awayAbbr: 'DEN',
      status: 'in',
    })
    .run();
});

describe('which bets qualify', () => {
  it('every leg won but an open moneyline; hedge side is my opponent', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    const { hedge } = service();
    const c = await hedge.freshCheck(id);
    expect(c).toMatchObject({
      status: 'ok',
      myTeam: 'Denver Nuggets',
      hedgeTeam: 'Los Angeles Lakers',
      quote: { ticker: LAL, spread: 0.02 },
      payout: 111.46,
    });
    expect(c.p).toBeCloseTo(0.24);
    // Our model is shown beside it, not used: 1 - 0.7
    expect(c.modelP).toBeCloseTo(0.3);
  });

  it('backing the home team hedges with the away team', async () => {
    const id = parlay({
      legs: [
        leg('Miami Heat', 'Chicago Bulls', 'Miami Heat'),
        leg('Denver Nuggets', 'Los Angeles Lakers', 'Los Angeles Lakers'),
      ],
    });
    setBankroll(db, 1000, now());
    // A stored side left wrong by a home/away swap doesn't matter.
    const c = await service().hedge.freshCheck(id);
    expect(c.hedgeTeam).toBe('Denver Nuggets');
    expect(c.quote!.ticker).toBe(DEN);
  });

  const reason = (id: number) => service().hedge.check(id).reason;
  it('not: bonus bets, singles, two open legs, a pushed leg, 3-way, spreads', () => {
    expect(reason(parlay({ bonusBet: true }))).toBe('a bonus bet');
    const two = parlay();
    db.update(legs).set({ status: 'open' }).where(eq(legs.betId, two)).run();
    expect(reason(two)).toBe('2 legs are still open');
    const pushed = parlay();
    db.update(legs)
      .set({ status: 'push' })
      .where(eq(legs.id, getBet(db, pushed)!.legs[0]!.id))
      .run();
    expect(reason(pushed)).toBe('a leg did not win');
    for (const set of [
      { market: 'spread' as const, line: 3 },
      { market: 'moneyline3way' as const, sport: 'soccer' as const },
      { sport: 'soccer' as const },
    ]) {
      const id = parlay();
      db.update(legs)
        .set(set)
        .where(eq(legs.id, getBet(db, id)!.legs[1]!.id))
        .run();
      expect(reason(id)).toBe('the last leg is not a two-way moneyline');
    }
    expect(reason(999)).toBe('bet 999 not found');
  });

  it('not once the game is over', () => {
    const id = parlay();
    db.update(events).set({ status: 'final' }).run();
    expect(reason(id)).toBe('the game is over');
  });
});

describe('no reliable price, no verdict', () => {
  const at = { bookPrice: 900 };
  const noVerdict = (c: HedgeCheck, why: RegExp) => {
    expect(c.status).toBe('no_reliable_price');
    expect(c.reason).toMatch(/^no reliable price/);
    expect(c.reason).toMatch(why);
    expect(c.p).toBeNull();
    expect(c.currentValue).toBeNull();
    expect(c.worst).toBeUndefined();
    expect(c.atBookPrice).toBeUndefined();
  };

  it('stale: over 20 s old', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    const { hedge } = service();
    await hedge.freshCheck(id);
    later(20);
    expect(hedge.check(id, at).status).toBe('ok');
    later(1);
    noVerdict(hedge.check(id, at), /21s old/);
    // Kalshi down: the old price isn't revived.
    failing = true;
    noVerdict(await hedge.freshCheck(id, at), /21s old/);
  });

  it('spread over 4 cents (4 is fine)', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    prices[LAL] = ['0.2200', '0.2600'];
    expect((await service().hedge.freshCheck(id, at)).status).toBe('ok');
    prices[LAL] = ['0.2200', '0.2700'];
    noVerdict(await service().hedge.freshCheck(id, at), /spread is 5¢/);
  });

  it('one-sided, or no market for the game', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    prices[LAL] = ['0.0000', '0.0300'];
    noVerdict(await service().hedge.freshCheck(id, at), /two-sided/);
    db.update(events).set({ awayAbbr: 'UTAH' }).run();
    noVerdict(await service().hedge.freshCheck(id, at), /no matching/);
  });
});

describe('bankroll', () => {
  it('a bet settled after it was set moves it; one settled before does not', () => {
    settled('won', new Date(NOW.getTime() - 60_000));
    setBankroll(db, 1000, NOW);
    expect(getBankroll(db)).toMatchObject({
      current: 1000,
      betsSettledSince: 0,
    });
    const after = new Date(NOW.getTime() + 60_000);
    settled('won', after); // +10 - 0.50
    expect(getBankroll(db)!.current).toBe(1009.5);
    settled('lost', after); // -10 - 0.50
    expect(getBankroll(db)!.current).toBe(999);
    settled('push', after); // stake back, fee gone
    settled('void', after);
    expect(getBankroll(db)).toMatchObject({
      current: 998,
      entered: 1000,
      settledSince: -2,
      betsSettledSince: 4,
    });
    // Entering it again starts over.
    setBankroll(db, 1500, new Date(NOW.getTime() + 120_000));
    expect(getBankroll(db)).toMatchObject({
      current: 1500,
      betsSettledSince: 0,
    });
  });

  it('the hedge math uses the current bankroll', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    const { hedge } = service();
    const before = await hedge.freshCheck(id);
    // 111.46^2 x 0.24 x 0.76 / 2000
    expect(before.worth).toBeCloseTo(1.13, 2);
    settled('lost', new Date(NOW.getTime() + 1));
    // ... / (2 x 989.50)
    expect(hedge.check(id).bankroll!.current).toBe(989.5);
    expect(hedge.check(id).worth).toBeCloseTo(1.15, 2);
  });

  it('never set: asked for; no verdict and no alert', async () => {
    const id = parlay({ statedPayout: 900 });
    const { hedge, sent } = service();
    const c = await hedge.freshCheck(id, { bookPrice: 900 });
    expect(c).toMatchObject({ status: 'needs_bankroll', bankroll: null });
    expect(c.atBookPrice).toBeUndefined();
    requested = [];
    await hedge.tick();
    expect(sent).toEqual([]);
    expect(requested).toEqual([]);
  });

  it('gone to zero or below: the same', async () => {
    const id = parlay();
    setBankroll(db, 5, now());
    settled('lost', new Date(NOW.getTime() + 1));
    expect((await service().hedge.freshCheck(id)).status).toBe(
      'needs_bankroll'
    );
  });
});

describe('at the book’s price', () => {
  it('gives both results after both stakes and all fees', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    const c = await service().hedge.freshCheck(id, { bookPrice: 315 });
    // stake 111.46 / 4.15 = 26.86; parlay cost 20 + 0.50
    expect(c.atBookPrice).toMatchObject({ stake: 26.86, verdict: 'HEDGE' });
    // 111.46 - 20.50 - 26.86 - 0.50
    expect(c.atBookPrice!.ifParlayWins).toBeCloseTo(63.6, 2);
    expect(c.atBookPrice!.ifHedgeWins).toBeCloseTo(63.6, 1);
  });

  it('a book’s own fee counts; others use the default', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    setHedgeSettings(db, {
      defaultFee: 0.5,
      bookFees: { caesars: 0 },
      alerts: true,
    });
    const { hedge } = service();
    await hedge.freshCheck(id);
    expect(hedge.check(id, { book: 'Caesars' }).fee).toBe(0);
    expect(hedge.check(id, { book: 'fanduel' }).fee).toBe(0.5);
  });
});

describe('polling', () => {
  const quotes = () => requested.filter((u) => u.endsWith(LAL)).length;

  it('nothing without a qualifying bet, even with the screen open', async () => {
    setBankroll(db, 1000, now());
    const { hedge } = service();
    hedge.watch(null);
    await hedge.tick();
    expect(requested).toEqual([]);
  });

  it('every 30 s for alerts, every 5 s with the screen open', async () => {
    parlay();
    setBankroll(db, 1e6, now()); // too rich to need a hedge: no alert
    const { hedge } = service();
    const run = async (seconds: number) => {
      const before = quotes();
      for (let i = 0; i < seconds; i += 5) {
        later(5);
        await hedge.tick();
      }
      return quotes() - before;
    };
    await hedge.tick();
    expect(quotes()).toBe(1);
    expect(await run(60)).toBe(2);
    const close = hedge.watch(null);
    await new Promise((r) => setTimeout(r, 0));
    expect(await run(60)).toBe(12);
    close();
    expect(await run(60)).toBe(2);
    // The series list was read once: the ticker is known after that.
    expect(requested.filter((u) => u.includes('series_ticker'))).toHaveLength(
      1
    );
  });

  it('nothing with alerts off and no screen open', async () => {
    parlay();
    setBankroll(db, 1000, now());
    setHedgeSettings(db, { ...getHedgeSettings(db), alerts: false });
    await service().hedge.tick();
    expect(requested).toEqual([]);
  });
});

describe('alert', () => {
  // $900 at p 0.24, bankroll 1000: D = 0.945 / 0.24 = 3.9375, stake 228.57,
  // cost 228.57 - 216 + 0.50 = 13.07, worth 900^2 x .1824 / 2000 = 73.87
  const big = () => parlay({ statedPayout: 900 });

  it('once per ticket, with the worst price, across restarts', async () => {
    const id = big();
    setBankroll(db, 1000, now());
    const { hedge, sent } = service();
    await hedge.tick();
    expect(sent).toHaveLength(1);
    // 900 / (216 + 73.872 - 0.5) = 3.1102 -> +212
    expect(sent[0]).toMatchObject({
      kind: 'hedge',
      title: '🛡 Hedge Los Angeles Lakers only at +212 or better',
    });
    expect(hedge.check(id).worst!.label).toBe('+212');
    later(30);
    await hedge.tick();
    const again = service();
    await again.hedge.tick();
    expect(sent).toHaveLength(1);
    expect(again.sent).toEqual([]);
  });

  it('not when the estimate fails, or the price is not reliable', async () => {
    parlay(); // 111.46: cost 2.06 > worth 1.13
    setBankroll(db, 1000, now());
    const small = service();
    await small.hedge.tick();
    expect(small.sent).toEqual([]);
    big();
    prices[LAL] = ['0.2000', '0.2800'];
    const wide = service();
    await wide.hedge.tick();
    expect(wide.sent).toEqual([]);
  });

  it('a failed push, quiet hours or no push set up do not use it up', async () => {
    big();
    setBankroll(db, 1000, now());
    const off = service({ configured: false });
    await off.hedge.tick();
    // 9:30 PM Central
    const quiet = service({ quietHours: '21:00-07:00' });
    await quiet.hedge.tick();
    expect(quiet.sent).toEqual([]);
    const broken = new HedgeService(db, kalshi(), {
      notifier: {
        configured: true,
        send: async () => {
          throw new Error('ntfy -> 500');
        },
      },
      quietHours: '',
      timeZone: 'America/Chicago',
      now,
    });
    await broken.tick();
    const ok = service();
    await ok.hedge.tick();
    expect(ok.sent).toHaveLength(1);
  });
});

// --- MCP and web --------------------------------------------------------------

function services(hedge: HedgeService): Services {
  const providers = createProviders(fakeFetcher({}).fetcher);
  const tracker = new Tracker(db, providers, {
    params: PARAMS,
    polling: { liveSeconds: 30, scheduledSeconds: 600 },
    now,
  });
  return {
    db,
    providers,
    tracker,
    scores: scoreService(db, providers, tracker, { now }),
    hedge,
    odds: new OddsApiClient(db, {
      apiKey: '',
      baseUrl: 'x',
      regions: 'us',
      cacheSeconds: 60,
    }),
    confirmAboveCost: 3,
  };
}

describe('hedge_check', () => {
  it('returns the screen’s numbers and is read-only', async () => {
    const id = parlay();
    setBankroll(db, 1000, now());
    const { hedge } = service();
    const client = new Client({ name: 't', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(services(hedge)).connect(a);
    await client.connect(b);
    const tool = (await client.listTools()).tools.find(
      (t) => t.name === 'hedge_check'
    )!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    const count = listBets(db).length;
    const res = await client.callTool({
      name: 'hedge_check',
      arguments: { betId: id, bookPrice: 298 },
    });
    const c = JSON.parse(
      (res.content as { text: string }[])[0]!.text
    ) as HedgeCheck;
    expect(c).toEqual(
      JSON.parse(JSON.stringify(hedge.check(id, { bookPrice: 298 })))
    );
    expect(c.atBookPrice!.verdict).toBe('LET IT RIDE');
    expect(listBets(db)).toHaveLength(count);
  });
});

describe('hedge pages', () => {
  let app: ReturnType<typeof createApp>;
  let hedge: HedgeService;
  let cookie: string;
  beforeEach(async () => {
    hedge = service().hedge;
    app = createApp(services(hedge), {
      appToken: 'tok',
      publicOrigin: 'https://djperron.com',
      now,
    });
    const res = await post('/login', { app_token: 'tok' }, '');
    cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  });
  const post = async (path: string, body: Record<string, string>, c = cookie) =>
    app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: c,
      },
      body: new URLSearchParams(body).toString(),
    });
  const get = async (path: string) =>
    (await app.request(path, { headers: { cookie } })).text();

  it('needs a session', async () => {
    for (const p of ['/hedge', '/hedge/1', '/hedge/1/events', '/hedge/1/log'])
      expect((await app.request(p)).status).toBe(302);
    expect((await post('/hedge/bankroll', { amount: '5' }, '')).status).toBe(
      302
    );
    expect(getBankroll(db)).toBeNull();
  });

  it('asks for the bankroll, then shows it, the price and the answer', async () => {
    const id = parlay();
    await hedge.freshCheck(id);
    const empty = await get(`/hedge/${id}`);
    expect(empty).toContain('Enter your bankroll');
    expect(empty).not.toContain('Hedge only at');
    expect(
      (await post('/hedge/bankroll', { amount: 'lots', back: '/hedge' })).status
    ).toBe(400);
    const res = await post('/hedge/bankroll', {
      amount: '$1,000',
      back: `/hedge/${id}`,
    });
    expect(res.headers.get('location')).toBe(`/hedge/${id}`);
    const html = await get(`/hedge/${id}`);
    expect(html).toContain('Bankroll <strong>$1,000.00</strong>');
    expect(html).toMatch(/Set to \$1,000\.00, <time/);
    expect(html).toMatch(/Hedge only at \+\d+ or better/);
    expect(html).toContain('Kalshi 23¢ / 25¢');
    expect(html).toContain('24.0%');
    // 111.46 x 0.76
    expect(html).toContain('$84.71');
    expect(html).toContain('For comparison only, our model');
    expect(await get('/hedge')).toContain(`href="/hedge/${id}"`);
    // The ticket on the Bets page links here.
    expect(await get('/')).toContain(`href="/hedge/${id}"`);
  });

  it('never redirects off-site', async () => {
    const res = await post('/hedge/bankroll', {
      amount: '1000',
      back: 'https://evil.example/hedge',
    });
    expect(res.headers.get('location')).toBe('/hedge');
  });

  it('streams updates and polls only while open', async () => {
    const id = parlay();
    const res = await app.request(`/hedge/${id}/events`, {
      headers: { cookie },
    });
    const reader = res.body!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain('event: update');
    await new Promise((r) => setTimeout(r, 0));
    later(5);
    expect((await hedge.tick()).polled).toEqual([id]);
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 0));
    later(60);
    expect((await hedge.tick()).polled).toEqual([]);
  });

  it('logs the hedge as a noted live single, once', async () => {
    const id = parlay();
    const form = await get(`/hedge/${id}/log?book=Caesars&price=315`);
    expect(form).toContain('value="+315"');
    expect(form).toContain('value="26.86"');
    const fields = {
      book: 'Caesars',
      price: '+315',
      stake: '26.86',
      fee: '0.50',
    };
    expect(
      (await post(`/hedge/${id}/log`, { ...fields, price: '50' })).status
    ).toBe(400);
    await post(`/hedge/${id}/log`, fields);
    await post(`/hedge/${id}/log`, fields); // double tap
    const logged = listBets(db).filter((b) => b.bet.id !== id);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.bet).toMatchObject({
      betType: 'single',
      stakeCents: 2686,
      priceAmerican: 315,
      feeCents: 50,
      placedLive: true,
      notes: `Hedge of bet #${id}`,
    });
    expect(logged[0]!.legs[0]).toMatchObject({
      market: 'moneyline',
      selectionTeam: 'Los Angeles Lakers',
    });
  });

  it('saves the settings', async () => {
    parlay();
    expect(await get('/settings')).toContain('FanDuel fee');
    await post('/settings/hedge', { defaultFee: '0.25', 'fee:fanduel': '0.5' });
    expect(getHedgeSettings(db)).toEqual({
      defaultFee: 0.25,
      bookFees: { fanduel: 0.5 },
      alerts: false,
    });
  });
});
