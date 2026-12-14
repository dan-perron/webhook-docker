import { appConfig } from '../config.js';
import { openDb } from '../db/client.js';
import { papiSpendMonth } from './papiSpend.js';

// Usage: node built/odds/papiSpendCli.js [YYYY-MM] [--recent]
// Metered OddsPapi requests this process family sent in a UTC month (default:
// the current one), by purpose and endpoint; --recent lists the last 100.
// Read-only. OddsPapi's own count (/v4/account) may differ: its period and
// requests sent before this log existed aren't known here.
const month =
  process.argv.find((a) => /^\d{4}-\d{2}$/.test(a)) ??
  new Date().toISOString().slice(0, 7);
const m = papiSpendMonth(openDb(appConfig.databasePath), month);
const sorted = (r: Record<string, number>) =>
  Object.entries(r)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `  ${String(n).padStart(4)}  ${k}`)
    .join('\n');
console.log(`OddsPapi requests sent in ${month}: ${m.total}`);
console.log(`By purpose:\n${sorted(m.byPurpose) || '  (none)'}`);
console.log(`By endpoint:\n${sorted(m.byEndpoint) || '  (none)'}`);
if (process.argv.includes('--recent'))
  for (const s of m.recent)
    console.log(
      `${s.at} [${s.purpose}] ${s.endpoint} -> ${s.status ?? 'no answer'}${s.code ? ` ${s.code}` : ''}`
    );
