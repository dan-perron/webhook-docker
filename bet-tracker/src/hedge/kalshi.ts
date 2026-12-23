import type { Sport } from '../domain/types.js';
import { nameScore, CONFIDENT } from '../matching/match.js';
import { sideOfTeam } from '../tracker/orientation.js';

// Kalshi's public market data (no key), read only. The hedge screen's fair
// price: the midpoint of the hedge side's own yes bid and ask.

/**
 * Game-winner series per sport, each confirmed against the API (NBA, NFL,
 * NHL, NCAAF, NCAAB on open markets; MLB, WNBA and UFC, out of season in
 * December 2026, on settled ones). Soccer is three-way, so it isn't here.
 */
export const KALSHI_SERIES: Partial<Record<Sport, string>> = {
  nba: 'KXNBAGAME',
  nfl: 'KXNFLGAME',
  nhl: 'KXNHLGAME',
  ncaaf: 'KXNCAAFGAME',
  ncaab: 'KXNCAAMBGAME',
  wnba: 'KXWNBAGAME',
  mlb: 'KXMLBGAME',
  mma: 'KXUFCFIGHT',
};

/** Sports matched by team code; the rest go by Kalshi's team name. */
const BY_CODE: ReadonlySet<Sport> = new Set([
  'nba',
  'nfl',
  'nhl',
  'wnba',
  'mlb',
]);

/**
 * Our abbreviation (ESPN; MLB Stats API) -> Kalshi's code(s) where they
 * differ, from Kalshi's real tickers. Kalshi has renamed a few over time.
 */
const CODES: Partial<Record<Sport, Record<string, string[]>>> = {
  nba: {
    GS: ['GSW'],
    NO: ['NOP'],
    NY: ['NYK'],
    SA: ['SAS'],
    UTAH: ['UTA'],
    WSH: ['WAS'],
  },
  nfl: { JAX: ['JAC'], WSH: ['WAS'] },
  mlb: { AZ: ['AZ', 'ARI'] },
  wnba: {
    GS: ['GS', 'GSV'],
    LV: ['LV', 'LVA'],
    NY: ['NY', 'NYL'],
    POR: ['PDX', 'POR'],
  },
};

export const kalshiCodes = (sport: Sport, abbr: string): string[] =>
  CODES[sport]?.[abbr] ?? [abbr];

/** The fields we read. A market's `no_sub_title` names the SAME team. */
export interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  status: string;
  yes_sub_title: string;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
}

export interface GameRef {
  sport: Sport;
  startTime: string;
  homeName: string;
  awayName: string;
  homeAbbr: string | null;
  awayAbbr: string | null;
}

const MONTHS = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ');

const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: '2-digit',
  month: 'numeric',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function easternParts(iso: string) {
  const parts = eastern.formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return {
    /** "26DEC22", as in the ticker (Kalshi dates games in Eastern time). */
    date: `${get('year')}${MONTHS[Number(get('month')) - 1]}${get('day')}`,
    minutes: Number(get('hour')) * 60 + Number(get('minute')),
  };
}

/** Minutes a listed start may differ from ours (MLB tickers have a time). */
const START_TOLERANCE = 150;

/**
 * The game's two winner markets, or null unless exactly one Kalshi event
 * fits: the Eastern date in the ticker, then both teams.
 */
export function findMarkets(
  game: GameRef,
  markets: KalshiMarket[]
): { home: string; away: string } | null {
  const at = easternParts(game.startTime);
  const events = new Map<string, KalshiMarket[]>();
  for (const m of markets)
    events.set(m.event_ticker, [...(events.get(m.event_ticker) ?? []), m]);
  const found: { home: string; away: string }[] = [];
  for (const [ticker, pair] of events) {
    if (pair.length !== 2) continue;
    const m = /^[A-Z0-9]+-(\d{2}[A-Z]{3}\d{2})(\d{4})?/.exec(ticker);
    if (!m || m[1] !== at.date) continue;
    if (m[2]) {
      const start = Number(m[2].slice(0, 2)) * 60 + Number(m[2].slice(2));
      if (Math.abs(start - at.minutes) > START_TOLERANCE) continue;
    }
    const sides = pair.map((x) => sideOf(game, x));
    if (sides[0] === 'home' && sides[1] === 'away')
      found.push({ home: pair[0]!.ticker, away: pair[1]!.ticker });
    if (sides[0] === 'away' && sides[1] === 'home')
      found.push({ home: pair[1]!.ticker, away: pair[0]!.ticker });
  }
  return found.length === 1 ? found[0]! : null;
}

function sideOf(game: GameRef, m: KalshiMarket): 'home' | 'away' | null {
  if (BY_CODE.has(game.sport)) {
    const code = m.ticker.slice(m.ticker.lastIndexOf('-') + 1);
    const is = (abbr: string | null) =>
      !!abbr && kalshiCodes(game.sport, abbr).includes(code);
    const home = is(game.homeAbbr);
    return home === is(game.awayAbbr) ? null : home ? 'home' : 'away';
  }
  const side = sideOfTeam(
    m.yes_sub_title,
    { name: game.homeName },
    { name: game.awayName }
  );
  const name = side === 'home' ? game.homeName : game.awayName;
  return side && nameScore(m.yes_sub_title, [name]) >= CONFIDENT ? side : null;
}

export interface Quote {
  ticker: string;
  /** Dollars per $1 contract; null when nobody is quoting that side. */
  bid: number | null;
  ask: number | null;
  active: boolean;
  /**
   * The oldest the price can be: when we asked, less how long Kalshi lets a
   * response be cached. (`updated_time` doesn't follow the price.)
   */
  asOf: Date;
}

/** Longest price age (seconds) and widest spread (dollars) to rely on. */
export const MAX_AGE_SECONDS = 20;
export const MAX_SPREAD = 0.04;

export const quoteAge = (q: Quote, now: Date) =>
  Math.max(0, (now.getTime() - q.asOf.getTime()) / 1000);

export const quoteSpread = (q: Quote) =>
  q.bid == null || q.ask == null
    ? null
    : Math.round((q.ask - q.bid) * 10_000) / 10_000;

/** Why a quote can't be used as the fair price, or null when it can. */
export function quoteProblem(q: Quote | null, now: Date): string | null {
  if (!q) return 'no matching Kalshi market';
  if (!q.active) return 'the Kalshi market is not trading';
  const spread = quoteSpread(q);
  if (spread == null || spread < 0) return 'no two-sided Kalshi market';
  const age = quoteAge(q, now);
  if (age > MAX_AGE_SECONDS) return `the price is ${Math.round(age)}s old`;
  if (spread > MAX_SPREAD + 1e-9)
    return `the spread is ${Math.round(spread * 1000) / 10}¢`;
  return null;
}

export const quoteMid = (q: Quote) => (q.bid! + q.ask!) / 2;

export type HttpGet = (url: string) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

const httpGet: HttpGet = (url) =>
  fetch(url, {
    headers: { 'User-Agent': 'bet-tracker (personal use)' },
    signal: AbortSignal.timeout(8_000),
  });

const BACKOFF_START_MS = 5_000;
const BACKOFF_MAX_MS = 5 * 60_000;
/** Pages of 1000 per series: far more than any one sport has open. */
const MAX_PAGES = 20;

export class KalshiClient {
  private backoffMs = 0;
  private blockedUntil = 0;

  constructor(
    private readonly baseUrl: string,
    private readonly get: HttpGet = httpGet,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Every open market of a series. */
  async openMarkets(series: string): Promise<KalshiMarket[]> {
    const out: KalshiMarket[] = [];
    let cursor = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({
        series_ticker: series,
        status: 'open',
        limit: '1000',
        ...(cursor ? { cursor } : {}),
      });
      const { body } = await this.request(`/markets?${q}`);
      const r = body as { markets?: KalshiMarket[]; cursor?: string };
      out.push(...(r.markets ?? []));
      cursor = r.cursor ?? '';
      if (!cursor) return out;
    }
    throw new Error(`Kalshi ${series}: more than ${MAX_PAGES} pages`);
  }

  /** One market's price now (cached 5 s by Kalshi; the series list 15 s). */
  async quote(ticker: string): Promise<Quote> {
    const asked = this.now().getTime();
    const { body, maxAge } = await this.request(
      `/markets/${encodeURIComponent(ticker)}`
    );
    const m = (body as { market?: KalshiMarket }).market;
    if (m?.ticker !== ticker) throw new Error(`Kalshi ${ticker}: no market`);
    const price = (s: string | undefined) => {
      const n = Number(s);
      // 0 and 1 are Kalshi's "nobody quoting".
      return s != null && n > 0 && n < 1 ? n : null;
    };
    return {
      ticker,
      bid: price(m.yes_bid_dollars),
      ask: price(m.yes_ask_dollars),
      active: m.status === 'active' || m.status === 'open',
      asOf: new Date(asked - maxAge * 1000),
    };
  }

  private async request(path: string) {
    const now = this.now().getTime();
    if (now < this.blockedUntil) throw new Error('Kalshi: backing off (429)');
    const res = await this.get(`${this.baseUrl}${path}`);
    if (res.status === 429) {
      this.backoffMs = Math.min(
        BACKOFF_MAX_MS,
        this.backoffMs ? this.backoffMs * 2 : BACKOFF_START_MS
      );
      const asked = Number(res.headers.get('retry-after')) * 1000 || 0;
      this.blockedUntil =
        now + Math.min(BACKOFF_MAX_MS, Math.max(asked, this.backoffMs));
      throw new Error('Kalshi: rate limited (429)');
    }
    if (!res.ok) throw new Error(`Kalshi ${path.split('?')[0]}: ${res.status}`);
    this.backoffMs = 0;
    const maxAge = Number(
      /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 0
    );
    return { body: await res.json(), maxAge };
  }
}
