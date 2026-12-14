import { describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/client.js';
import type { OddsFetch } from '../src/odds/oddsApi.js';
import { OddsPapiClient } from '../src/odds/oddsPapi.js';
import {
  papiSpendMonth,
  recordPapiSpend,
  withPapiPurpose,
  type PapiSpend,
} from '../src/odds/papiSpend.js';

// Every metered OddsPapi request is reported with the purpose of the work
// that sent it; unmetered ones (account, historical odds) are not.
function client(spent: PapiSpend[], o: { code?: string } = {}) {
  const fetch: OddsFetch = async (url) => {
    const body = url.includes('/account?')
      ? { subscriptions: [{ request_count: 17, request_limit: 250 }] }
      : o.code
        ? { error: { code: o.code } }
        : url.includes('/fixtures?')
          ? []
          : { fixtureId: 'f1', bookmakers: {} };
    return {
      ok: !o.code || url.includes('/account?'),
      status: o.code && !url.includes('/account?') ? 429 : 200,
      headers: { get: () => null },
      json: async () => body,
    };
  };
  return new OddsPapiClient({
    apiKey: 'secret-key',
    baseUrl: 'http://papi',
    books: ['draftkings'],
    fetch,
    sleep: async () => {},
    now: () => Date.parse('2026-12-14T15:00:00Z'),
    onMetered: (s) => spent.push(s),
  });
}

describe('OddsPapi spend log', () => {
  it('reports metered requests with their purpose, never the key', async () => {
    const spent: PapiSpend[] = [];
    const c = client(spent);
    await withPapiPurpose('check_odds: nba Celtics', () =>
      c.fixtures('basketball_nba', 0, 3600_000)
    );
    await c.fixtures('basketball_nba', 0, 7200_000);
    await withPapiPurpose('get_historical_odds: leg 1', () =>
      c.historical('f1', ['draftkings'])
    );
    expect(spent.map((s) => [s.purpose, s.endpoint, s.status])).toEqual([
      ['check_odds: nba Celtics', 'fixtures', 200],
      ['unlabeled', 'fixtures', 200],
    ]);
    expect(JSON.stringify(spent)).not.toContain('secret-key');
  });

  it('a refused request (REQUEST_LIMIT_EXCEEDED) is still reported', async () => {
    const spent: PapiSpend[] = [];
    await withPapiPurpose('clv close: A @ B', () =>
      client(spent, { code: 'REQUEST_LIMIT_EXCEEDED' }).fixtures(
        'basketball_nba',
        0,
        1
      )
    ).catch(() => {});
    expect(spent).toMatchObject([
      {
        purpose: 'clv close: A @ B',
        status: 429,
        code: 'REQUEST_LIMIT_EXCEEDED',
      },
    ]);
  });

  it('tallies by month, purpose kind and endpoint, and logs a line', () => {
    const db = openDb(':memory:');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const at = (d: string, purpose: string, endpoint = 'fixtures') =>
      recordPapiSpend(db, {
        at: d,
        endpoint,
        params: {},
        purpose,
        status: 200,
      });
    at('2026-12-01T00:00:00Z', 'clv close: A @ B');
    at('2026-12-02T00:00:00Z', 'clv close: C @ D');
    at('2026-12-03T00:00:00Z', 'check_odds: nfl', 'odds-by-tournaments');
    at('2026-11-30T00:00:00Z', 'check_odds: nfl');
    expect(log).toHaveBeenCalledWith(
      'oddspapi: 1 request [clv close: A @ B] fixtures -> 200'
    );
    log.mockRestore();
    const m = papiSpendMonth(db, '2026-12');
    expect(m).toMatchObject({
      total: 3,
      byPurpose: { 'clv close': 2, check_odds: 1 },
      byEndpoint: { fixtures: 2, 'odds-by-tournaments': 1 },
    });
    expect(m.recent.map((s) => s.purpose)).toEqual([
      'clv close: A @ B',
      'clv close: C @ D',
      'check_odds: nfl',
    ]);
    expect(papiSpendMonth(db, '2026-11').total).toBe(1);
  });
});
