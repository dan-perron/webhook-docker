import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createBet, getBet, removeBet } from '../src/db/bets.js';
import { openDb, type Db } from '../src/db/client.js';
import {
  createPromo,
  getPromo,
  listPromos,
  sweepExpiredPromos,
  updatePromo,
  type PromoInput,
} from '../src/db/promos.js';
import type { BetInput } from '../src/domain/betInput.js';
import { createProviders } from '../src/gamestate/registry.js';
import { createMcpServer, type Services } from '../src/mcp/server.js';
import { OddsApiClient } from '../src/odds/oddsApi.js';
import type { PromoView } from '../src/tracker/promoViews.js';
import { Tracker } from '../src/tracker/tracker.js';
import { betViews, type BetView } from '../src/tracker/views.js';
import { fakeFetcher } from './helpers/fixtures.js';
import { scoreService } from './helpers/scores.js';
import { PARAMS } from './helpers/states.js';

// Promos: sportsbook offers (boost tokens, bonus bets...) tracked to expiry
// and linked to the bets that used them. "Now" is fixed at Sun 2026-12-13
// 18:00 UTC (12:00 CT).

const NOW = new Date('2026-12-13T18:00:00.000Z');
const at = (hoursFromNow: number) =>
  new Date(NOW.getTime() + hoursFromNow * 3600_000).toISOString();

const dkParlay: PromoInput = {
  book: 'DraftKings',
  name: 'NFL 30% Parlay Boost',
  externalId: 'JG036V',
  kind: 'profit_boost',
  boostPct: 30,
  betType: 'parlay',
  minLegs: 3,
  sport: 'nfl',
  minOdds: 300,
  maxStake: 20,
  expiresAt: '2026-12-13T23:59:00-06:00',
};

const ml = (over: Partial<BetInput> = {}): BetInput => ({
  book: 'Caesars',
  stake: 5,
  price: 550,
  legs: [
    {
      sport: 'nba',
      eventDate: '2026-12-14',
      participants: ['Chicago Bulls', 'Boston Celtics'],
      market: 'moneyline',
      selection: { kind: 'team', team: 'Chicago Bulls' },
      price: 550,
    },
  ],
  ...over,
});

let db: Db;
beforeEach(() => {
  db = openDb(':memory:');
});

describe('promo storage', () => {
  it('stores dollars as cents and times as UTC; starts open', () => {
    const p = createPromo(db, dkParlay, NOW);
    expect(p).toMatchObject({
      status: 'open',
      maxStakeCents: 2000,
      minOdds: 300,
      // 23:59 CST = 05:59 UTC the next day
      expiresAt: '2026-12-14T05:59:00.000Z',
      resolvedAt: null,
      betType: 'parlay',
    });
  });

  it('validates enums and American odds', () => {
    expect(() =>
      createPromo(db, { ...dkParlay, kind: 'free_money' as never })
    ).toThrow();
    expect(() =>
      createPromo(db, { ...dkParlay, betType: 'teaser' as never })
    ).toThrow();
    expect(() => createPromo(db, { ...dkParlay, minOdds: 50 })).toThrow(
      /American odds/
    );
    expect(() =>
      createPromo(db, { book: 'FanDuel', kind: 'other' } as PromoInput)
    ).toThrow();
  });

  it('lists by expiresAt ascending, no expiry last, with filters', () => {
    const late = createPromo(db, { ...dkParlay, expiresAt: at(30) }, NOW);
    const none = createPromo(
      db,
      { book: 'Caesars', name: '20% NBA', kind: 'profit_boost', sport: 'nba' },
      NOW
    );
    const soon = createPromo(
      db,
      {
        book: 'FanDuel',
        name: 'Early win',
        kind: 'early_win',
        expiresAt: at(2),
      },
      NOW
    );
    expect(listPromos(db, {}, NOW).map((p) => p.id)).toEqual([
      soon.id,
      late.id,
      none.id,
    ]);
    expect(listPromos(db, { book: 'caesars' }, NOW).map((p) => p.id)).toEqual([
      none.id,
    ]);
    // nba promos plus any-sport ones (the FanDuel early win has no sport)
    expect(listPromos(db, { sport: 'nba' }, NOW).map((p) => p.id)).toEqual([
      soon.id,
      none.id,
    ]);
    expect(
      listPromos(db, { expiringWithinHours: 6 }, NOW).map((p) => p.id)
    ).toEqual([soon.id]);
  });

  it('updates any field; a status change stamps resolvedAt, reopening clears it', () => {
    const p = createPromo(db, dkParlay, NOW);
    const later = new Date(NOW.getTime() + 60_000);
    const u = updatePromo(
      db,
      p.id,
      { notes: 'too short', status: 'skipped', maxStake: 25, expiresAt: null },
      later
    )!;
    expect(u).toMatchObject({
      notes: 'too short',
      status: 'skipped',
      maxStakeCents: 2500,
      expiresAt: null,
      resolvedAt: later.toISOString(),
    });
    expect(updatePromo(db, p.id, { status: 'open' }, later)!.resolvedAt).toBe(
      null
    );
    expect(updatePromo(db, 999, { notes: 'x' })).toBeUndefined();
  });
});

describe('expiry sweep', () => {
  it('expires open promos past expiresAt with no linked bet, on read', () => {
    const past = createPromo(db, { ...dkParlay, expiresAt: at(-1) }, NOW);
    const future = createPromo(db, { ...dkParlay, expiresAt: at(1) }, NOW);
    const noExpiry = createPromo(
      db,
      { book: 'FanDuel', name: 'Bonus 50%', kind: 'profit_boost' },
      NOW
    );
    // Past expiry but a bet uses it: linked, left alone by the sweep even
    // when reopened by hand.
    const linked = createPromo(db, { ...dkParlay, expiresAt: at(-2) }, NOW);
    const bet = createBet(db, ml());
    updatePromo(db, linked.id, { addBetIds: [bet.bet.id], status: 'open' });
    const skipped = createPromo(
      db,
      { ...dkParlay, expiresAt: at(-3), status: 'skipped' },
      NOW
    );

    expect(listPromos(db, {}, NOW).map((p) => p.id)).toEqual([
      linked.id,
      future.id,
      noExpiry.id,
    ]);
    expect(getPromo(db, past.id)).toMatchObject({
      status: 'expired',
      resolvedAt: at(-1),
    });
    expect(getPromo(db, skipped.id)!.status).toBe('skipped');
    // Idempotent.
    expect(sweepExpiredPromos(db, NOW)).toEqual([]);
    // An hour later the next one goes.
    expect(sweepExpiredPromos(db, new Date(at(1.5)))).toEqual([future.id]);
  });
});

describe('promos on bets', () => {
  it('add_bet promoIds links them and marks each used', () => {
    const a = createPromo(db, dkParlay, NOW);
    const b = createPromo(
      db,
      { book: 'Caesars', name: '20% NBA', kind: 'profit_boost' },
      NOW
    );
    const bet = createBet(db, ml({ promoIds: [a.id, b.id] }));
    for (const id of [a.id, b.id]) {
      const p = getPromo(db, id)!;
      expect(p.status).toBe('used');
      expect(p.resolvedAt).not.toBeNull();
    }
    expect(betViews(db)[0]!.promoIds).toEqual([a.id, b.id]);
    // A promo can cover more than one bet.
    createBet(db, ml({ promoIds: [a.id] }));
    expect(betViews(db).map((v) => v.promoIds)).toEqual([[a.id, b.id], [a.id]]);
    expect(getBet(db, bet.bet.id)).toBeDefined();
  });

  it('an unknown promo id rejects the whole bet', () => {
    expect(() => createBet(db, ml({ promoIds: [42] }))).toThrow(
      /Promo 42 not found/
    );
    expect(betViews(db)).toEqual([]);
  });

  it('update_promo addBetIds links later and marks used; removing the bet keeps the promo', () => {
    const p = createPromo(db, dkParlay, NOW);
    const bet = createBet(db, ml());
    expect(
      updatePromo(db, p.id, { addBetIds: [bet.bet.id] }, NOW)!.status
    ).toBe('used');
    expect(() => updatePromo(db, p.id, { addBetIds: [999] })).toThrow(
      /Bet 999 not found/
    );
    removeBet(db, bet.bet.id);
    expect(getPromo(db, p.id)!.status).toBe('used');
  });
});

it('the promos migration applies to a database from before it', () => {
  const src = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../drizzle'
  );
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'promos-mig-'));
  try {
    const old = path.join(tmp, 'drizzle');
    fs.cpSync(src, old, { recursive: true });
    const journal = JSON.parse(
      fs.readFileSync(path.join(old, 'meta/_journal.json'), 'utf8')
    );
    journal.entries = journal.entries.filter(
      (e: { tag: string }) => e.tag < '0015'
    );
    fs.writeFileSync(
      path.join(old, 'meta/_journal.json'),
      JSON.stringify(journal)
    );
    const file = path.join(tmp, 'bets.sqlite');
    const sqlite = new Database(file);
    migrate(drizzle(sqlite), { migrationsFolder: old });
    sqlite
      .prepare(
        `INSERT INTO bets (book, stake_cents, bet_type, price_american, status)
         VALUES ('FanDuel', 1000, 'single', 150, 'open')`
      )
      .run();
    sqlite.close();

    const migrated = openDb(file);
    const p = createPromo(migrated, dkParlay, NOW);
    updatePromo(migrated, p.id, { addBetIds: [1] }, NOW);
    expect(getPromo(migrated, p.id)!.status).toBe('used');
    expect(getBet(migrated, 1)!.bet.status).toBe('open');
    migrated.$client.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- MCP and the web page ----------------------------------------------------

function services(): Services {
  const providers = createProviders(fakeFetcher({}).fetcher);
  const tracker = new Tracker(db, providers, {
    params: PARAMS,
    polling: { liveSeconds: 30, scheduledSeconds: 600 },
    now: () => NOW,
  });
  return {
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
    now: () => NOW,
  };
}

describe('MCP: promos', () => {
  let client: Client;
  beforeEach(async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(services()).connect(a);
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

  it('explains units in the promo tool descriptions', async () => {
    const { tools } = await client.listTools();
    for (const name of ['add_promo', 'list_promos', 'update_promo']) {
      const d = tools.find((t) => t.name === name)!.description!;
      expect(d).toContain('US dollars');
      expect(d).toContain('American odds');
    }
  });

  it('add_promo, list_promos (hoursLeft, expiringSoon, bets), update_promo', async () => {
    const added = await call<PromoView>('add_promo', {
      ...dkParlay,
      expiresAt: at(4.25),
    });
    expect(added.isError).toBe(false);
    expect(added.data).toMatchObject({
      maxStake: 20,
      hoursLeft: 4.3,
      expiringSoon: true,
      status: 'open',
      bets: [],
    });
    const far = await call<PromoView>('add_promo', {
      book: 'Caesars',
      name: '15% Soccer Profit Boost',
      kind: 'profit_boost',
      boostPct: 15,
      sport: 'soccer',
      minOdds: 100,
      maxStake: 25,
      expiresAt: at(100),
    });
    expect(far.data).toMatchObject({ hoursLeft: 100, expiringSoon: false });

    const bad = await call('add_promo', { ...dkParlay, kind: 'nope' });
    expect(bad.isError).toBe(true);

    const bet = await call<{ bet: BetView }>(
      'add_bet',
      ml({ promoIds: [added.data.id] }) as unknown as Record<string, unknown>
    );
    expect(bet.isError).toBe(false);
    expect(bet.data.bet.promoIds).toEqual([added.data.id]);

    const open = await call<PromoView[]>('list_promos', {});
    expect(open.data.map((p) => p.id)).toEqual([far.data.id]);
    const all = await call<PromoView[]>('list_promos', { status: 'all' });
    expect(all.data[0]).toMatchObject({
      id: added.data.id,
      status: 'used',
      expiringSoon: false,
      bets: [
        { id: bet.data.bet.id, label: 'Chicago Bulls ML', status: 'open' },
      ],
    });

    const upd = await call<PromoView>('update_promo', {
      id: far.data.id,
      fields: { notes: 'save for UCL', expiresAt: null, status: 'skipped' },
    });
    expect(upd.data).toMatchObject({
      notes: 'save for UCL',
      expiresAt: null,
      hoursLeft: null,
      status: 'skipped',
    });
    expect(upd.data.resolvedAt).toBe(NOW.toISOString());
    const missing = await call('update_promo', { id: 999, fields: {} });
    expect(missing.isError).toBe(true);
  });
});

describe('web: promos page', () => {
  it('shows open promos by expiry, flags < 6h, and folds closed ones with their bets', async () => {
    createPromo(db, { ...dkParlay, expiresAt: at(3) }, NOW);
    createPromo(
      db,
      {
        book: 'Caesars',
        name: '20% NBA Profit Boost',
        kind: 'profit_boost',
        boostPct: 20,
        sport: 'nba',
        minOdds: 500,
        maxStake: 5,
        feeCents: 25,
        expiryNote: 'drawer showed ~25 weeks left',
      },
      NOW
    );
    const used = createPromo(
      db,
      { book: 'FanDuel', name: 'Early Win', kind: 'early_win' },
      NOW
    );
    createBet(db, ml({ promoIds: [used.id] }));
    createPromo(db, { ...dkParlay, name: 'Old boost', expiresAt: at(-5) }, NOW);

    const app = createApp(services(), {
      appToken: 'tok',
      publicOrigin: 'https://djperron.com',
      now: () => NOW,
    });
    const login = await app.request('/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ app_token: 'tok' }).toString(),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const res = await app.request('/promos', { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    const [openPart, closedPart] = html.split('id="closed-promos"');
    // Open: the DraftKings boost (3h) before the Caesars one (no expiry).
    expect(openPart!.indexOf('NFL 30% Parlay Boost')).toBeLessThan(
      openPart!.indexOf('20% NBA Profit Boost')
    );
    expect(openPart).toContain('promo-left soon');
    expect(openPart).toContain('3.0h left');
    expect(openPart).toContain('drawer showed ~25 weeks left');
    expect(openPart).toContain('+500 or longer');
    // Closed (collapsed): the used promo with its bet, the swept one.
    expect(closedPart).toContain('Early Win');
    expect(closedPart).toContain('Chicago Bulls ML');
    expect(closedPart).toContain('Old boost');
    expect(closedPart).toContain('expired');
    expect(html).toContain('href="/promos"');
  });
});
