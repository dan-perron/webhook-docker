import { EventEmitter } from 'node:events';
import { eq, inArray } from 'drizzle-orm';
import { getBet, listBets, type BetWithLegs } from '../db/bets.js';
import type { Db } from '../db/client.js';
import { events, meta, type EventRow, type LegRow } from '../db/schema.js';
import { cashCostCents, winPayout } from '../domain/payout.js';
import type { Side, Sport } from '../domain/types.js';
import { americanToDecimal } from '../odds/math.js';
import { inQuietHours } from '../scores/alerts.js';
import type { Notifier } from '../scores/ntfy.js';
import { sideOfTeam } from '../tracker/orientation.js';
import { liveView, type LiveView } from '../tracker/views.js';
import { notEligible } from './eligible.js';
import {
  findMarkets,
  KALSHI_SERIES,
  MAX_AGE_SECONDS,
  quoteAge,
  quoteMid,
  quoteProblem,
  quoteSpread,
  type KalshiClient,
  type KalshiMarket,
  type Quote,
} from './kalshi.js';
import {
  estimatedBookDecimal,
  hedgeAt,
  hedgeProfits,
  hedgeWorth,
  worstPrice,
  worstPriceLabel,
  type Verdict,
  type WorstPrice,
} from './math.js';
import {
  feeFor,
  getBankroll,
  getHedgeSettings,
  type Bankroll,
} from './settings.js';

/** A parlay down to its last leg, and the other side of that game. */
export interface Ticket {
  betId: number;
  book: string;
  legs: number;
  payout: number;
  /** Cash already spent on the parlay, its fee included (dollars). */
  parlayCost: number;
  event: EventRow;
  sport: Sport;
  myTeam: string;
  hedgeTeam: string;
  hedgeSide: Side;
  leg: LegRow;
}

export interface HedgeCheck {
  betId: number;
  status: 'ok' | 'no_reliable_price' | 'needs_bankroll' | 'not_eligible';
  /** Why there is no verdict (absent when status is ok). */
  reason?: string;
  myTeam?: string;
  hedgeTeam?: string;
  /** What the parlay pays if it wins (dollars). */
  payout?: number;
  live?: LiveView | null;
  startTime?: string;
  /** Kalshi's quote for the hedge side, reliable or not; null = none. */
  quote?: {
    ticker: string;
    bid: number | null;
    ask: number | null;
    spread: number | null;
    ageSeconds: number;
  } | null;
  /** Fair P(hedge side wins): the quote's midpoint, only when reliable. */
  p?: number | null;
  /** Our own model's P(hedge side wins): a comparison, never p. */
  modelP?: number | null;
  /** payout x (1 - p) (dollars). */
  currentValue?: number | null;
  bankroll?: Bankroll | null;
  fee?: number;
  worth?: number;
  worst?: WorstPrice & { label: string };
  /** At the book's price, when one was given. */
  atBookPrice?: {
    american: number;
    stake: number;
    cost: number;
    worth: number;
    verdict: Verdict;
    ifParlayWins: number;
    ifHedgeWins: number;
  };
}

export interface HedgeOptions {
  notifier: Notifier;
  quietHours: string;
  timeZone: string;
  /** The hedge page's URL; the bet id is appended. */
  clickUrl?: string;
  now?: () => Date;
}

const SCREEN_MS = 5_000;
const ALERT_MS = 30_000;
/** Between looks for a game Kalshi didn't list. */
const LOOKUP_MS = 60_000;
/** Timer slack: a 5 s timer must not skip every other 5 s poll. */
const SLACK_MS = 500;

const cents = (n: number) => Math.round(n * 100) / 100;
const alertKey = (betId: number) => `hedge_alert:${betId}`;

/** Emits 'change' after each round of price polls. */
export class HedgeService extends EventEmitter {
  private readonly now: () => Date;
  private readonly quotes = new Map<string, Quote>();
  private readonly markets = new Map<
    string,
    { home: string; away: string } | null
  >();
  private readonly lookedUp = new Map<Sport, number>();
  /** Open screens: the bet each shows (null = the list, every ticket). */
  private readonly viewers = new Set<{ betId: number | null }>();
  private lastPoll = 0;
  private lastAlertPoll = 0;
  private running = false;
  private pushOffLogged = false;

  constructor(
    private readonly db: Db,
    private readonly kalshi: KalshiClient,
    private readonly opts: HedgeOptions
  ) {
    super();
    this.setMaxListeners(0);
    this.now = opts.now ?? (() => new Date());
  }

  // --- Tickets ---------------------------------------------------------------

  private ticketOf(b: BetWithLegs, e: EventRow | undefined): Ticket | string {
    const why = notEligible({ ...b.bet, type: b.bet.betType, legs: b.legs });
    if (why) return why;
    const leg = b.legs.find((l) => l.status === 'open')!;
    if (!e) return 'the last leg is not matched to a game';
    if (e.status === 'final') return 'the game is over';
    // By name against the event as it is now, so a home/away swap by the
    // provider can't point the hedge at my own team.
    const mine =
      sideOfTeam(
        leg.selectionTeam ?? '',
        { name: e.homeName, abbr: e.homeAbbr },
        { name: e.awayName, abbr: e.awayAbbr }
      ) ?? leg.side;
    if (!mine) return "can't tell which side the last leg is on";
    return {
      betId: b.bet.id,
      book: b.bet.book,
      legs: b.legs.length,
      payout: winPayout(b.bet, b.legs).cents / 100,
      parlayCost: cashCostCents(b.bet) / 100,
      event: e,
      sport: leg.sport,
      myTeam: mine === 'home' ? e.homeName : e.awayName,
      hedgeTeam: mine === 'home' ? e.awayName : e.homeName,
      hedgeSide: mine === 'home' ? 'away' : 'home',
      leg,
    };
  }

  /** Every qualifying parlay, by game start. */
  tickets(): Ticket[] {
    const bets = listBets(this.db, 'open').filter(
      (b) =>
        notEligible({ ...b.bet, type: b.bet.betType, legs: b.legs }) === null
    );
    if (!bets.length) return [];
    const openEvent = (b: BetWithLegs) =>
      b.legs.find((l) => l.status === 'open')!.eventId!;
    const rows = new Map(
      this.db
        .select()
        .from(events)
        .where(inArray(events.id, bets.map(openEvent)))
        .all()
        .map((e) => [e.id, e])
    );
    return bets
      .map((b) => this.ticketOf(b, rows.get(openEvent(b))))
      .filter((t): t is Ticket => typeof t !== 'string')
      .sort((a, b) => a.event.startTime.localeCompare(b.event.startTime));
  }

  /** The bet's ticket, or why it has none. */
  ticket(betId: number): Ticket | string {
    const b = getBet(this.db, betId);
    if (!b) return `bet ${betId} not found`;
    const id = b.legs.find((l) => l.status === 'open')?.eventId;
    const e = id
      ? this.db.select().from(events).where(eq(events.id, id)).get()
      : undefined;
    return this.ticketOf(b, e);
  }

  // --- Prices ----------------------------------------------------------------

  private marketKey = (t: Ticket) =>
    `${t.event.id}|${t.event.homeName}|${t.event.awayName}|${t.event.startTime}`;

  private quoteFor(t: Ticket): Quote | null {
    const ticker = this.markets.get(this.marketKey(t))?.[t.hedgeSide];
    return (ticker && this.quotes.get(ticker)) || null;
  }

  /** Find the tickets' markets, then fetch each hedge side's price. */
  private async poll(tickets: Ticket[]) {
    const errors: string[] = [];
    const missing = tickets.filter((t) => !this.markets.get(this.marketKey(t)));
    const now = this.now().getTime();
    for (const sport of new Set(missing.map((t) => t.sport))) {
      const fresh = missing.some(
        (t) => t.sport === sport && !this.markets.has(this.marketKey(t))
      );
      const last = this.lookedUp.get(sport) ?? -Infinity;
      if (!fresh && now - last < LOOKUP_MS) continue;
      let list: KalshiMarket[];
      try {
        list = await this.kalshi.openMarkets(KALSHI_SERIES[sport]!);
      } catch (e) {
        errors.push((e as Error).message);
        continue;
      }
      this.lookedUp.set(sport, now);
      for (const t of missing.filter((x) => x.sport === sport))
        this.markets.set(
          this.marketKey(t),
          findMarkets({ ...t.event, sport }, list)
        );
    }
    const tickers = new Set(
      tickets
        .map((t) => this.markets.get(this.marketKey(t))?.[t.hedgeSide])
        .filter((x): x is string => !!x)
    );
    await Promise.all(
      [...tickers].map(async (ticker) => {
        try {
          this.quotes.set(ticker, await this.kalshi.quote(ticker));
        } catch (e) {
          // The old quote stays and ages out.
          errors.push((e as Error).message);
        }
      })
    );
    return errors;
  }

  // --- The check -------------------------------------------------------------

  /** The numbers from the latest stored price. */
  check(
    betId: number,
    at: { bookPrice?: number; book?: string | null } = {}
  ): HedgeCheck {
    const t = this.ticket(betId);
    if (typeof t === 'string')
      return { betId, status: 'not_eligible', reason: t };
    return this.checkTicket(t, at);
  }

  checkTicket(
    t: Ticket,
    at: { bookPrice?: number; book?: string | null } = {}
  ): HedgeCheck {
    const now = this.now();
    const q = this.quoteFor(t);
    const problem = quoteProblem(q, now);
    const p = q && !problem ? quoteMid(q) : null;
    const bankroll = getBankroll(this.db);
    const fee = feeFor(getHedgeSettings(this.db), at.book);
    const base = {
      betId: t.betId,
      myTeam: t.myTeam,
      hedgeTeam: t.hedgeTeam,
      payout: t.payout,
      live: liveView(t.event),
      startTime: t.event.startTime,
      quote: q && {
        ticker: q.ticker,
        bid: q.bid,
        ask: q.ask,
        spread: quoteSpread(q),
        ageSeconds: Math.round(quoteAge(q, now)),
      },
      p,
      modelP:
        t.leg.pWin == null
          ? null
          : Math.max(0, 1 - t.leg.pWin - (t.leg.pPush ?? 0)),
      currentValue: p == null ? null : cents(t.payout * (1 - p)),
      bankroll,
      fee,
    };
    if (!bankroll || bankroll.current <= 0)
      return {
        ...base,
        status: 'needs_bankroll',
        reason: bankroll
          ? `the bankroll is ${bankroll.current.toFixed(2)}; enter it again on the hedge screen`
          : 'the bankroll has not been set; enter it on the hedge screen',
      };
    if (p == null)
      return {
        ...base,
        status: 'no_reliable_price',
        reason: `no reliable price: ${problem}`,
      };
    const input = { payout: t.payout, p, bankroll: bankroll.current, fee };
    const worst = worstPrice(input);
    const out: HedgeCheck = {
      ...base,
      status: 'ok',
      worth: cents(hedgeWorth(input)),
      worst: { ...worst, label: worstPriceLabel(worst) },
    };
    if (at.bookPrice != null) {
      const h = hedgeAt(input, americanToDecimal(at.bookPrice));
      const stake = cents(h.stake);
      const r = hedgeProfits(t.payout, t.parlayCost, stake, at.bookPrice, fee);
      out.atBookPrice = {
        american: at.bookPrice,
        stake,
        cost: cents(h.cost),
        worth: cents(h.worth),
        verdict: h.verdict,
        ifParlayWins: cents(r.ifParlayWins),
        ifHedgeWins: cents(r.ifHedgeWins),
      };
    }
    return out;
  }

  /** check() on a price fetched now if the stored one is getting old. */
  async freshCheck(
    betId: number,
    at: { bookPrice?: number; book?: string | null } = {}
  ): Promise<HedgeCheck> {
    const t = this.ticket(betId);
    if (typeof t !== 'string') {
      const q = this.quoteFor(t);
      if (!q || quoteAge(q, this.now()) > MAX_AGE_SECONDS / 2)
        await this.poll([t]);
    }
    return this.check(betId, at);
  }

  // --- Polling and alerts ----------------------------------------------------

  /** A hedge screen opened; call the result when it closes. */
  watch(betId: number | null): () => void {
    const v = { betId };
    this.viewers.add(v);
    this.lastPoll = 0;
    this.tick().catch((e) => console.error('hedge tick failed', e));
    return () => void this.viewers.delete(v);
  }

  private alerted(betId: number): boolean {
    return !!this.db
      .select({ k: meta.key })
      .from(meta)
      .where(eq(meta.key, alertKey(betId)))
      .get();
  }

  /**
   * One pass, called every 5 s: polls every 5 s what an open screen shows,
   * every 30 s what could still alert, and nothing otherwise.
   */
  async tick(): Promise<{ polled: number[]; errors: string[] }> {
    const none = { polled: [], errors: [] };
    if (this.running) return none;
    const tickets = this.tickets();
    if (!tickets.length) return none;
    const all = [...this.viewers].some((v) => v.betId === null);
    const watched = new Set([...this.viewers].map((v) => v.betId));
    const onScreen = tickets.filter((t) => all || watched.has(t.betId));
    const canAlert =
      getHedgeSettings(this.db).alerts &&
      (getBankroll(this.db)?.current ?? 0) > 0;
    const pending = canAlert
      ? tickets.filter((t) => !this.alerted(t.betId))
      : [];
    const now = this.now().getTime();
    const since = now - this.lastPoll;
    // Alert-only tickets keep their own 30 s even with a screen open.
    const alertDue = now - this.lastAlertPoll >= ALERT_MS - SLACK_MS;
    const screenDue = since >= SCREEN_MS - SLACK_MS;
    const due = tickets.filter(
      (t) =>
        (screenDue && onScreen.includes(t)) || (alertDue && pending.includes(t))
    );
    if (!due.length) return none;
    this.running = true;
    try {
      if (screenDue) this.lastPoll = now;
      if (alertDue && pending.length) this.lastAlertPoll = now;
      const errors = await this.poll(due);
      for (const t of due.filter((x) => pending.includes(x)))
        await this.alert(t);
      this.emit('change');
      return { polled: due.map((t) => t.betId), errors };
    } finally {
      this.running = false;
    }
  }

  /** Push once per ticket when a hedge passes at the estimated book price. */
  private async alert(t: Ticket) {
    const c = this.checkTicket(t);
    if (c.status !== 'ok' || c.p == null) return;
    const decimal = estimatedBookDecimal(c.p);
    if (decimal == null) return;
    const h = hedgeAt(
      {
        payout: t.payout,
        p: c.p,
        bankroll: c.bankroll!.current,
        fee: c.fee!,
      },
      decimal
    );
    if (h.verdict !== 'HEDGE') return;
    // Neither of these uses up the ticket's one alert.
    if (inQuietHours(this.opts.quietHours, this.now(), this.opts.timeZone))
      return;
    if (!this.opts.notifier.configured) {
      if (!this.pushOffLogged)
        console.log(`hedge: bet ${t.betId} is worth hedging; push is off`);
      this.pushOffLogged = true;
      return;
    }
    // Claimed before sending, so a second process can't send it too.
    const claimed = this.db
      .insert(meta)
      .values({
        key: alertKey(t.betId),
        value: JSON.stringify({ at: this.now().toISOString(), p: c.p }),
      })
      .onConflictDoNothing()
      .run();
    if (!claimed.changes) return;
    const only =
      c.worst!.kind === 'price'
        ? `only at ${c.worst!.label} or better`
        : 'at any price';
    try {
      await this.opts.notifier.send({
        kind: 'hedge',
        title: `🛡 Hedge ${t.hedgeTeam} ${only}`,
        body: `Last leg of your $${t.payout.toFixed(2)} ${t.book} parlay: ${t.myTeam}. Fair chance ${t.hedgeTeam} win: ${(c.p * 100).toFixed(1)}%.`,
        ...(this.opts.clickUrl
          ? { click: `${this.opts.clickUrl}/${t.betId}` }
          : {}),
      });
    } catch (e) {
      // Try again on the next poll.
      this.db
        .delete(meta)
        .where(eq(meta.key, alertKey(t.betId)))
        .run();
      console.warn(`hedge: push failed: ${(e as Error).message}`);
    }
  }
}
