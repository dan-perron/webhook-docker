import type { Sport } from '../domain/types.js';
import { matchEvent, normalizeName } from '../matching/match.js';
import { localDate } from '../util/date.js';
import { appConfig } from '../config.js';
import { NflWatchGuide } from './nflWatch.js';
import { EspnProvider } from './espn.js';
import { EspnSeriesProvider } from './espnSeries.js';
import { MlbStatsProvider } from './mlbStats.js';
import type {
  Fetcher,
  GameStateProvider,
  PlayerStats,
  RosterPlayer,
  PregameLines,
  TeamShooting,
} from './types.js';

/** The event fields needed to look up its lines. */
export interface LinesTarget {
  id: string;
  sport: Sport;
  provider: string;
  providerEventId: string;
  league: string | null;
  startTime: string;
  homeName: string;
  awayName: string;
}

export interface Providers {
  /** The provider used to match and poll a sport. */
  forSport(sport: Sport): GameStateProvider;
  /** The provider that owns an event id ("espn:..." / "mlb:..."). */
  forEventId(id: string): GameStateProvider;
  /**
   * Free pregame/closing lines for an event from ESPN (DraftKings). MLB events
   * come from the Stats API, so they are found on ESPN by teams and date.
   */
  pregameLines(event: LinesTarget): Promise<PregameLines | null>;
  /**
   * Player box score and touchdowns (player props), from the ESPN summary.
   * MLB events come from the Stats API, so they are found on ESPN by teams
   * and date (once per event). Null when ESPN has no box score yet.
   */
  playerStats(event: LinesTarget): Promise<PlayerStats | null>;
  /**
   * A team's season shooting (first field goal type), by its name in the
   * event: its ESPN id from the game summary, then its team statistics.
   * Null when ESPN has no such team or no stats.
   */
  teamShooting(event: LinesTarget, team: string): Promise<TeamShooting | null>;
  /**
   * A team's full roster, by its name in the event (to tell namesakes apart);
   * null when ESPN has none.
   */
  roster(event: LinesTarget, team: string): Promise<RosterPlayer[] | null>;
  /** Playoff series (series markets), from ESPN team schedules. */
  series: EspnSeriesProvider;
}

/** MLB from the Stats API (richer base/out state); everything else ESPN. */
export function createProviders(fetcher?: Fetcher): Providers {
  const espn = new EspnProvider(
    fetcher,
    undefined,
    fetcher ? undefined : new NflWatchGuide(appConfig.viewingLocation)
  );
  const mlb = new MlbStatsProvider(fetcher);
  const series = new EspnSeriesProvider(espn, fetcher);
  const byName: Record<string, GameStateProvider> = { espn, mlb };
  // Non-ESPN events -> their ESPN competition (league, id), found once.
  const espnIds = new Map<string, { league: string | null; id: string }>();
  const espnEvent = async (event: LinesTarget) => {
    if (event.provider === 'espn')
      return { league: event.league, id: event.providerEventId };
    const hit = espnIds.get(event.id);
    if (hit) return hit;
    const listed = await espn.listEvents(
      event.sport,
      localDate(event.startTime)
    );
    const r = matchEvent([event.homeName, event.awayName], listed);
    if (r.status !== 'matched' || r.candidate.sides[0] !== 'home') return null;
    const found = {
      league: r.candidate.event.league,
      id: r.candidate.event.providerEventId,
    };
    espnIds.set(event.id, found);
    return found;
  };
  const espnTeam = async (event: LinesTarget, team: string) => {
    const e = await espnEvent(event);
    if (!e) return null;
    const teams = await espn.gameTeams(event.sport, e.league, e.id);
    const key = normalizeName(team);
    return (
      teams.find(
        (x) =>
          normalizeName(x.name) === key ||
          (x.abbr != null && normalizeName(x.abbr) === key)
      ) ?? null
    );
  };
  return {
    series,
    forSport: (sport) => (sport === 'mlb' ? mlb : espn),
    forEventId: (id) => {
      const p = byName[id.split(':')[0]!];
      if (!p) throw new Error(`No provider for event ${id}`);
      return p;
    },
    async playerStats(event) {
      const e = await espnEvent(event);
      return e ? espn.fetchPlayerStats(event.sport, e.league, e.id) : null;
    },
    async teamShooting(event, team) {
      const t = await espnTeam(event, team);
      return t ? espn.fetchTeamShooting(event.sport, t.id) : null;
    },
    async roster(event, team) {
      const t = await espnTeam(event, team);
      const players = t ? await espn.fetchRoster(event.sport, t.id) : [];
      return players.length ? players : null;
    },
    async pregameLines(event) {
      if (event.sport === 'mma') return null; // ESPN publishes no fight odds
      const e = await espnEvent(event);
      return e ? espn.fetchLines(event.sport, e.league, e.id) : null;
    },
  };
}
