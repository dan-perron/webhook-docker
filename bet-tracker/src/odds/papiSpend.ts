import { AsyncLocalStorage } from 'node:async_hooks';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { meta } from '../db/schema.js';

// Who spends OddsPapi requests. Callers label their work with
// withPapiPurpose ('check_odds', 'clv close: A @ B', ...); the client reports
// every metered request it sends (onMetered), and recordPapiSpend logs it and
// keeps a monthly tally in meta (`oddspapi_spend:<YYYY-MM>`, UTC month).

const purpose = new AsyncLocalStorage<string>();

/** Run `fn` with its OddsPapi requests attributed to `label`. */
export function withPapiPurpose<T>(label: string, fn: () => Promise<T>) {
  return purpose.run(label, fn);
}

/** The label of the work in progress ('unlabeled' outside any). */
export function papiPurpose(): string {
  return purpose.getStore() ?? 'unlabeled';
}

/** One metered request, as the client sent it. */
export interface PapiSpend {
  at: string;
  endpoint: string;
  /** Query parameters, without the key. */
  params: Record<string, string>;
  purpose: string;
  /** HTTP status, or null when it never answered (counted or not: unknown). */
  status: number | null;
  /** The API's error code, if any (REQUEST_LIMIT_EXCEEDED still counts). */
  code?: string;
}

export interface PapiSpendMonth {
  total: number;
  byPurpose: Record<string, number>;
  byEndpoint: Record<string, number>;
  /** The last RECENT requests, newest last. */
  recent: PapiSpend[];
}

const RECENT = 100;
const KEY = (month: string) => `oddspapi_spend:${month}`;

/**
 * The purpose's kind for the tally: the text before ':' ("clv close: A @ B"
 * counts as "clv close"); the full label stays in `recent`.
 */
const kind = (p: string) => p.split(':')[0]!.trim();

export function papiSpendMonth(db: Db, month: string): PapiSpendMonth {
  const row = db
    .select()
    .from(meta)
    .where(eq(meta.key, KEY(month)))
    .get();
  return row
    ? (JSON.parse(row.value) as PapiSpendMonth)
    : { total: 0, byPurpose: {}, byEndpoint: {}, recent: [] };
}

/** Log one metered request and add it to its month's tally. Never throws. */
export function recordPapiSpend(db: Db, s: PapiSpend): void {
  const params = new URLSearchParams(s.params).toString();
  console.log(
    `oddspapi: 1 request [${s.purpose}] ${s.endpoint}${params ? `?${params}` : ''} -> ${s.status ?? 'no answer'}${s.code ? ` ${s.code}` : ''}`
  );
  try {
    const month = s.at.slice(0, 7);
    const m = papiSpendMonth(db, month);
    m.total++;
    const k = kind(s.purpose);
    m.byPurpose[k] = (m.byPurpose[k] ?? 0) + 1;
    m.byEndpoint[s.endpoint] = (m.byEndpoint[s.endpoint] ?? 0) + 1;
    m.recent = [...m.recent, s].slice(-RECENT);
    const value = JSON.stringify(m);
    db.insert(meta)
      .values({ key: KEY(month), value })
      .onConflictDoUpdate({ target: meta.key, set: { value } })
      .run();
  } catch (e) {
    console.warn(`oddspapi: spend not recorded: ${String(e)}`);
  }
}
