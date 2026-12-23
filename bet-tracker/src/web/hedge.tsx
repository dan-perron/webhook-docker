import type { HedgeCheck, Ticket } from '../hedge/service.js';
import {
  bookKey,
  type Bankroll,
  type HedgeSettings,
} from '../hedge/settings.js';
import { url } from '../util/url.js';
import { GameScore } from './game.js';
import { pct, signedUsd, timeLabel, usd } from './format.js';
import { ViewNav } from './page.js';

// Hedge: parlays down to an open two-way moneyline. The list, one ticket's
// screen (public/hedge.js answers the odds input), and the form that logs a
// hedge already placed at a book.

export interface HedgePage {
  timeZone: string;
  now: Date;
  bankroll: Bankroll | null;
  /** Shown above the page after a rejected form. */
  error?: string;
}

const money = (n: number) => (n < 0 ? signedUsd(n) : usd(n));

export function HedgeHeader({ title }: { title?: string }) {
  return (
    <div class="summary">
      <ViewNav active="bets" />
      <h1 class="page-title">{title ?? 'Hedge'}</h1>
      <div class="meta">
        <a href={url('/hedge')}>All hedges</a>
        {title ? null : (
          <span class="conn" id="conn" role="status" aria-live="polite">
            Connecting…
          </span>
        )}
      </div>
    </div>
  );
}

function BankrollCard({ p, back }: { p: HedgePage; back: string }) {
  const b = p.bankroll;
  const form = (
    <form method="post" action={url('/hedge/bankroll')} class="hedge-form">
      <input type="hidden" name="back" value={back} />
      <label for="bankroll">Cash across books + stakes on open bets</label>
      <div class="row">
        <input
          id="bankroll"
          name="amount"
          inputmode="decimal"
          placeholder="$"
          required
          autocomplete="off"
          data-keep
        />
        <button type="submit">{b ? 'Reset bankroll' : 'Set bankroll'}</button>
      </div>
    </form>
  );
  return (
    <section class="card bankroll">
      {p.error ? <p class="neg">{p.error}</p> : null}
      {b ? (
        <>
          <div>
            Bankroll <strong>{money(b.current)}</strong>
          </div>
          <div class="sub">
            Set to {usd(b.entered)},{' '}
            <time datetime={b.setAt} data-fmt="start">
              {timeLabel(b.setAt, 'start', p.timeZone, p.now)}
            </time>
            {b.betsSettledSince
              ? ` · ${signedUsd(b.settledSince)} from ${b.betsSettledSince} bet${b.betsSettledSince === 1 ? '' : 's'} settled since`
              : ' · nothing settled since'}
          </div>
          <details id="bankroll-reset">
            <summary id="bankroll-reset-toggle">
              Deposited or withdrew? Enter it again
            </summary>
            {form}
          </details>
        </>
      ) : (
        <>
          <strong>Enter your bankroll</strong>
          <div class="sub">
            There are no verdicts or alerts until it is set.
          </div>
          {form}
        </>
      )}
    </section>
  );
}

const short = (c: HedgeCheck) =>
  c.status === 'ok'
    ? c.worst!.kind === 'price'
      ? `Hedge only at ${c.worst!.label} or better`
      : c.worst!.label
    : c.status === 'needs_bankroll'
      ? 'Set your bankroll'
      : 'No reliable price';

export function HedgeListContent({
  p,
  rows,
}: {
  p: HedgePage;
  rows: { ticket: Ticket; check: HedgeCheck }[];
}) {
  return (
    <div>
      <BankrollCard p={p} back="/hedge" />
      {rows.length ? (
        rows.map(({ ticket: t, check: c }) => (
          <a class="card hedge-row" href={url(`/hedge/${t.betId}`)}>
            <div class="label">{t.hedgeTeam}</div>
            <div class="sub">
              against {t.myTeam}, last leg of a {usd(t.payout)} {t.book} parlay
            </div>
            <strong>{short(c)}</strong>
          </a>
        ))
      ) : (
        <p class="note">
          No parlay is down to an open two-way moneyline right now.
        </p>
      )}
    </div>
  );
}

export interface BookOption {
  name: string;
  fee: number;
}

export function HedgeContent({
  p,
  t,
  c,
  books,
}: {
  p: HedgePage;
  t: Ticket;
  c: HedgeCheck;
  books: BookOption[];
}) {
  const q = c.quote;
  // Everything public/hedge.js needs; no p unless the price is reliable.
  const calc = {
    payout: t.payout,
    parlayCost: t.parlayCost,
    p: c.status === 'ok' ? c.p : null,
    bankroll: c.bankroll?.current ?? null,
    fee: c.fee,
    ageSeconds: q?.ageSeconds ?? null,
    logUrl: url(`/hedge/${t.betId}/log`),
  };
  return (
    <div class="hedge" id="hedge" data-calc={JSON.stringify(calc)}>
      <section class="card">
        {c.live ? (
          <GameScore
            watchId={`watch-hedge-${t.betId}`}
            live={c.live}
            timeZone={p.timeZone}
            now={p.now}
            fight={t.sport === 'mma'}
          />
        ) : (
          <div class="ev">
            {t.event.awayName} @ {t.event.homeName}
          </div>
        )}
        <p>
          Your last leg: <strong>{t.myTeam}</strong>. Hedge side:{' '}
          <strong>{t.hedgeTeam}</strong>.
        </p>
        <div class="ticket-money">
          <div>
            <span class="k">Ticket pays</span>
            <strong>{usd(t.payout)}</strong>
          </div>
          <div>
            <span class="k">Worth now</span>
            <strong data-price-only>
              {c.currentValue == null ? '–' : usd(c.currentValue)}
            </strong>
          </div>
          <div>
            <span class="k">{t.hedgeTeam} fair</span>
            <strong data-price-only>{pct(c.p ?? null)}</strong>
          </div>
        </div>
        <div class="sub">
          {q ? (
            <>
              Kalshi {q.bid == null ? '–' : `${cent(q.bid)}¢`} /{' '}
              {q.ask == null ? '–' : `${cent(q.ask)}¢`}
              {q.spread == null ? '' : ` · spread ${cent(q.spread)}¢`} ·{' '}
              <span id="hedge-age">{q.ageSeconds}s old</span>
            </>
          ) : (
            'No Kalshi price'
          )}
        </div>
        {c.modelP != null ? (
          <div class="sub">
            For comparison only, our model: {t.hedgeTeam} {pct(c.modelP)}
          </div>
        ) : null}
      </section>

      <section class="card hedge-answer">
        <div class="hedge-big" id="hedge-worst" aria-live="polite">
          {short(c)}
        </div>
        <div class="sub" id="hedge-reason">
          {c.reason ?? ''}
        </div>
        <div class="hedge-form">
          <label for="hedge-book">Book</label>
          <select id="hedge-book" data-keep>
            <option value="" data-fee={c.fee}>
              Any book ({usd(c.fee!)} fee)
            </option>
            {books.map((b) => (
              <option value={b.name} data-fee={b.fee}>
                {b.name} ({usd(b.fee)} fee)
              </option>
            ))}
          </select>
          <label for="hedge-odds">Book's odds on {t.hedgeTeam}</label>
          <div class="row">
            <button type="button" id="hedge-sign" aria-label="Plus or minus">
              ±
            </button>
            <input
              id="hedge-odds"
              inputmode="numeric"
              placeholder="+300"
              autocomplete="off"
              data-keep
            />
          </div>
        </div>
        <div id="hedge-result" aria-live="polite"></div>
        <a id="hedge-log" href={url(`/hedge/${t.betId}/log`)}>
          Placed it? Log the hedge
        </a>
        <noscript>This page needs JavaScript for the odds input.</noscript>
      </section>
      <BankrollCard p={p} back={`/hedge/${t.betId}`} />
    </div>
  );
}

const cent = (dollars: number) => Math.round(dollars * 1000) / 10;

export function HedgeGone({
  betId,
  reason,
}: {
  betId: number;
  reason: string;
}) {
  return (
    <div class="card">
      <p>
        Bet {betId} has nothing to hedge: {reason}.
      </p>
      <a href={url('/hedge')}>All hedges</a>
    </div>
  );
}

export interface LogValues {
  book: string;
  price: string;
  stake: string;
  fee: string;
}

export function HedgeLogContent({
  t,
  v,
  books,
  logged,
  error,
}: {
  t: Ticket;
  v: LogValues;
  books: BookOption[];
  /** Hedges of this parlay already logged. */
  logged: { id: number; book: string; stake: number }[];
  error?: string;
}) {
  return (
    <div>
      {logged.map((b) => (
        <p class="card">
          Already logged: bet {b.id}, {usd(b.stake)} at {b.book}.
        </p>
      ))}
      <form
        method="post"
        action={url(`/hedge/${t.betId}/log`)}
        class="card hedge-form"
      >
        {error ? <p class="neg">{error}</p> : null}
        <p>
          <strong>{t.hedgeTeam} moneyline</strong>
          <br />
          <span class="sub">
            Records a bet you already placed; nothing is sent to the book. It
            will be noted as a hedge of bet {t.betId}.
          </span>
        </p>
        <label for="log-book">Book</label>
        <input
          id="log-book"
          name="book"
          value={v.book}
          list="log-books"
          required
        />
        <datalist id="log-books">
          {books.map((b) => (
            <option value={b.name} />
          ))}
        </datalist>
        <label for="log-price">Odds (American)</label>
        <input id="log-price" name="price" value={v.price} required />
        <label for="log-stake">Stake ($)</label>
        <input
          id="log-stake"
          name="stake"
          value={v.stake}
          inputmode="decimal"
          required
        />
        <label for="log-fee">Fee ($)</label>
        <input
          id="log-fee"
          name="fee"
          value={v.fee}
          inputmode="decimal"
          required
        />
        <button type="submit">Log this hedge</button>
      </form>
      <p>
        <a href={url(`/hedge/${t.betId}`)}>Back to the hedge</a>
      </p>
    </div>
  );
}

/** The Settings page's hedge section. */
export function HedgeSettingsForm({
  s,
  books,
}: {
  s: HedgeSettings;
  books: string[];
}) {
  return (
    <section>
      <h2>Hedging</h2>
      <form
        method="post"
        action={url('/settings/hedge')}
        class="card hedge-form"
      >
        <label>
          <input type="checkbox" name="alerts" value="1" checked={s.alerts} />{' '}
          Push an alert when a parlay's last leg is worth hedging
        </label>
        <label for="fee-default">Fee per hedge bet ($)</label>
        <input
          id="fee-default"
          name="defaultFee"
          value={s.defaultFee.toFixed(2)}
          inputmode="decimal"
          required
        />
        {books.map((b) => (
          <>
            <label for={`fee-${bookKey(b)}`}>{b} fee ($, blank = same)</label>
            <input
              id={`fee-${bookKey(b)}`}
              name={`fee:${bookKey(b)}`}
              value={s.bookFees[bookKey(b)]?.toFixed(2) ?? ''}
              inputmode="decimal"
            />
          </>
        ))}
        <button type="submit">Save</button>
      </form>
      <p class="note">
        The bankroll is entered on the <a href={url('/hedge')}>hedge screen</a>.
      </p>
    </section>
  );
}
