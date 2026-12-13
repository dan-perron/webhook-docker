import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createBet, getBet, settleBet } from '../src/db/bets.js';
import { openDb, type Db } from '../src/db/client.js';
import { betInputSchema, type BetInput } from '../src/domain/betInput.js';
import { createProviders } from '../src/gamestate/registry.js';
import { matchLegs } from '../src/matching/service.js';
import { createMcpServer, type Services } from '../src/mcp/server.js';
import {
  DEFAULT_FUTURE_HOLD,
  futurePWin,
  setFutureHold,
} from '../src/models/futures.js';
import { OddsApiClient } from '../src/odds/oddsApi.js';
import { Tracker } from '../src/tracker/tracker.js';
import { betViews, type BetView } from '../src/tracker/views.js';
import { fakeFetcher } from './helpers/fixtures.js';
import { scoreService } from './helpers/scores.js';
import { PARAMS } from './helpers/states.js';

// Futures (market future): no event, no live model. Valued at the entered
// price de-vigged with the futures hold (default 15%), settled by hand.
// The bet: FanDuel, Utah to win the CFP national championship, +2200
// boosted 30% to +2900, $10 + $0.50 fee, payout $300.

const utah = (over: Partial<BetInput> = {}): BetInput => ({
  book: 'FanDuel',
  externalBetId: 'us-il:01m98z2xndfnqs0kwb0ycb9ptx',
  placedAt: '2026-12-07T13:18:00-06:00',
  stake: 10,
  price: 2200,
  boostPct: 30,
  boostKind: 'profit_boost',
  boostedPrice: 2900,
  statedPayout: 300,
  feeCents: 50,
  origin: 'recommended',
  legs: [
    {
      sport: 'ncaaf',
      market: 'future',
      future: {
        description: 'CFP national championship winner',
        selection: 'Utah',
        settlesOn: '2027-01-25',
      },
      price: 2200,
    },
  ],
  ...over,
});

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
});
afterEach(() => setFutureHold(DEFAULT_FUTURE_HOLD));

describe('future market', () => {
  it('validates: a future takes future {...}, not participants/selection/line', () => {
    expect(betInputSchema.safeParse(utah()).success).toBe(true);
    const leg = utah().legs[0]!;
    const bad = (l: object) =>
      betInputSchema.safeParse(utah({ legs: [{ ...leg, ...l }] as never }))
        .success;
    expect(bad({ future: undefined })).toBe(false);
    expect(bad({ participants: ['Utah', 'Field'] })).toBe(false);
    expect(bad({ line: 1.5 })).toBe(false);
    expect(
      bad({ future: { description: 'x', selection: 'y', settlesOn: 'Jan 25' } })
    ).toBe(false);
    // ...and other markets still need participants, eventDate and selection.
    expect(
      betInputSchema.safeParse(
        utah({
          price: -110,
          legs: [{ sport: 'nfl', market: 'moneyline', price: -110 }] as never,
        })
      ).success
    ).toBe(false);
  });

  it('stores description/selection/settle date and is never matched', async () => {
    const { bet, legs } = createBet(db, utah());
    expect(legs[0]).toMatchObject({
      market: 'future',
      eventLabel: 'CFP national championship winner',
      selectionKind: 'yes',
      selectionTeam: 'Utah',
      eventDate: '2027-01-25',
      matchStatus: 'unmatched',
    });
    const { fetcher, requested } = fakeFetcher({});
    expect(await matchLegs(db, createProviders(fetcher))).toEqual([]);
    expect(requested).toEqual([]);
    expect(bet.feeCents).toBe(50);
  });

  it('values at the entered price de-vigged with the 15% futures hold', () => {
    createBet(db, utah());
    const [v] = betViews(db);
    // +2200: implied 100 / 2300 = 0.0434783; / 1.15 = 0.0378072
    // value = 0.0378072 x $300 (stated payout) = $11.342
    // ev = 11.342 - (10 stake + 0.50 fee) = $0.842
    expect(v!.now.pWin).toBeCloseTo(0.0378, 4);
    expect(v!.now.value).toBeCloseTo(11.34, 2);
    expect(v!.now.ev).toBeCloseTo(0.84, 2);
    expect(v!.now.source).toBe('entered_price');
    expect(v!.futureLegIds).toEqual([v!.legs[0]!.id]);
    expect(v!.unmatchedLegIds).toBeUndefined();
    expect(v!.atPlacement!.pWin).toBeCloseTo(0.0378, 4);
    expect(v!.label).toBe('Utah (future)');
    expect(v!.legs[0]!.future).toEqual({
      description: 'CFP national championship winner',
      selection: 'Utah',
      settlesOn: '2027-01-25',
    });
  });

  it('the hold is configurable', () => {
    setFutureHold(0.25);
    // 0.0434783 / 1.25 = 0.0347826
    expect(futurePWin(2200)).toBeCloseTo(0.0347826, 6);
    expect(() => setFutureHold(1)).toThrow();
  });

  it('settles by hand: the leg takes the result', () => {
    const { bet } = createBet(db, utah());
    const won = settleBet(db, bet.id, 'won')!;
    expect(won.bet.status).toBe('won');
    expect(won.legs[0]!.status).toBe('won');
    // $300 back - $10.50 out
    expect(betViews(db)[0]!.now.ev).toBeCloseTo(289.5, 9);
  });
});

describe('MCP: futures', () => {
  let client: Client;
  let tracker: Tracker;
  beforeEach(async () => {
    const providers = createProviders(fakeFetcher({}).fetcher);
    tracker = new Tracker(db, providers, {
      params: PARAMS,
      polling: { liveSeconds: 30, scheduledSeconds: 600 },
    });
    const s: Services = {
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
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(s).connect(a);
    client = new Client({ name: 'test', version: '1' });
    await client.connect(b);
  });
  const call = async <T>(name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]!.text;
    return {
      isError: !!r.isError,
      text,
      data: (r.isError ? null : JSON.parse(text)) as T,
    };
  };

  it('add_bet a future, it survives ticks and recompute, then settle_bet', async () => {
    const added = await call<{ bet: BetView; matching: unknown }>(
      'add_bet',
      utah() as unknown as Record<string, unknown>
    );
    expect(added.isError).toBe(false);
    expect(added.data.matching).toBe('all legs matched');
    expect(added.data.bet).toMatchObject({
      status: 'open',
      payout: 300,
      feeCents: 50,
      origin: 'recommended',
    });
    const id = added.data.bet.id;

    await tracker.tick();
    tracker.recomputeBet(id);
    expect(getBet(db, id)!.legs[0]!.status).toBe('open');

    // Price fix on the leg keeps the single's price in step.
    const fixed = await call<BetView>('update_leg', {
      legId: added.data.bet.legs[0]!.id,
      fields: { price: 2000 },
    });
    expect(fixed.isError).toBe(false);
    expect(fixed.data.priceAmerican).toBe(2000);
    // 100 / 2100 / 1.15 = 0.0414079
    expect(fixed.data.now.pWin).toBeCloseTo(0.0414, 4);

    const lost = await call<BetView>('settle_bet', { id, result: 'lost' });
    expect(lost.data.status).toBe('lost');
    expect(lost.data.legs[0]!.status).toBe('lost');
    expect(lost.data.now.ev).toBeCloseTo(-10.5, 9);
    // A recompute keeps the hand-settled result.
    tracker.recomputeBet(id);
    expect(getBet(db, id)!.bet.status).toBe('lost');
  });
});
