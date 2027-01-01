import { beforeEach, describe, expect, it } from 'vitest';
import { appConfig } from '../src/config.js';
import { createPickem, getBet, updateLeg } from '../src/db/bets.js';
import { openDb, type Db } from '../src/db/client.js';
import {
  legInputSchema,
  pickInputSchema,
  type PickInput,
  type PickemInput,
} from '../src/domain/betInput.js';
import { createProviders } from '../src/gamestate/registry.js';
import { parsePlayerStats } from '../src/gamestate/espn.js';
import type { GameState, PlayerStats } from '../src/gamestate/types.js';
import { confirmLegMatch, matchLegs } from '../src/matching/service.js';
import {
  evaluateProp,
  findPlayer,
  isInitialName,
  type PropLeg,
  type PropParams,
} from '../src/models/props.js';
import { Tracker } from '../src/tracker/tracker.js';
import { betViewById } from '../src/tracker/views.js';
import { fakeFetcher, fixture } from './helpers/fixtures.js';
import { PARAMS, state } from './helpers/states.js';

// College football Pick6. Recorded ESPN finals (trimmed), both in 2 OT:
// - Texas Tech 33 @ Miami 35, 12/19. Castellanos 240 passing and 69 rushing
//   yards; Kenny Johnson 105 receiving; Terrance Carter Jr. 4 catches with
//   both his TDs in overtime; Toney 12 catches for 90; Fletcher 28 rushing.
// - Washington 33 @ Oregon 27, 11/28. Devin and Devon Jackson both play for
//   Oregon; Dakorien Moore has 67 receiving yards, Dante Moore no line.
// Plus ESPN's Jan 1 board before kickoff: the Rose Bowl (Texas v Wake Forest)
// was moved to Jan 2 and is still listed there.
// Rosters are ESPN's as of 2027-01-01. Live overtime states are built by hand.

const TECH = 'Texas Tech Red Raiders';
const MIAMI = 'Miami Hurricanes';
const OREGON = 'Oregon Ducks';
const UW = 'Washington Huskies';

const ROUTES: Record<string, string> = {
  'college-football/scoreboard?dates=20261219':
    'espn/ncaaf-20261219-final.json',
  'college-football/scoreboard?dates=20261128':
    'espn/ncaaf-20261128-final.json',
  'college-football/scoreboard?dates=20270101': 'espn/ncaaf-20270101-cfp.json',
  'college-football/summary?event=401874298':
    'espn/summary-ncaaf-401874298-final.json',
  'college-football/summary?event=401858541':
    'espn/summary-ncaaf-401858541-final.json',
  'college-football/teams/2641/roster': 'espn/roster-ncaaf-texas-tech.json',
  'college-football/teams/2483/roster': 'espn/roster-ncaaf-oregon.json',
};

const box = (file: string): PlayerStats =>
  parsePlayerStats(fixture(file), '2026-12-20T05:00:00.000Z')!;
const techBox = box('espn/summary-ncaaf-401874298-final.json');

describe('ncaaf pick input', () => {
  const p = (stat: string, sport = 'ncaaf') =>
    pickInputSchema.safeParse({
      sport,
      eventDate: '2026-12-19',
      participants: [TECH, MIAMI],
      player: 'Malachi Toney',
      team: MIAMI,
      stat,
      line: 0.5,
      side: 'more',
    });

  it('takes the five NFL stats and refuses others', () => {
    for (const s of [
      'passing_yards',
      'rushing_yards',
      'receiving_yards',
      'receptions',
      'anytime_td',
    ])
      expect(p(s).success).toBe(true);
    expect(p('points').error!.issues[0]!.message).toBe(
      'points is for nba only (got ncaaf)'
    );
    expect(p('receptions', 'nba').error!.issues[0]!.message).toBe(
      'receptions is for nfl, ncaaf only (got nba)'
    );
  });

  it('takes sportsbook ncaaf props too', () => {
    expect(
      legInputSchema.safeParse({
        sport: 'ncaaf',
        eventDate: '2026-12-19',
        participants: [TECH, MIAMI],
        market: 'player_prop',
        prop: { type: 'receptions', player: 'Malachi Toney', team: MIAMI },
        selection: { kind: 'over' },
        line: 7.5,
        price: -110,
      }).success
    ).toBe(true);
  });

  it('has college SDs in the app config', () => {
    expect(Object.keys(appConfig.props.ncaaf!.sd).sort()).toEqual([
      'passing_yards',
      'receiving_yards',
      'receptions',
      'rushing_yards',
    ]);
  });
});

describe('player names', () => {
  const stats = (names: string[], roster?: string[]): PlayerStats => ({
    final: true,
    players: names.map((name, i) => ({
      name,
      id: `${i}`,
      team: MIAMI,
      stats: {},
    })),
    touchdowns: [],
    ...(roster
      ? {
          rosters: {
            [MIAMI]: roster.map((name, i) => ({ id: `r${i}`, name })),
          },
        }
      : {}),
    fetchedAt: '',
  });
  const who = (s: PlayerStats, name: string, team = MIAMI) =>
    findPlayer(s, name, team);

  it('skips the " Team" row', () => {
    expect(techBox.players.some((l) => l.name.trim() === 'Team')).toBe(false);
  });

  it('ignores suffix, punctuation and spacing of initials', () => {
    expect(who(techBox, 'Mark Fletcher').player!.name).toBe(
      'Mark Fletcher Jr.'
    );
    expect(who(techBox, 'JKoby Williams', TECH).player!.name).toBe(
      "J'Koby Williams"
    );
    expect(who(stats(['CJ Baxter']), 'C. J. Baxter').player!.name).toBe(
      'CJ Baxter'
    );
  });

  it('looks within the team only', () => {
    expect(who(techBox, 'Malachi Toney', TECH)).toMatchObject({
      player: null,
      candidates: [],
    });
  });

  it('D. and L. Phillips Jr. are told apart; a bare D. is not guessed', () => {
    const s = stats(['Devin Phillips Jr.', 'Luke Phillips Jr.']);
    expect(who(s, 'D. Phillips Jr.').player!.name).toBe('Devin Phillips Jr.');
    const two = stats(['Devin Phillips Jr.', 'Dante Phillips Jr.']);
    expect(who(two, 'D. Phillips Jr.')).toMatchObject({
      player: null,
      candidates: ['Devin Phillips Jr.', 'Dante Phillips Jr.'],
    });
    const one = stats(['Devin Phillips Jr.', 'Dante Phillips']);
    expect(who(one, 'D. Phillips Jr.').player!.name).toBe('Devin Phillips Jr.');
    expect(who(one, 'D. Phillips').candidates).toHaveLength(2);
    expect(
      who(stats(['Devin Phillips III']), 'D. Phillips Jr.').player
    ).toBeNull();
  });

  it('a namesake on the roster alone is enough to be unsure', () => {
    const s = stats(['Devin Phillips'], ['Dante Phillips']);
    expect(who(s, 'D. Phillips').candidates).toHaveLength(2);
    expect(who(s, 'Devin Phillips').player!.name).toBe('Devin Phillips');
    expect(who(stats(['Devin Phillips']), 'D. Phillips').unchecked).toBe(true);
  });

  it('only a lone first letter is an initial', () => {
    expect(isInitialName('D. Phillips Jr.')).toBe(true);
    expect(isInitialName('D.J. Moore')).toBe(false);
    expect(isInitialName('Devin Phillips')).toBe(false);
  });
});

// Round SDs, so the numbers below can be checked by hand.
const PROPS: Partial<PropParams> = {
  ncaaf: {
    sd: {
      passing_yards: 80,
      rushing_yards: 40,
      receiving_yards: 40,
      receptions: 2,
    },
  },
};

describe('college overtime', () => {
  const ot = (period: number, over: Partial<GameState> = {}) =>
    state('ncaaf', {
      homeScore: 27,
      awayScore: 27,
      period,
      clockSeconds: 0,
      fractionRemaining: 0,
      ...over,
    });
  const ball = (possession: 'home' | 'away') => ({
    situation: {
      kind: 'football' as const,
      possession,
      down: 1,
      distance: 10,
      yardsToGoal: 25,
      text: null,
    },
  });
  const live: PlayerStats = {
    final: false,
    players: [{ name: 'A Back', team: MIAMI, stats: { rushingYards: 50 } }],
    touchdowns: [],
    fetchedAt: '',
  };
  const td = (s: GameState) =>
    evaluateProp(
      {
        propType: 'anytime_td',
        player: 'A Back',
        team: MIAMI,
        side: 'home',
        kind: 'over',
        line: 0.5,
        pick6: true,
      },
      s,
      live,
      0.5,
      PROPS
    ).outcome.win;

  it('a TD can still come: 19% of a game per possession', () => {
    // OT1 with the ball: 1 + 0.3 possessions; 1 - 0.5^(0.19 x 1.3).
    expect(td(ot(5, ball('home')))).toBeCloseTo(1 - 0.5 ** 0.247, 10);
    // Without it he may have had his turn: 0.5 + 0.3.
    expect(td(ot(5, ball('away')))).toBeCloseTo(1 - 0.5 ** 0.152, 10);
    // OT2, with the ball: the last possession that counts.
    expect(td(ot(6, ball('home')))).toBeCloseTo(1 - 0.5 ** 0.19, 10);
    // Level at 0:00 of the 4th: overtime is coming.
    expect(td(ot(4))).toBeCloseTo(1 - 0.5 ** 0.247, 10);
  });

  it('nothing counts from the third overtime, or after a decided 4th', () => {
    expect(td(ot(7, ball('home')))).toBe(0);
    expect(td(ot(4, { home: { name: 'Home', abbr: 'H', score: 30 } }))).toBe(0);
  });

  it('yardage: 5% of a game per possession, not a false 0 or 1', () => {
    const r = evaluateProp(
      {
        propType: 'rushing_yards',
        player: 'A Back',
        team: MIAMI,
        side: 'home',
        kind: 'over',
        line: 54.5,
      },
      ot(6, ball('home')),
      live,
      0.5,
      PROPS
    );
    // mean 50 + 54.5 x 0.05 = 52.725; sd 40 x sqrt(0.05) = 8.944;
    // P = 1 - Φ(1.775 / 8.944 = 0.1985) = 0.4213.
    expect(r.outcome.win).toBeCloseTo(0.4213, 3);
    expect(r.status).toBe('open');
  });

  it('the NFL keeps its clock: no time left means no more to come', () => {
    const leg: PropLeg = {
      propType: 'anytime_td',
      player: 'A Back',
      team: MIAMI,
      kind: 'yes',
      line: null,
    };
    expect(
      evaluateProp(leg, { ...ot(5), sport: 'nfl' }, live, 0.5).outcome.win
    ).toBe(0);
  });
});

// --- Entries ------------------------------------------------------------------

let db: Db;
let clock: Date;
let tracker: Tracker;
let providers: ReturnType<typeof createProviders>;
let requested: string[];
let routes: Record<string, string>;

beforeEach(() => {
  db = openDb(':memory:');
  routes = { ...ROUTES };
  const fake = fakeFetcher(routes);
  requested = fake.requested;
  providers = createProviders(fake.fetcher);
  // Twelve days after the bowl: every entry here is a backfill.
  clock = new Date('2027-01-01T18:00:00.000Z');
  tracker = new Tracker(db, providers, {
    params: PARAMS,
    props: PROPS,
    polling: { liveSeconds: 30, scheduledSeconds: 600 },
    now: () => clock,
  });
});

const pick = (
  player: string,
  team: string,
  stat: PickInput['stat'],
  side: 'more' | 'less',
  line: number,
  over: Partial<PickInput> = {}
): PickInput => ({
  sport: 'ncaaf',
  eventDate: '2026-12-19',
  participants: [TECH, MIAMI],
  player,
  team,
  stat,
  side,
  line,
  ...over,
});
const oregon = (
  player: string,
  stat: PickInput['stat'],
  side: 'more' | 'less',
  line: number
) =>
  pick(player, OREGON, stat, side, line, {
    eventDate: '2026-11-28',
    participants: [UW, OREGON],
  });
// 90 receiving yards, 240 passing yards.
const toney = pick('Malachi Toney', MIAMI, 'receiving_yards', 'more', 70.5);
const qbLess = pick('Thomas Castellanos', TECH, 'passing_yards', 'less', 250.5);

async function add(picks: PickInput[], over: Partial<PickemInput> = {}) {
  const b = createPickem(db, {
    type: 'pickem',
    book: 'DraftKings',
    placedAt: '2026-11-28T14:00:00Z',
    stake: 10,
    minPayout: 60,
    picks,
    ...over,
  });
  const matched = await matchLegs(
    db,
    providers,
    b.legs.map((l) => l.id)
  );
  return { id: b.bet.id, matched };
}
const view = (id: number) => betViewById(db, getBet(db, id)!);

describe('ncaaf entries entered after the games', () => {
  it('3 picks with a Gimme: a More and a Less win, settled at the game end', async () => {
    const { id, matched } = await add([
      toney,
      qbLess,
      pick('Mark Fletcher', MIAMI, 'rushing_yards', 'more', 0.5, {
        gimme: true,
      }),
    ]);
    expect(matched.map((m) => m.status)).toEqual([
      'matched',
      'matched',
      'matched',
    ]);
    await tracker.tick();
    const v = view(id);
    expect(v.legs.map((l) => l.status)).toEqual(['won', 'won', 'won']);
    expect(v).toMatchObject({
      status: 'won',
      pickem: { picksShareGame: true },
    });
    expect(v.legs[2]!.pick).toMatchObject({ gimme: true, pregameP: 0.99 });
    expect(v.settledAt!.slice(0, 10)).toBe('2026-12-20');
  });

  it('4 picks, three from one game, with a 50% winnings boost', async () => {
    const { id } = await add(
      [
        toney,
        qbLess,
        // Both of his touchdowns came in overtime.
        pick('Terrance Carter Jr.', TECH, 'anytime_td', 'more', 0.5),
        oregon('Dakorien Moore', 'receptions', 'more', 5.5),
      ],
      { boostPct: 50, boostKind: 'winnings_boost' }
    );
    await tracker.tick();
    expect(view(id)).toMatchObject({
      status: 'won',
      payout: 90,
      pickem: { minPayout: 60, boostedMinPayout: 90, picksShareGame: true },
    });
  });

  it('one miss loses', async () => {
    const { id } = await add([
      toney,
      pick('Thomas Castellanos', TECH, 'passing_yards', 'more', 250.5),
    ]);
    await tracker.tick();
    expect(view(id).status).toBe('lost');
  });

  it('a player with no box score line is never a loss', async () => {
    const { id } = await add([
      toney,
      pick('Nobody Atall', MIAMI, 'receptions', 'more', 2.5),
    ]);
    await tracker.tick();
    const v = view(id);
    expect(v).toMatchObject({
      status: 'open',
      pickem: { needsSettling: true, droppedLegIds: [v.legs[1]!.id] },
    });
  });

  it('an unclear name is flagged, and update_leg player settles it', async () => {
    // The box score lists only Dakorien; Dante is on the roster.
    const { id } = await add([
      toney,
      oregon('D. Moore', 'receiving_yards', 'more', 60.5),
    ]);
    await tracker.tick();
    let v = view(id);
    expect(v.status).toBe('open');
    expect(v.pickem!.needsSettling).toBe(true);
    expect(v.legs[1]!.prop!.note).toMatch(/could be/);
    expect(v.legs[1]!.prop!.note).toContain('Dakorien Moore');
    expect(v.legs[1]!.prop!.note).toContain('Dante Moore');

    updateLeg(db, v.legs[1]!.id, { player: 'Dakorien Moore' });
    tracker.recomputeBet(id);
    v = view(id);
    expect(v.status).toBe('won');
    expect(v.pickem!.needsSettling).toBeUndefined();
  });

  it('two in the box score: D. Jackson is Devin or Devon', async () => {
    const { id } = await add([
      toney,
      oregon('D. Jackson', 'receptions', 'less', 1.5),
    ]);
    await tracker.tick();
    expect(view(id)).toMatchObject({
      status: 'open',
      pickem: { needsSettling: true },
    });
  });

  it('an initial with one match on the roster settles', async () => {
    const { id } = await add([
      toney,
      pick('T. Castellanos', TECH, 'passing_yards', 'less', 250.5),
    ]);
    await tracker.tick();
    expect(view(id).status).toBe('won');
    expect(requested.filter((u) => u.includes('/roster'))).toHaveLength(1);
  });

  it('without the roster an initial waits, and is retried hourly', async () => {
    delete routes['college-football/teams/2641/roster'];
    const { id } = await add([
      toney,
      pick('T. Castellanos', TECH, 'passing_yards', 'less', 250.5),
    ]);
    await tracker.tick();
    expect(view(id)).toMatchObject({
      status: 'open',
      pickem: { needsSettling: true },
    });
    Object.assign(routes, ROUTES);
    clock = new Date(clock.getTime() + 61 * 60_000);
    await tracker.tick();
    expect(view(id).status).toBe('won');
  });
});

describe('ncaaf matching', () => {
  const TEXAS = 'Texas Longhorns';
  const WAKE = 'Wake Forest Demon Deacons';
  const rose = (team: string, teams: [string, string]) =>
    pick('X Y', team, 'receptions', 'more', 1.5, {
      eventDate: '2027-01-02',
      participants: teams,
    });

  it('a neutral-site CFP game, either team order, still on its old date board', async () => {
    const { id, matched } = await add([
      rose(TEXAS, [TEXAS, WAKE]),
      rose(WAKE, [WAKE, TEXAS]),
    ]);
    // ESPN has Wake Forest as home; played Jan 2, listed under Jan 1.
    expect(matched).toMatchObject([
      { status: 'matched', eventId: 'espn:ncaaf:401874321', side: 'away' },
      { status: 'matched', eventId: 'espn:ncaaf:401874321', side: 'home' },
    ]);
    const r = await tracker.tick();
    expect(r.errors).toEqual([]);
    expect(r.polled).toContain('espn:ncaaf:401874321');
    expect(view(id).status).toBe('open');
  });

  it('an unsure match keeps candidates for confirm_match', async () => {
    const { matched } = await add([
      toney,
      pick('Malachi Toney', 'Miami', 'receptions', 'more', 1.5, {
        participants: ['Texas', 'Miami'],
      }),
    ]);
    const m = matched[1]!;
    expect(m.status).toBe('needs_confirmation');
    expect(m.candidates.length).toBeGreaterThan(0);
    const r = confirmLegMatch(db, m.legId, m.candidates[0]!.eventId!);
    expect(r).toMatchObject({ status: 'matched', side: 'home' });
  });
});
