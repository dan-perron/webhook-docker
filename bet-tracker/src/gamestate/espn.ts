import type { GameStatus, Side, Sport } from '../domain/types.js';
import { addDays, compactDate, localDate } from '../util/date.js';
import { fetchJson } from './http.js';
import type { NflWatchGuide } from './nflWatch.js';
import {
  PLAYER_STAT_KEYS,
  type Competitor,
  type EventRef,
  type Fetcher,
  type GameState,
  type GameStateProvider,
  type PlayerStatKey,
  type PlayerStatLine,
  type FirstFieldGoal,
  type PlayerStats,
  type RosterPlayer,
  type TeamShooting,
  type PregameLines,
  type ProviderEvent,
  type TeamListing,
  type Situation,
  type TouchdownPlay,
} from './types.js';

// ESPN's public (unofficial) site API. One scoreboard call returns every game
// for a sport/league/date with status, score, situation and DraftKings
// pregame lines, so polling is batched per scoreboard, never per game.

const BASE = 'https://site.api.espn.com/apis/site/v2/sports';

/**
 * Leagues searched for soccer events; matched events remember theirs. ESPN's
 * all-leagues board is searched too, so any league it covers can match.
 */
export const DEFAULT_SOCCER_LEAGUES = [
  'uefa.nations',
  'fifa.friendly',
  'fifa.worldq.uefa',
  'uefa.euroq',
  'uefa.champions',
  'eng.1',
  'esp.1',
  'ita.1',
  'ger.1',
  'fra.1',
  'usa.1',
  'mex.1',
];

/** ESPN's every-league soccer board (also a valid league for summaries). */
const ALL_SOCCER = 'all';
/** The all-leagues board pages at 100 events without a larger limit. */
const ALL_SOCCER_LIMIT = 1000;
const LEAGUE_LIST_TTL_MS = 24 * 3600_000;

const PATHS: Record<
  Exclude<Sport, 'soccer'>,
  { path: string; query: string; league: string }
> = {
  nfl: { path: 'football/nfl', query: '', league: 'nfl' },
  ncaaf: {
    path: 'football/college-football',
    query: '&groups=80&limit=300',
    league: 'college-football',
  },
  mlb: { path: 'baseball/mlb', query: '', league: 'mlb' },
  nhl: { path: 'hockey/nhl', query: '', league: 'nhl' },
  wnba: { path: 'basketball/wnba', query: '', league: 'wnba' },
  nba: { path: 'basketball/nba', query: '', league: 'nba' },
  mma: { path: 'mma/ufc', query: '', league: 'ufc' },
  // groups=50 = all of Division I (default: ranked/featured games only).
  ncaab: {
    path: 'basketball/mens-college-basketball',
    query: '&groups=50&limit=500',
    league: 'mens-college-basketball',
  },
  ncaamh: {
    path: 'hockey/mens-college-hockey',
    query: '&limit=500',
    league: 'mens-college-hockey',
  },
  ncaawh: {
    path: 'hockey/womens-college-hockey',
    query: '&limit=500',
    league: 'womens-college-hockey',
  },
  ncaawvb: {
    path: 'volleyball/womens-college-volleyball',
    query: '&limit=500',
    league: 'womens-college-volleyball',
  },
};

// --- Minimal shapes of the ESPN JSON we read -------------------------------

export interface EspnStatus {
  clock?: number;
  displayClock?: string;
  period?: number;
  type: {
    name: string;
    state: 'pre' | 'in' | 'post';
    completed: boolean;
    shortDetail?: string;
    detail?: string;
  };
}

interface EspnCompetitor {
  homeAway?: 'home' | 'away';
  order?: number;
  winner?: boolean;
  score?: string;
  team?: {
    id: string;
    location?: string;
    name?: string;
    abbreviation?: string;
    displayName: string;
    shortDisplayName?: string;
  };
  athlete?: { displayName: string; shortName?: string };
  /** Points per period (volleyball: per set). */
  linescores?: { value: number }[];
}

interface EspnOddsSide {
  close?: { odds?: string; line?: string };
  open?: { odds?: string; line?: string };
}

export interface EspnOdds {
  provider?: { name?: string };
  spread?: number;
  overUnder?: number;
  moneyline?: { home?: EspnOddsSide; away?: EspnOddsSide; draw?: EspnOddsSide };
  /** Spread / run line / puck line: line and price per side. */
  pointSpread?: { home?: EspnOddsSide; away?: EspnOddsSide };
  total?: { over?: EspnOddsSide; under?: EspnOddsSide };
  homeTeamOdds?: { moneyLine?: number };
  awayTeamOdds?: { moneyLine?: number };
  drawOdds?: { moneyLine?: number };
}

interface EspnSituation {
  // football
  down?: number;
  distance?: number;
  yardLine?: number;
  possession?: string;
  possessionText?: string;
  downDistanceText?: string;
  lastPlay?: {
    /** Points on the play: 6 = touchdown before its try, 1 = the kick. */
    scoreValue?: number;
    probability?: {
      homeWinPercentage?: number;
      awayWinPercentage?: number;
      tiePercentage?: number;
    };
  };
  // baseball
  outs?: number;
  onFirst?: boolean;
  onSecond?: boolean;
  onThird?: boolean;
}

interface EspnCompetition {
  id: string;
  date?: string;
  startDate?: string;
  status?: EspnStatus;
  competitors: EspnCompetitor[];
  situation?: EspnSituation;
  odds?: EspnOdds[];
  broadcasts?: { market?: string; names?: string[] }[];
  geoBroadcasts?: {
    media?: { shortName?: string };
    market?: { type?: string };
    region?: string;
    type?: { shortName?: string };
  }[];
}

interface EspnEvent {
  id: string;
  /** "s:600~l:630~e:401841261": the league id is l:<n>. */
  uid?: string;
  date: string;
  /** type 2 = regular season, 3 = postseason. */
  season?: { type?: number };
  week?: { number?: number };
  status: EspnStatus;
  competitions: EspnCompetition[];
}

export interface EspnScoreboard {
  events?: EspnEvent[];
}

// --- Parsing ----------------------------------------------------------------

/** ESPN site API path for a sport (soccer: its league). */
export const espnPath = (sport: Sport, league?: string | null) =>
  sport === 'soccer'
    ? `soccer/${league ?? DEFAULT_SOCCER_LEAGUES[0]}`
    : PATHS[sport].path;

export const ESPN_BASE = BASE;

const eventId = (sport: Sport, competitionId: string) =>
  `espn:${sport}:${competitionId}`;

export function gameStatus(s: EspnStatus): {
  status: GameStatus;
  cancelled: boolean;
} {
  const name = s.type.name;
  if (/POSTPONED|CANCELED|CANCELLED|NO_CONTEST|FORFEIT|ABANDONED/.test(name)) {
    return { status: 'final', cancelled: true };
  }
  if (s.type.state === 'post') return { status: 'final', cancelled: false };
  if (s.type.state === 'in') return { status: 'in', cancelled: false };
  return { status: 'pre', cancelled: false };
}

/** ESPN numbers odds as "+154", "-212", "EVEN" or numbers. */
export function parseAmerican(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  if (/^even$/i.test(v.trim())) return 100;
  const n = Number(v.replace(/^\+/, ''));
  return Number.isFinite(n) && Math.abs(n) >= 100 ? n : null;
}

export function pregameLines(
  odds: EspnOdds[] | undefined
): PregameLines | null {
  const o = odds?.[0];
  if (!o) return null;
  const ml = (side: 'home' | 'away' | 'draw') =>
    parseAmerican(o.moneyline?.[side]?.close?.odds) ??
    parseAmerican(o.moneyline?.[side]?.open?.odds) ??
    parseAmerican(
      side === 'home'
        ? o.homeTeamOdds?.moneyLine
        : side === 'away'
          ? o.awayTeamOdds?.moneyLine
          : o.drawOdds?.moneyLine
    );
  // Closing price when there is one, else the opener.
  const price = (s?: EspnOddsSide) =>
    parseAmerican(s?.close?.odds) ?? parseAmerican(s?.open?.odds);
  const lineOf = (s?: EspnOddsSide) => {
    const raw = s?.close?.line ?? s?.open?.line;
    const n = raw == null ? NaN : Number(raw.replace(/^[ou]/i, ''));
    return Number.isFinite(n) ? n : null;
  };
  // The point-spread object names each side's line; prefer it to `spread`,
  // whose sign is not reliable for MLB.
  const spreadHome =
    lineOf(o.pointSpread?.home) ??
    (lineOf(o.pointSpread?.away) != null
      ? -lineOf(o.pointSpread?.away)!
      : null) ??
    (typeof o.spread === 'number' ? o.spread : null);
  const total =
    lineOf(o.total?.over) ??
    (typeof o.overUnder === 'number' ? o.overUnder : null);
  const spreadPriced = lineOf(o.pointSpread?.home) != null;
  const totalPriced =
    lineOf(o.total?.over) != null && lineOf(o.total?.over) === total;
  const lines: PregameLines = {
    source: `espn:${o.provider?.name ?? 'unknown'}`,
    homeMoneyline: ml('home'),
    awayMoneyline: ml('away'),
    drawMoneyline: ml('draw'),
    spreadHome,
    spreadHomePrice: spreadPriced ? price(o.pointSpread?.home) : null,
    spreadAwayPrice: spreadPriced ? price(o.pointSpread?.away) : null,
    total,
    overPrice: totalPriced ? price(o.total?.over) : null,
    underPrice: totalPriced ? price(o.total?.under) : null,
  };
  const any =
    lines.homeMoneyline ??
    lines.awayMoneyline ??
    lines.spreadHome ??
    lines.total;
  return any == null ? null : lines;
}

/** Home/away competitors; MMA has no home/away, so fight order 1 = home. */
function sides(sport: Sport, c: EspnCompetition) {
  if (sport === 'mma') {
    const sorted = [...c.competitors].sort(
      (a, b) => (a.order ?? 0) - (b.order ?? 0)
    );
    return { home: sorted[0], away: sorted[1] };
  }
  return {
    home: c.competitors.find((x) => x.homeAway === 'home'),
    away: c.competitors.find((x) => x.homeAway === 'away'),
  };
}

function competitor(x: EspnCompetitor): Competitor {
  return {
    name: x.team?.displayName ?? x.athlete?.displayName ?? 'Unknown',
    abbr: x.team?.abbreviation ?? null,
    score: Number(x.score ?? 0) || 0,
  };
}

function aliases(x: EspnCompetitor): string[] {
  const t = x.team;
  if (t) {
    return [
      t.displayName,
      t.shortDisplayName,
      t.location,
      t.abbreviation,
      t.name,
    ].filter((v): v is string => !!v);
  }
  return [x.athlete?.displayName, x.athlete?.shortName].filter(
    (v): v is string => !!v
  );
}

const FOOTBALL_PERIOD_SECONDS = 900;

function footballSituation(
  c: EspnCompetition,
  home: EspnCompetitor,
  away: EspnCompetitor
): Situation | null {
  const s = c.situation;
  if (!s) return null;
  const possession: Side | null =
    s.possession == null
      ? null
      : s.possession === home.team?.id
        ? 'home'
        : s.possession === away.team?.id
          ? 'away'
          : null;
  // ESPN's yardLine is measured from the HOME team's goal line (verified on
  // ten live games: UConn at SYR 42 -> 58, UCF at UCF 29 -> 71). possessionText
  // ("BUF 28") can use a different abbreviation than the team record ("BUFF"),
  // so it is only a fallback, and only when its abbreviation matches a team.
  let yardsToGoal: number | null = null;
  if (typeof s.yardLine === 'number' && possession) {
    yardsToGoal = possession === 'home' ? 100 - s.yardLine : s.yardLine;
  } else if (possession) {
    const m = s.possessionText?.match(/^(\S+)\s+(\d{1,2})$/);
    const own = (possession === 'home' ? home : away).team?.abbreviation;
    const opp = (possession === 'home' ? away : home).team?.abbreviation;
    if (m && (m[1] === own || m[1] === opp)) {
      yardsToGoal = m[1] === own ? 100 - Number(m[2]) : Number(m[2]);
    }
  }
  if (yardsToGoal != null && (yardsToGoal < 1 || yardsToGoal > 99)) {
    yardsToGoal = null;
  }
  return {
    kind: 'football',
    possession,
    down: s.down != null && s.down >= 1 && s.down <= 4 ? s.down : null,
    distance: s.distance != null && s.distance > 0 ? s.distance : null,
    yardsToGoal,
    conversionPending: s.lastPlay?.scoreValue === 6,
    text: s.downDistanceText ?? null,
  };
}

function baseballSituation(
  c: EspnCompetition,
  st: EspnStatus,
  regularSeason: boolean
): Situation | null {
  const detail = st.type.shortDetail ?? st.type.detail ?? '';
  const m = detail.match(/^(Top|Bot|Bottom|Mid|Middle|End)\s+(\d+)/i);
  if (!m) return null;
  const word = m[1]!.toLowerCase();
  let inning = Number(m[2]);
  let half: 'top' | 'bottom' = word === 'top' ? 'top' : 'bottom';
  let live = word === 'top' || word.startsWith('bot');
  if (word === 'end') {
    inning += 1;
    half = 'top';
  }
  const s = c.situation ?? {};
  const outs = s.outs ?? 0;
  if (live && outs >= 3) {
    // Third out recorded but status not yet flipped to Mid/End.
    live = false;
    if (half === 'top') half = 'bottom';
    else {
      half = 'top';
      inning += 1;
    }
  }
  return {
    kind: 'baseball',
    inning,
    half,
    outs: live ? outs : 0,
    first: live && !!s.onFirst,
    second: live && !!s.onSecond,
    third: live && !!s.onThird,
    scheduledInnings: 9,
    extraInningRunner: regularSeason,
  };
}

function volleyballSituation(
  home: EspnCompetitor,
  away: EspnCompetitor,
  period: number | null
): Situation {
  const pts = (x: EspnCompetitor) => (x.linescores ?? []).map((l) => l.value);
  const h = pts(home);
  const a = pts(away);
  const n = Math.max(h.length, a.length, period ?? 1);
  return {
    kind: 'volleyball',
    set: period ?? n,
    sets: Array.from({ length: n }, (_, i) => ({
      home: h[i] ?? 0,
      away: a[i] ?? 0,
    })),
  };
}

function baseballFraction(sit: Situation | null): number {
  if (sit?.kind !== 'baseball') return 1;
  const done =
    (sit.inning - 1) * 2 + (sit.half === 'bottom' ? 1 : 0) + sit.outs / 3;
  return Math.max(0, 1 - done / (sit.scheduledInnings * 2));
}

function competitionBroadcasts(
  c: EspnCompetition,
  sport: Sport
): NonNullable<GameState['broadcasts']> {
  const out = new Map<string, NonNullable<GameState['broadcasts']>[number]>();
  const add = (name: string | undefined, market?: string) => {
    if (!name?.trim()) return;
    // ESPN calls Sunday regional NFL games "National". Never trust that for OTA.
    const scope =
      sport === 'nfl' && /^(fox|cbs)$/i.test(name)
        ? 'regional'
        : /^national$/i.test(market ?? '')
          ? 'national'
          : /^(local|regional)$/i.test(market ?? '')
            ? 'regional'
            : 'unknown';
    out.set(name.toLowerCase(), { name: name.trim(), scope });
  };
  for (const b of c.geoBroadcasts ?? []) {
    if (b.region && b.region.toLowerCase() !== 'us') continue;
    if (/radio/i.test(b.type?.shortName ?? '')) continue;
    add(b.media?.shortName, b.market?.type);
  }
  if (!c.geoBroadcasts?.length)
    for (const b of c.broadcasts ?? [])
      for (const name of b.names ?? []) add(name, b.market);
  return [...out.values()];
}

/** Parse every competition on a scoreboard into normalized states. */
export function parseScoreboard(
  sport: Sport,
  board: EspnScoreboard,
  fetchedAt = new Date().toISOString()
): GameState[] {
  const out: GameState[] = [];
  for (const ev of board.events ?? []) {
    for (const c of ev.competitions) {
      const { home, away } = sides(sport, c);
      if (!home || !away) continue;
      const st = c.status ?? ev.status;
      const { status, cancelled } = gameStatus(st);
      const h = competitor(home);
      const a = competitor(away);

      let situation: Situation | null = null;
      let fractionRemaining = status === 'pre' ? 1 : status === 'final' ? 0 : 1;
      const period = st.period ?? null;
      const clock = st.clock ?? null;
      if (status === 'in') {
        if (sport === 'nfl' || sport === 'ncaaf') {
          situation = footballSituation(c, home, away);
          const p = period ?? 1;
          fractionRemaining =
            p > 4
              ? 0
              : Math.max(
                  0,
                  ((4 - p) * FOOTBALL_PERIOD_SECONDS + (clock ?? 0)) / 3600
                );
        } else if (sport === 'mlb') {
          situation = baseballSituation(c, st, ev.season?.type !== 3);
          fractionRemaining = baseballFraction(situation);
        } else if (sport === 'soccer') {
          const minute = Math.floor((clock ?? 0) / 60);
          situation = { kind: 'soccer', minute, period: period ?? 1 };
          fractionRemaining = Math.max(0, (90 - minute) / 90);
        } else if (
          sport === 'nhl' ||
          sport === 'ncaamh' ||
          sport === 'ncaawh'
        ) {
          const p = period ?? 1;
          situation = {
            kind: 'hockey',
            period: p,
            clock: clock ?? 0,
            postseason: ev.season?.type === 3,
          };
          fractionRemaining =
            p > 3 ? 0 : Math.max(0, ((3 - p) * 1200 + (clock ?? 0)) / 3600);
        } else if (sport === 'wnba' || sport === 'nba') {
          // Quarters: 10 minutes (WNBA), 12 (NBA). Overtime is 5 minutes,
          // measured on the regulation scale so the model keeps an OT
          // period's spread (it used to read 0, i.e. game over).
          const q = sport === 'nba' ? 720 : 600;
          const p = period ?? 1;
          situation = { kind: 'basketball', period: p, clock: clock ?? 0 };
          fractionRemaining =
            p > 4
              ? Math.max(0, Math.min(300, clock ?? 0) / (4 * q))
              : Math.max(0, ((4 - p) * q + (clock ?? 0)) / (4 * q));
        } else if (sport === 'ncaab') {
          // Two 20-minute halves; overtime is 5 minutes, measured on the same
          // 40-minute scale so the model keeps a full period's spread.
          const p = period ?? 1;
          situation = { kind: 'basketball', period: p, clock: clock ?? 0 };
          fractionRemaining =
            p > 2
              ? Math.max(0, Math.min(300, clock ?? 0) / 2400)
              : Math.max(0, ((2 - p) * 1200 + (clock ?? 0)) / 2400);
        } else if (sport === 'ncaawvb') {
          situation = volleyballSituation(home, away, period);
          // Sets still needed by the team closest to three, of three.
          fractionRemaining = (3 - Math.max(h.score, a.score)) / 3;
        }
      }

      let winner: GameState['winner'] = null;
      if (status === 'final' && !cancelled) {
        if (home.winner) winner = 'home';
        else if (away.winner) winner = 'away';
        else if (sport !== 'mma') {
          winner =
            h.score > a.score ? 'home' : a.score > h.score ? 'away' : 'draw';
        } else winner = 'draw';
      }

      const prob = c.situation?.lastPlay?.probability;
      out.push({
        eventId: eventId(sport, c.id),
        sport,
        status,
        cancelled,
        startTime: new Date(c.startDate ?? c.date ?? ev.date).toISOString(),
        home: h,
        away: a,
        period,
        clockSeconds: clock,
        detail: st.type.shortDetail ?? st.type.detail ?? '',
        fractionRemaining,
        situation,
        postseason: ev.season?.type === 3,
        winner,
        providerWinProb:
          status === 'in' && prob?.homeWinPercentage != null
            ? {
                home: prob.homeWinPercentage,
                away: prob.awayWinPercentage ?? 1 - prob.homeWinPercentage,
                ...(prob.tiePercentage ? { tie: prob.tiePercentage } : {}),
              }
            : null,
        broadcasts: competitionBroadcasts(c, sport),
        fetchedAt,
      });
    }
  }
  return out;
}

/** List a scoreboard's competitions as matchable events. */
export function parseEvents(
  sport: Sport,
  league: string,
  board: EspnScoreboard
): ProviderEvent[] {
  const out: ProviderEvent[] = [];
  for (const ev of board.events ?? []) {
    for (const c of ev.competitions) {
      const { home, away } = sides(sport, c);
      if (!home || !away) continue;
      const h = competitor(home);
      const a = competitor(away);
      out.push({
        id: eventId(sport, c.id),
        sport,
        provider: 'espn',
        providerEventId: c.id,
        league,
        startTime: new Date(c.startDate ?? c.date ?? ev.date).toISOString(),
        home: { name: h.name, abbr: h.abbr, aliases: aliases(home) },
        away: { name: a.name, abbr: a.abbr, aliases: aliases(away) },
        status: gameStatus(c.status ?? ev.status).status,
        pregameLines: pregameLines(c.odds),
      });
    }
  }
  return out;
}

/** ESPN league id -> slug ("630" -> "bra.1") from the soccer league list. */
export function parseLeagueList(list: {
  leagues?: { id?: string; slug?: string }[];
}): Map<string, string> {
  const out = new Map<string, string>();
  for (const l of list.leagues ?? []) if (l.id && l.slug) out.set(l.id, l.slug);
  return out;
}

/** Each event on the all-leagues board, by competition, with its league. */
function allBoardLeagues(
  board: EspnScoreboard,
  slugs: Map<string, string>
): Map<string, string> {
  const out = new Map<string, string>();
  for (const ev of board.events ?? []) {
    const id = ev.uid?.match(/~l:(\d+)/)?.[1];
    const league = (id && slugs.get(id)) || ALL_SOCCER;
    for (const c of ev.competitions) out.set(c.id, league);
  }
  return out;
}

/** The parts of a game summary lines and series read. */
export interface EspnGameSummary {
  pickcenter?: EspnOdds[];
  /** Home/away as of this summary (the pickcenter's orientation). */
  header?: { competitions?: { competitors?: EspnCompetitor[] }[] };
  /** Play-by-play win probability; the last entry is the latest. */
  winprobability?: { homeWinPercentage?: number }[];
}

/** The parts of a game summary player props read. */
export interface EspnSummaryStats {
  header?: {
    competitions?: {
      status?: { type?: { completed?: boolean; state?: string } };
      /** Team ids to names (basketball plays name only the team id). */
      competitors?: {
        homeAway?: string;
        team?: { id?: string; displayName?: string };
      }[];
    }[];
  };
  boxscore?: {
    players?: {
      team?: { displayName?: string };
      statistics?: {
        name?: string;
        /** MLB: "batting" | "pitching". */
        type?: string;
        keys?: string[];
        athletes?: {
          athlete?: { id?: string; displayName?: string };
          stats?: string[];
          active?: boolean;
          didNotPlay?: boolean;
          ejected?: boolean;
          batOrder?: number;
          /** MLB: one entry per plate appearance. */
          atBats?: unknown[];
        }[];
      }[];
    }[];
  };
  scoringPlays?: {
    type?: { text?: string };
    text?: string;
    scoringType?: { name?: string };
    team?: { displayName?: string };
    period?: { number?: number };
    clock?: { displayValue?: string };
  }[];
  /**
   * Play-by-play. MLB: hit types credit the batter. Basketball: a made shot
   * has scoringPlay and scoreValue 1-3 (misses carry scoreValue too, and a
   * missed free throw is still typed "MadeFreeThrow").
   */
  plays?: {
    type?: { type?: string; text?: string };
    participants?: { athlete?: { id?: string }; type?: string }[];
    scoringPlay?: boolean;
    scoreValue?: number;
    team?: { id?: string };
    text?: string;
    period?: { number?: number };
    clock?: { displayValue?: string };
  }[];
}

/**
 * Each team's first made field goal, in game order: the first play for that
 * team with scoringPlay set and scoreValue 2 or 3 (free throws are 1).
 * Plays name the team by id; the header maps ids to names.
 */
export function firstFieldGoals(summary: EspnSummaryStats): FirstFieldGoal[] {
  const names = new Map<string, string>();
  for (const c of summary.header?.competitions?.[0]?.competitors ?? [])
    if (c.team?.id && c.team.displayName)
      names.set(c.team.id, c.team.displayName);
  const out: FirstFieldGoal[] = [];
  const seen = new Set<string>();
  for (const p of summary.plays ?? []) {
    if (!p.scoringPlay || (p.scoreValue !== 2 && p.scoreValue !== 3)) continue;
    const id = p.team?.id;
    const team = id ? names.get(id) : undefined;
    if (!id || !team || seen.has(id)) continue;
    seen.add(id);
    out.push({
      team,
      points: p.scoreValue,
      period: p.period?.number ?? null,
      clock: p.clock?.displayValue ?? null,
      text: p.text ?? '',
    });
    if (seen.size === names.size) break;
  }
  return out;
}

const STAT_KEYS = new Set<string>(PLAYER_STAT_KEYS);

/** MLB batting stats props read (the rest of the line is ignored). */
const BATTING_KEYS = new Set(['atBats', 'hits', 'homeRuns', 'walks']);
/** MLB pitching keys, renamed apart from batting's. */
const PITCHING_KEYS: Record<string, PlayerStatKey> = {
  strikeouts: 'pitchingStrikeouts',
  pitches: 'pitches',
  'fullInnings.partInnings': 'pitchingOuts',
};

/** Innings pitched "5.2" (5 innings and 2 outs) -> 17 outs. */
export function inningsToOuts(ip: string): number {
  const [full, part] = ip.split('.');
  return Number(full) * 3 + (Number(part ?? 0) || 0);
}

/**
 * Stat key/value pairs from one box score cell. Combined columns
 * ("threePointFieldGoalsMade-threePointFieldGoalsAttempted": "2-5") give
 * each part.
 */
function cellStats(
  category: string | undefined,
  key: string,
  raw: string | undefined
): [PlayerStatKey, number][] {
  if (raw == null) return [];
  if (category === 'pitching') {
    const k = PITCHING_KEYS[key];
    if (!k) return [];
    const v = k === 'pitchingOuts' ? inningsToOuts(raw) : Number(raw);
    return Number.isFinite(v) ? [[k, v]] : [];
  }
  const keys = key.split('-');
  const values = raw.split('-');
  if (keys.length > 1 && keys.length !== values.length) return [];
  const out: [PlayerStatKey, number][] = [];
  keys.forEach((k, i) => {
    const v = Number(keys.length > 1 ? values[i] : raw);
    if (category === 'batting' && !BATTING_KEYS.has(k)) return;
    if (STAT_KEYS.has(k) && Number.isFinite(v))
      out.push([k as PlayerStatKey, v]);
  });
  return out;
}

/**
 * Who scored a touchdown, from scoring-play text: the receiver on "X 8 Yd
 * pass from Y", else the name before the yardage ("X 15 Yd Rush", "X 98 Yd
 * Kickoff Return"), else the text before any "(".
 */
export function touchdownScorer(text: string): string | null {
  const t = text.trim();
  const pass = /^(.+?)\s+(?:\d+\s+Yd\s+)?pass\s+from\b/i.exec(t);
  if (pass) return pass[1]!.trim();
  const yards = /^(.+?)\s+-?\d+\s+(?:Yd|Yds|Yard|Yards)\b/i.exec(t);
  if (yards) return yards[1]!.trim();
  const name = t.split('(')[0]!.trim();
  return name || null;
}

/**
 * Player box score and touchdown plays from a game summary; null when it has
 * no box score yet (pregame, or the response came back empty). Before the
 * start ESPN fills the MLB box score with season totals, so a summary whose
 * game hasn't started has none. NBA lines
 * carry minutes and whether he is on the floor; MLB batting lines carry the
 * lineup spot, plate appearances and (from the plays) doubles, triples and
 * total bases; MLB pitching lines carry outs, strikeouts and pitch count.
 */
export function parsePlayerStats(
  summary: EspnSummaryStats,
  fetchedAt: string
): PlayerStats | null {
  if (summary.header?.competitions?.[0]?.status?.type?.state === 'pre')
    return null;
  // Small-school games can have plays but no player box score.
  const firstFgs = firstFieldGoals(summary);
  if (!summary.boxscore?.players?.length && !firstFgs.length) return null;
  const byName = new Map<string, PlayerStatLine>();
  for (const t of summary.boxscore?.players ?? []) {
    const team = t.team?.displayName ?? '';
    for (const cat of t.statistics ?? []) {
      const category = cat.type ?? cat.name;
      const keys = cat.keys ?? [];
      for (const a of cat.athletes ?? []) {
        const name = a.athlete?.displayName?.trim();
        // College boxes have a " Team" row (kneel-downs, bad snaps).
        if (!name || name === 'Team') continue;
        // By id: two teammates can share a name.
        const k = `${team}|${a.athlete?.id ?? name}`;
        const line: PlayerStatLine = byName.get(k) ?? {
          name,
          team,
          stats: {},
          ...(a.athlete?.id ? { id: a.athlete.id } : {}),
        };
        byName.set(k, line);
        keys.forEach((key, i) => {
          for (const [sk, v] of cellStats(category, key, a.stats?.[i]))
            line.stats[sk] = v;
        });
        if (category === 'pitching') {
          if (a.active != null) line.pitchingActive = a.active;
          continue;
        }
        if (a.active != null) line.active = a.active;
        if (a.didNotPlay) line.didNotPlay = true;
        if (a.ejected) line.ejected = true;
        if (category === 'batting') {
          if (a.batOrder) line.batOrder = a.batOrder;
          if (a.atBats) line.stats.plateAppearances = a.atBats.length;
        }
      }
    }
  }
  const players = [...byName.values()];
  addExtraBaseHits(summary, players);
  const touchdowns: TouchdownPlay[] = (summary.scoringPlays ?? [])
    .filter((p) => p.scoringType?.name === 'touchdown')
    .map((p) => ({
      type: p.type?.text ?? 'Touchdown',
      text: p.text ?? '',
      scorer: touchdownScorer(p.text ?? ''),
      team: p.team?.displayName ?? null,
      period: p.period?.number ?? null,
      clock: p.clock?.displayValue ?? null,
    }));
  return {
    final: !!summary.header?.competitions?.[0]?.status?.type?.completed,
    players,
    touchdowns,
    ...(firstFgs.length ? { firstFieldGoals: firstFgs } : {}),
    fetchedAt,
  };
}

/** One scoreboard request. */
interface BoardRef {
  sport: Sport;
  league: string;
  date: string;
}

interface EspnRosterAthlete {
  id?: string;
  displayName?: string;
}
interface EspnRoster {
  athletes?: (EspnRosterAthlete & { items?: EspnRosterAthlete[] })[];
}

/** The parts of ESPN's team statistics response shooting reads. */
export interface EspnTeamStatistics {
  team?: { id?: string; displayName?: string };
  results?: {
    stats?: {
      categories?: { stats?: { name?: string; value?: number }[] }[];
    };
  };
}

/**
 * Season shooting totals from a team's statistics; null without games or
 * field goal attempts (e.g. before its first game).
 */
export function parseTeamShooting(
  body: EspnTeamStatistics,
  teamId: string
): TeamShooting | null {
  const v = new Map<string, number>();
  for (const c of body.results?.stats?.categories ?? [])
    for (const st of c.stats ?? [])
      if (st.name && Number.isFinite(st.value)) v.set(st.name, st.value!);
  const games = v.get('gamesPlayed') ?? 0;
  const fga = v.get('fieldGoalsAttempted') ?? 0;
  const threePa = v.get('threePointFieldGoalsAttempted');
  const threePm = v.get('threePointFieldGoalsMade');
  const twoPa = v.get('twoPointFieldGoalsAttempted');
  const twoPm = v.get('twoPointFieldGoalsMade');
  if (!games || !fga || threePa == null || threePm == null) return null;
  return {
    teamId: body.team?.id ?? teamId,
    team: body.team?.displayName ?? teamId,
    games,
    fga,
    threePa,
    threePm,
    // Older responses may lack the 2-point split: FG minus threes.
    twoPa: twoPa ?? fga - threePa,
    twoPm: twoPm ?? (v.get('fieldGoalsMade') ?? 0) - threePm,
  };
}

/**
 * MLB: the box score has hits and home runs but not doubles or triples;
 * count those from the plays (by batter id) and derive total bases =
 * H + 2B + 2 x 3B + 3 x HR.
 */
function addExtraBaseHits(
  summary: EspnSummaryStats,
  players: PlayerStatLine[]
) {
  const batters = players.filter((l) => l.stats.hits != null);
  if (!batters.length) return;
  const count = new Map<string, { doubles: number; triples: number }>();
  for (const p of summary.plays ?? []) {
    const type = p.type?.type;
    if (type !== 'double' && type !== 'triple') continue;
    const id = p.participants?.find((x) => x.type === 'batter')?.athlete?.id;
    if (!id) continue;
    const c = count.get(id) ?? { doubles: 0, triples: 0 };
    c[type === 'double' ? 'doubles' : 'triples']++;
    count.set(id, c);
  }
  for (const l of batters) {
    const c = (l.id && count.get(l.id)) || { doubles: 0, triples: 0 };
    const s = l.stats;
    s.doubles = c.doubles;
    s.triples = c.triples;
    s.totalBases = s.hits! + c.doubles + 2 * c.triples + 3 * (s.homeRuns ?? 0);
  }
}

export class EspnProvider implements GameStateProvider {
  readonly name = 'espn';
  readonly sports = ['nfl', 'ncaaf', 'mlb', 'soccer', 'mma'] as const;
  private leagueSlugs: { at: number; slugs: Map<string, string> } | null = null;

  constructor(
    private readonly fetcher: Fetcher = fetchJson,
    private readonly soccerLeagues: string[] = DEFAULT_SOCCER_LEAGUES,
    private readonly watchGuide?: NflWatchGuide
  ) {}

  /**
   * DraftKings lines from a game's summary. The summary keeps the closing
   * line after kickoff (the scoreboard drops odds once a game starts).
   */
  async fetchLines(
    sport: Sport,
    league: string | null,
    competitionId: string
  ): Promise<PregameLines | null> {
    const summary = await this.fetchSummary(sport, league, competitionId);
    const lines = pregameLines(summary.pickcenter);
    if (!lines) return null;
    // Tag the orientation: ESPN can swap home/away (neutral sites) between
    // fetches, and lines are stored by home/away.
    const cs = summary.header?.competitions?.[0]?.competitors ?? [];
    const home = cs.find((c) => c.homeAway === 'home');
    const away = cs.find((c) => c.homeAway === 'away');
    return home && away
      ? {
          ...lines,
          homeName: competitor(home).name,
          awayName: competitor(away).name,
        }
      : lines;
  }

  /** A game's summary: lines (pickcenter) and live win probability. */
  async fetchSummary(
    sport: Sport,
    league: string | null,
    competitionId: string
  ): Promise<EspnGameSummary> {
    const path =
      sport === 'soccer'
        ? `soccer/${league ?? this.soccerLeagues[0]}`
        : PATHS[sport].path;
    return (await this.fetcher(
      `${BASE}/${path}/summary?event=${competitionId}`
    )) as EspnGameSummary;
  }

  /** Player box score and touchdown plays from a game's summary. */
  async fetchPlayerStats(
    sport: Sport,
    league: string | null,
    competitionId: string
  ): Promise<PlayerStats | null> {
    const path =
      sport === 'soccer'
        ? `soccer/${league ?? this.soccerLeagues[0]}`
        : PATHS[sport].path;
    const summary = (await this.fetcher(
      `${BASE}/${path}/summary?event=${competitionId}`
    )) as EspnSummaryStats;
    return parsePlayerStats(summary, new Date().toISOString());
  }

  /** A game's two teams (ESPN ids and names), from its summary header. */
  async gameTeams(
    sport: Sport,
    league: string | null,
    competitionId: string
  ): Promise<{ id: string; name: string; abbr: string | null }[]> {
    const summary = await this.fetchSummary(sport, league, competitionId);
    return (summary.header?.competitions?.[0]?.competitors ?? [])
      .filter((c) => c.team?.id)
      .map((c) => ({
        id: c.team!.id,
        name: competitor(c).name,
        abbr: c.team?.abbreviation ?? null,
      }));
  }

  /** A team's full roster (grouped by position, or flat for the NBA). */
  async fetchRoster(sport: Sport, teamId: string): Promise<RosterPlayer[]> {
    if (sport === 'soccer') return [];
    const body = (await this.fetcher(
      `${BASE}/${PATHS[sport].path}/teams/${teamId}/roster`
    )) as EspnRoster;
    return (body.athletes ?? [])
      .flatMap((g) => g.items ?? [g])
      .flatMap((a) =>
        a.id && a.displayName ? [{ id: a.id, name: a.displayName }] : []
      );
  }

  /** A team's season shooting totals (team statistics); null if none. */
  async fetchTeamShooting(
    sport: Sport,
    teamId: string
  ): Promise<TeamShooting | null> {
    if (sport === 'soccer') return null;
    const body = (await this.fetcher(
      `${BASE}/${PATHS[sport].path}/teams/${teamId}/statistics`
    )) as EspnTeamStatistics;
    return parseTeamShooting(body, teamId);
  }

  private url(sport: Sport, league: string, date: string): string {
    if (sport === 'soccer') {
      const limit = league === ALL_SOCCER ? `&limit=${ALL_SOCCER_LIMIT}` : '';
      return `${BASE}/soccer/${league}/scoreboard?dates=${compactDate(date)}${limit}`;
    }
    const p = PATHS[sport];
    return `${BASE}/${p.path}/scoreboard?dates=${compactDate(date)}${p.query}`;
  }

  private leagues(sport: Sport): string[] {
    return sport === 'soccer' ? this.soccerLeagues : [PATHS[sport].league];
  }

  async listEvents(sport: Sport, date: string): Promise<ProviderEvent[]> {
    // ESPN buckets scoreboards by US Eastern date; a late local game can sit
    // on the next day's board, so read both and filter by local date. A
    // college game moved back a day can stay on its old board (2027 Rose
    // Bowl: played Jan 2, listed on Jan 1).
    const dates = [date, addDays(date, 1)];
    if (sport === 'ncaaf') dates.push(addDays(date, -1));
    const found = new Map<string, ProviderEvent>();
    for (const league of this.leagues(sport)) {
      for (const d of dates) {
        const board = (await this.fetcher(
          this.url(sport, league, d)
        )) as EspnScoreboard;
        for (const ev of parseEvents(sport, league, board)) {
          if (localDate(ev.startTime) === date) found.set(ev.id, ev);
        }
      }
    }
    if (sport === 'soccer') await this.listAllSoccer(date, found);
    return [...found.values()];
  }

  /**
   * Add events from ESPN's all-leagues board (any league: Brazil, Argentina,
   * League One...) not already found on a named league's board. Each keeps
   * its own league so polling and lines use that league's small board.
   */
  private async listAllSoccer(
    date: string,
    found: Map<string, ProviderEvent>
  ): Promise<void> {
    try {
      const slugs = await this.soccerLeagueSlugs();
      for (const d of [date, addDays(date, 1)]) {
        const board = (await this.fetcher(
          this.url('soccer', ALL_SOCCER, d)
        )) as EspnScoreboard;
        const leagueOf = allBoardLeagues(board, slugs);
        for (const ev of parseEvents('soccer', ALL_SOCCER, board)) {
          if (localDate(ev.startTime) !== date || found.has(ev.id)) continue;
          found.set(ev.id, {
            ...ev,
            league: leagueOf.get(ev.providerEventId) ?? ALL_SOCCER,
          });
        }
      }
    } catch {
      // The named leagues above still matched; this board only widens it.
    }
  }

  /** League id -> slug, refreshed daily; empty (league "all") if unavailable. */
  private async soccerLeagueSlugs(): Promise<Map<string, string>> {
    const now = Date.now();
    if (this.leagueSlugs && now - this.leagueSlugs.at < LEAGUE_LIST_TTL_MS) {
      return this.leagueSlugs.slugs;
    }
    try {
      const list = (await this.fetcher(
        `https://site.api.espn.com/apis/site/v2/leagues/dropdown?sport=soccer&limit=${ALL_SOCCER_LIMIT}`
      )) as Parameters<typeof parseLeagueList>[0];
      const slugs = parseLeagueList(list);
      if (slugs.size) this.leagueSlugs = { at: now, slugs };
      return slugs;
    } catch {
      return this.leagueSlugs?.slugs ?? new Map();
    }
  }

  async listTeams(sport: Sport): Promise<TeamListing[]> {
    // Soccer teams live in many leagues; resolve those from the schedule.
    if (sport === 'soccer' || sport === 'mma') return [];
    const res = (await this.fetcher(
      `${BASE}/${PATHS[sport].path}/teams?limit=1000`
    )) as {
      sports?: { leagues?: { teams?: { team: EspnCompetitor['team'] }[] }[] }[];
    };
    const teams = res.sports?.[0]?.leagues?.[0]?.teams ?? [];
    return teams.flatMap(({ team }) =>
      team ? [{ name: team.displayName, aliases: aliases({ team }) }] : []
    );
  }

  async getStates(refs: EventRef[]): Promise<Map<string, GameState>> {
    // One scoreboard request per (sport, league, Eastern date).
    const groups = new Map<string, BoardRef>();
    for (const r of refs) {
      const league = r.league ?? this.leagues(r.sport)[0]!;
      const date = localDate(r.startTime, 'America/New_York');
      groups.set(`${r.sport}|${league}|${date}`, {
        sport: r.sport,
        league,
        date,
      });
    }
    const wanted = new Set(refs.map((r) => r.id));
    const states = new Map<string, GameState>();
    await this.readBoards([...groups.values()], wanted, states);
    // Not on its own date's board: a game moved back a day can stay on its
    // old one (see listEvents).
    const moved = new Map<string, BoardRef>();
    for (const r of refs) {
      if (r.sport !== 'ncaaf' || states.has(r.id)) continue;
      const league = r.league ?? this.leagues(r.sport)[0]!;
      const date = addDays(localDate(r.startTime, 'America/New_York'), -1);
      moved.set(`${league}|${date}`, { sport: r.sport, league, date });
    }
    await this.readBoards([...moved.values()], wanted, states);
    return states;
  }

  /** Add the wanted events' states from these scoreboards. */
  private async readBoards(
    boards: BoardRef[],
    wanted: Set<string>,
    states: Map<string, GameState>
  ): Promise<void> {
    for (const g of boards) {
      const board = (await this.fetcher(
        this.url(g.sport, g.league, g.date)
      )) as EspnScoreboard;
      const parsed = parseScoreboard(g.sport, board).filter((s) =>
        wanted.has(s.eventId)
      );
      if (g.sport === 'nfl' && this.watchGuide) {
        const ev = board.events?.[0];
        await this.watchGuide.enrich(
          parsed,
          ev?.week?.number,
          ev?.season?.type
        );
      }
      for (const s of parsed) states.set(s.eventId, s);
    }
  }
}
