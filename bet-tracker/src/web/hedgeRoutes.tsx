import type { Context, Hono, MiddlewareHandler } from 'hono';
import { createBet, listBets } from '../db/bets.js';
import type { Services } from '../mcp/server.js';
import type { HedgeService, Ticket } from '../hedge/service.js';
import {
  bookKey,
  feeFor,
  getBankroll,
  getHedgeSettings,
  setBankroll,
  setHedgeSettings,
} from '../hedge/settings.js';
import { matchLegs } from '../matching/service.js';
import { americanToDecimal } from '../odds/math.js';
import { url } from '../util/url.js';
import {
  HedgeContent,
  HedgeGone,
  HedgeHeader,
  HedgeListContent,
  HedgeLogContent,
  type BookOption,
  type HedgePage,
  type LogValues,
} from './hedge.js';
import { Shell } from './page.js';

type Rendered = { toString(): unknown };
/** The page's SSE stream: re-rendered on tracker and price changes. */
export type LiveStream = (
  c: Context,
  render: () => Promise<string>,
  open: (onChange: () => void) => () => void
) => Response;

/** "$1,234.50" -> 1234.5; null when it isn't an amount. */
export function parseDollars(x: unknown): number | null {
  if (typeof x !== 'string') return null;
  const s = x.replace(/[$,\s]/g, '');
  return /^\d+(\.\d{0,2})?$/.test(s) ? Number(s) : null;
}

/** "+298", "298" or "-150"; null unless valid American odds. */
export function parseAmerican(x: unknown): number | null {
  if (typeof x !== 'string') return null;
  const s = x.trim().replace(/[−–]/g, '-');
  if (!/^[+-]?\d{3,6}$/.test(s)) return null;
  const n = Number(s);
  return Math.abs(n) >= 100 ? n : null;
}

/** Books seen on bets, one spelling each (the most used). */
export function knownBooks(s: Services): string[] {
  const counts = new Map<string, number>();
  for (const { bet } of listBets(s.db))
    counts.set(bet.book, (counts.get(bet.book) ?? 0) + 1);
  const byKey = new Map<string, string>();
  for (const [name] of [...counts].sort((a, b) => b[1] - a[1]))
    if (!byKey.has(bookKey(name))) byKey.set(bookKey(name), name);
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

const noteFor = (betId: number) => `Hedge of bet #${betId}`;

export function hedgeRoutes(
  r: Hono,
  s: Services,
  hedge: HedgeService,
  o: {
    requireSession: MiddlewareHandler;
    now: () => Date;
    zone: (c: Context) => string;
    live: LiveStream;
    html: (summary: Rendered, content: Rendered) => Promise<string>;
  }
) {
  const page = (c: Context, error?: string): HedgePage => ({
    timeZone: o.zone(c),
    now: o.now(),
    bankroll: getBankroll(s.db),
    error,
  });
  const books = (): BookOption[] => {
    const settings = getHedgeSettings(s.db);
    return knownBooks(s).map((name) => ({
      name,
      fee: feeFor(settings, name),
    }));
  };
  const idOf = (c: Context) => Number(c.req.param('id'));

  const list = (c: Context, error?: string) => (
    <HedgeListContent
      p={page(c, error)}
      rows={hedge
        .tickets()
        .map((ticket) => ({ ticket, check: hedge.checkTicket(ticket) }))}
    />
  );
  const one = (c: Context, betId: number, error?: string) => {
    const t = hedge.ticket(betId);
    if (typeof t === 'string') return <HedgeGone betId={betId} reason={t} />;
    return (
      <HedgeContent
        p={page(c, error)}
        t={t}
        c={hedge.checkTicket(t)}
        books={books()}
      />
    );
  };
  const shell = (c: Context, betId: number | null, error?: string) =>
    c.html(
      <Shell
        title="Hedge"
        events={url(betId == null ? '/hedge/events' : `/hedge/${betId}/events`)}
        timeZone={o.zone(c)}
        summary={<HedgeHeader />}
        content={betId == null ? list(c, error) : one(c, betId, error)}
        hedge
      />,
      error ? 400 : 200
    );
  /** Prices poll every 5 s only while this stream is open. */
  const watch = (betId: number | null) => (onChange: () => void) => {
    hedge.on('change', onChange);
    const stop = hedge.watch(betId);
    return () => {
      stop();
      hedge.off('change', onChange);
    };
  };

  r.get('/hedge', o.requireSession, (c) => shell(c, null));
  r.get('/hedge/events', o.requireSession, (c) =>
    o.live(c, () => o.html(<HedgeHeader />, list(c)), watch(null))
  );
  r.get('/hedge/:id{[0-9]+}', o.requireSession, (c) => shell(c, idOf(c)));
  r.get('/hedge/:id{[0-9]+}/events', o.requireSession, (c) =>
    o.live(c, () => o.html(<HedgeHeader />, one(c, idOf(c))), watch(idOf(c)))
  );

  r.post('/hedge/bankroll', o.requireSession, async (c) => {
    const body = await c.req.parseBody();
    const back = /^\/hedge(?:\/(\d+))?$/.exec(String(body.back ?? ''));
    const betId = back?.[1] ? Number(back[1]) : null;
    const amount = parseDollars(body.amount);
    if (!amount)
      return shell(c, betId, 'Enter the bankroll in dollars, e.g. 1250.');
    setBankroll(s.db, amount, o.now());
    return c.redirect(url(betId == null ? '/hedge' : `/hedge/${betId}`));
  });

  r.post('/settings/hedge', o.requireSession, async (c) => {
    const body = await c.req.parseBody();
    const old = getHedgeSettings(s.db);
    const bookFees: Record<string, number> = {};
    for (const [k, v] of Object.entries(body)) {
      const fee = parseDollars(v);
      if (k.startsWith('fee:') && fee != null) bookFees[k.slice(4)] = fee;
    }
    setHedgeSettings(s.db, {
      defaultFee: parseDollars(body.defaultFee) ?? old.defaultFee,
      bookFees,
      alerts: body.alerts === '1',
    });
    return c.redirect(url('/settings'));
  });

  // --- Logging a hedge that was placed at a book -------------------------------

  const logPage = (c: Context, t: Ticket, v: LogValues, error?: string) =>
    c.html(
      <Shell
        title="Log a hedge"
        timeZone={o.zone(c)}
        summary={<HedgeHeader title="Log a hedge" />}
        content={
          <HedgeLogContent
            t={t}
            v={v}
            books={books()}
            logged={loggedHedges(t.betId).map(({ bet }) => ({
              id: bet.id,
              book: bet.book,
              stake: bet.stakeCents / 100,
            }))}
            error={error}
          />
        }
      />,
      error ? 400 : 200
    );
  const gone = (c: Context, betId: number, reason: string) =>
    c.html(
      <Shell
        title="Log a hedge"
        timeZone={o.zone(c)}
        summary={<HedgeHeader title="Log a hedge" />}
        content={<HedgeGone betId={betId} reason={reason} />}
      />,
      404
    );
  const loggedHedges = (betId: number) =>
    listBets(s.db).filter((b) => b.bet.notes === noteFor(betId));

  r.get('/hedge/:id{[0-9]+}/log', o.requireSession, (c) => {
    const t = hedge.ticket(idOf(c));
    if (typeof t === 'string') return gone(c, idOf(c), t);
    const book = c.req.query('book') ?? '';
    const price = parseAmerican(c.req.query('price'));
    return logPage(c, t, {
      book,
      price: price == null ? '' : `${price > 0 ? '+' : ''}${price}`,
      stake:
        price == null ? '' : (t.payout / americanToDecimal(price)).toFixed(2),
      fee: feeFor(getHedgeSettings(s.db), book).toFixed(2),
    });
  });

  r.post('/hedge/:id{[0-9]+}/log', o.requireSession, async (c) => {
    const betId = idOf(c);
    const t = hedge.ticket(betId);
    if (typeof t === 'string') return gone(c, betId, t);
    const body = await c.req.parseBody();
    const text = (k: string) => String(body[k] ?? '').trim();
    const v = {
      book: text('book'),
      price: text('price'),
      stake: text('stake'),
      fee: text('fee'),
    };
    const price = parseAmerican(v.price);
    const stake = parseDollars(v.stake);
    const fee = parseDollars(v.fee);
    if (!v.book || price == null || !stake || fee == null)
      return logPage(
        c,
        t,
        v,
        'Enter the book, American odds (e.g. +315), stake and fee.'
      );
    const now = o.now();
    // A double tap on the button must not log the bet twice.
    const twice = loggedHedges(betId).some(
      ({ bet }) =>
        bet.book === v.book &&
        bet.priceAmerican === price &&
        bet.stakeCents === Math.round(stake * 100) &&
        now.getTime() - Date.parse(bet.placedAt ?? '') < 60_000
    );
    if (!twice) {
      const bet = createBet(s.db, {
        book: v.book,
        placedAt: now.toISOString(),
        // In progress, the price isn't a pregame prior; before it, it is.
        placedLive: t.event.status === 'in',
        stake,
        price,
        feeCents: Math.round(fee * 100),
        notes: noteFor(betId),
        legs: [
          {
            sport: t.leg.sport as 'nba',
            eventDate: t.leg.eventDate,
            participants: [t.event.awayName, t.event.homeName],
            market: 'moneyline',
            selection: { kind: 'team', team: t.hedgeTeam },
            price,
          },
        ],
      });
      try {
        await matchLegs(
          s.db,
          s.providers,
          bet.legs.map((l) => l.id)
        );
        await s.tracker.tick();
      } catch (e) {
        // Saved anyway; unmatched legs are retried every 10 minutes.
        console.warn(`hedge: matching bet ${bet.bet.id}: ${String(e)}`);
      }
    }
    return c.redirect(url('/'));
  });
}
