import type { PromoView } from '../tracker/promoViews.js';
import { url } from '../util/url.js';
import { american, timeLabel, usd } from './format.js';
import { ViewNav } from './page.js';

// The Promos page: open sportsbook promos by expiry (hours left flagged when
// under 6 h), then a collapsible list of used / skipped / expired ones with
// the bets that used them.

export interface PromosPage {
  open: PromoView[];
  closed: PromoView[];
  timeZone: string;
  now: Date;
}

const KIND_LABEL: Record<PromoView['kind'], string> = {
  profit_boost: 'Profit boost',
  bonus_bet: 'Bonus bet',
  early_win: 'Early win',
  odds_boost: 'Odds boost',
  boost_builder: 'Boost builder',
  bet_and_get: 'Bet & get',
  choice: 'Choice',
  other: 'Other',
};

/** "30% profit boost · parlay 3+ legs · NFL · +300 or longer · max $20". */
export function promoTerms(p: PromoView): string {
  const parts: string[] = [];
  const kind = KIND_LABEL[p.kind];
  parts.push(
    p.boostPct != null
      ? `${p.boostPct}% ${kind.toLowerCase()}`
      : p.bonusAmount != null
        ? `${usd(p.bonusAmount)} ${kind.toLowerCase()}`
        : kind
  );
  if (p.betType !== 'any')
    parts.push(
      `${p.betType === 'sgp' ? 'SGP' : p.betType}${p.minLegs ? ` ${p.minLegs}+ legs` : ''}`
    );
  else if (p.minLegs) parts.push(`${p.minLegs}+ legs`);
  parts.push(p.sport ? p.sport.toUpperCase() : 'any sport');
  if (p.minOdds != null && p.maxOdds != null)
    parts.push(`${american(p.minOdds)} to ${american(p.maxOdds)}`);
  else if (p.minOdds != null) parts.push(`${american(p.minOdds)} or longer`);
  else if (p.maxOdds != null) parts.push(`${american(p.maxOdds)} or shorter`);
  if (p.maxStake != null) parts.push(`max ${usd(p.maxStake)}`);
  if (p.feeCents) parts.push(`${p.feeCents}¢ fee`);
  return parts.join(' · ');
}

/** "3.5h left" / "2d 4h left" / "expired". */
export function hoursLeftLabel(h: number): string {
  if (h <= 0) return 'past expiry';
  if (h < 48) return `${h.toFixed(1)}h left`;
  const d = Math.floor(h / 24);
  return `${d}d ${Math.round(h - d * 24)}h left`;
}

function Expiry({ p, page }: { p: PromoView; page: PromosPage }) {
  if (p.expiresAt == null || p.hoursLeft == null)
    return <span class="muted">No expiry set</span>;
  return (
    <span class={`promo-left${p.expiringSoon ? ' soon' : ''}`}>
      {hoursLeftLabel(p.hoursLeft)} ·{' '}
      <time datetime={p.expiresAt} data-fmt="start">
        {timeLabel(p.expiresAt, 'start', page.timeZone, page.now)}
      </time>
    </span>
  );
}

function PromoBets({ p }: { p: PromoView }) {
  return p.bets.length ? (
    <ul class="leg-prices promo-bets">
      {p.bets.map((b) => (
        <li>
          #{b.id} {b.label} · {b.status}
        </li>
      ))}
    </ul>
  ) : null;
}

export function PromoCard({ p, page }: { p: PromoView; page: PromosPage }) {
  return (
    <div
      class={`card promo${p.expiringSoon ? ' expiring' : ''}`}
      id={`promo-${p.id}`}
    >
      <div class="promo-head">
        <span class="label">{p.name}</span>
        <span class="origin-badge">{p.book}</span>
        {p.status !== 'open' ? (
          <span class={`origin-badge promo-status ${p.status}`}>
            {p.status}
          </span>
        ) : null}
      </div>
      <div class="sub">{promoTerms(p)}</div>
      {p.eventScope ? <div class="note">{p.eventScope}</div> : null}
      <div class="note">
        {p.status === 'open' ? (
          <Expiry p={p} page={page} />
        ) : p.resolvedAt ? (
          <>
            {p.status}{' '}
            <time datetime={p.resolvedAt} data-fmt="start">
              {timeLabel(p.resolvedAt, 'start', page.timeZone, page.now)}
            </time>
          </>
        ) : null}
        {p.externalId ? <span class="muted"> · ID {p.externalId}</span> : null}
      </div>
      {p.expiryNote ? <div class="note">⏳ {p.expiryNote}</div> : null}
      {p.notes ? <div class="note">{p.notes}</div> : null}
      <PromoBets p={p} />
    </div>
  );
}

export function PromosHeader({ page }: { page: PromosPage }) {
  const soon = page.open.filter((p) => p.expiringSoon).length;
  return (
    <div class="summary">
      <ViewNav active="promos" />
      <h1 class="page-title">Promos</h1>
      <p class="note">
        {page.open.length} open
        {soon ? (
          <>
            {' · '}
            <span class="promo-left soon">{soon} expiring within 6h</span>
          </>
        ) : null}
      </p>
    </div>
  );
}

export function PromosContent({ page }: { page: PromosPage }) {
  return (
    <div>
      {page.open.length ? (
        <section>
          <h2>Open ({page.open.length})</h2>
          <div class="bet-grid">
            {page.open.map((p) => (
              <PromoCard p={p} page={page} />
            ))}
          </div>
        </section>
      ) : (
        <p class="empty">
          No open promos. <a href={url('/')}>Back to bets</a>.
        </p>
      )}
      {page.closed.length ? (
        <details class="analysis" id="closed-promos">
          <summary id="closed-promos-toggle">
            Used, skipped &amp; expired ({page.closed.length})
          </summary>
          <div class="bet-grid">
            {page.closed.map((p) => (
              <PromoCard p={p} page={page} />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
