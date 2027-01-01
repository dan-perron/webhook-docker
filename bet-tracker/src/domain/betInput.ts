import { z } from 'zod';
import { PROP_SPECS } from '../models/props.js';
import { DEFAULT_GIMME_P, DEFAULT_PICK_P } from './pickem.js';
import {
  BET_ORIGINS,
  BET_SPORTS,
  BOOST_KINDS,
  FIRST_FG_SPORTS,
  isSeriesMarket,
  MARKETS,
  PROP_SPORTS,
  PROP_TYPES,
  SELECTION_KINDS,
  SERIES_SPORTS,
} from './types.js';

// Structured bet input shared by the seed loader and the MCP add_bet tool.
// Units at this edge: dollars and American odds.

const american = z
  .number()
  .int()
  .refine(
    (n) => n <= -100 || n >= 100,
    'American odds must be <= -100 or >= +100'
  );

const dollars = z.number().positive().multipleOf(0.01);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

export const legInputSchema = z
  .object({
    sport: z.enum(BET_SPORTS),
    /**
     * Local (America/Chicago) date of the event; series markets: the date of
     * any game in the series (e.g. the next one).
     */
    eventDate: date.optional(),
    /** The two teams/fighters, any order. */
    participants: z.tuple([z.string().min(1), z.string().min(1)]).optional(),
    eventLabel: z.string().min(1).optional(),
    market: z.enum(MARKETS),
    selection: z
      .object({
        kind: z.enum(SELECTION_KINDS),
        /** Required when kind = team: which participant is backed. */
        team: z.string().min(1).optional(),
      })
      .optional(),
    /** market future: what it is, the pick, and when it settles. */
    future: z
      .object({
        description: z.string().min(1),
        selection: z.string().min(1),
        settlesOn: date,
      })
      .optional(),
    /** market player_prop: the prop, player and the player's team. */
    prop: z
      .object({
        type: z.enum(PROP_TYPES),
        player: z.string().min(1),
        /** One of participants. */
        team: z.string().min(1),
      })
      .optional(),
    /**
     * Spread from the selection's perspective, the total, a prop line, or
     * a series spread in games (e.g. -2.5).
     */
    line: z.number().nullish(),
    price: american,
    /** The leg's price when Claude recommended it (American; optional). */
    recommendedPrice: american.nullish(),
  })
  .superRefine((leg, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: 'custom', message });
    if (leg.market === 'future') {
      if (!leg.future)
        issue('future needs future {description, selection, settlesOn}');
      if (leg.participants || leg.selection || leg.prop || leg.line != null)
        issue(
          'future takes future {description, selection, settlesOn} only (no participants, selection, prop or line)'
        );
      return;
    }
    if (leg.future) issue('future is only for market future');
    if (!leg.eventDate) issue('eventDate is required');
    if (!leg.participants) issue('participants are required');
    if (!leg.selection) return issue('selection is required');
    if (!leg.participants) return;
    const { kind, team } = leg.selection;
    if (leg.market === 'player_prop') {
      if (!leg.prop)
        return issue('player_prop needs prop {type, player, team}');
      const spec = PROP_SPECS[leg.prop.type];
      if (!(spec.sports as readonly string[]).includes(leg.sport))
        issue(
          `${leg.prop.type} is for ${spec.sports.join(', ')} only (got ${leg.sport})`
        );
      if (!leg.participants.includes(leg.prop.team))
        issue(`prop.team "${leg.prop.team}" is not one of participants`);
      if (!spec.selections.includes(kind))
        issue(
          `${leg.prop.type} selections: ${spec.selections.join(', ')} (got ${kind})`
        );
      // yes on an over/under type (to hit a HR) means over its yes line.
      const needsLine = spec.line && kind !== 'yes';
      if (needsLine && leg.line == null) issue(`${leg.prop.type} needs a line`);
      if (!needsLine && leg.line != null)
        issue(
          spec.line
            ? `${leg.prop.type} yes takes no line (it is over ${spec.yesLine})`
            : `${leg.prop.type} takes no line`
        );
      return;
    }
    if (leg.prop) issue('prop is only for market player_prop');
    const fgKind = kind === 'made2' || kind === 'made3';
    if (leg.market === 'first_fg_type') {
      if (!(FIRST_FG_SPORTS as readonly string[]).includes(leg.sport))
        issue(`first_fg_type: ${FIRST_FG_SPORTS.join(', ')} only`);
      if (!fgKind) issue('first_fg_type selections: made2, made3');
      if (!team) issue('first_fg_type needs selection.team');
      else if (!leg.participants.includes(team))
        issue(`selection.team "${team}" is not one of participants`);
      if (leg.line != null) issue('first_fg_type takes no line');
      return;
    }
    if (fgKind) issue('made2/made3 selections are for first_fg_type only');
    if (isSeriesMarket(leg.market)) {
      if (!(SERIES_SPORTS as readonly string[]).includes(leg.sport))
        issue(`series markets: ${SERIES_SPORTS.join(', ')} only`);
      if (kind !== 'team') return issue(`${leg.market} takes a team selection`);
      if (!team) return issue('team selection needs selection.team');
      if (!leg.participants.includes(team))
        issue(`selection.team "${team}" is not one of participants`);
      if (leg.market === 'series_spread' && leg.line == null)
        issue('series_spread needs a line (games, e.g. -2.5)');
      if (leg.market === 'series_winner' && leg.line != null)
        issue('series_winner takes no line');
      return;
    }
    if (kind === 'yes') issue('yes selections are for player props only');
    if (kind === 'team') {
      if (!team) {
        ctx.addIssue({
          code: 'custom',
          message: 'team selection needs selection.team',
        });
      } else if (!leg.participants.includes(team)) {
        ctx.addIssue({
          code: 'custom',
          message: `selection.team "${team}" is not one of participants`,
        });
      }
    }
    if ((kind === 'over' || kind === 'under') !== (leg.market === 'total')) {
      ctx.addIssue({
        code: 'custom',
        message: 'over/under selections go with the total market only',
      });
    }
    if (kind === 'draw' && leg.market !== 'moneyline3way') {
      ctx.addIssue({
        code: 'custom',
        message: 'draw is only valid on moneyline3way',
      });
    }
    if (
      (leg.market === 'spread' || leg.market === 'total') &&
      leg.line == null
    ) {
      ctx.addIssue({ code: 'custom', message: `${leg.market} needs a line` });
    }
    if (
      (leg.market === 'moneyline' || leg.market === 'moneyline3way') &&
      leg.line != null
    ) {
      ctx.addIssue({ code: 'custom', message: `${leg.market} takes no line` });
    }
  });

const betInputObject = z.object({
  book: z.string().min(1),
  externalBetId: z.string().min(1).optional(),
  /** ISO 8601 with offset. */
  placedAt: z.iso.datetime({ offset: true }).optional(),
  /** Placed with the game in progress (entered odds aren't a pregame prior). */
  placedLive: z.boolean().default(false),
  stake: dollars,
  /** Price at placement, before any boost. */
  price: american,
  boostPct: z.number().positive().optional(),
  boostKind: z.enum(BOOST_KINDS).optional(),
  boostedPrice: american.optional(),
  /** Total payout (stake + profit) the book stated; bonus bet: profit only. */
  statedPayout: dollars.optional(),
  /** Placed with a sportsbook bonus bet (stake not cash, not returned). */
  bonusBet: z.boolean().default(false),
  /**
   * A per-wager fee in cents (e.g. the 50-cent Illinois wager tax DK and
   * FanDuel pass through): a cash cost in value/EV and P&L, not stake.
   */
  feeCents: z.number().int().nonnegative().optional(),
  tokenInfo: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
  /** recommended = Claude recommended it as +EV; own = Dan's one-off. */
  origin: z.enum(BET_ORIGINS).optional(),
  /** When Claude recommended it (ISO 8601 with offset). */
  recommendedAt: z.iso.datetime({ offset: true }).optional(),
  legs: z.array(legInputSchema).min(1),
  /** Promos this bet uses: linked, and each set to used. */
  promoIds: z.array(z.number().int().positive()).optional(),
});

export const betInputSchema = betInputObject.superRefine((bet, ctx) => {
  if (bet.boostKind === 'winnings_boost')
    ctx.addIssue({
      code: 'custom',
      message: 'winnings_boost is for pickem entries only',
    });
  if ((bet.boostPct == null) !== (bet.boostKind == null)) {
    ctx.addIssue({
      code: 'custom',
      message: 'boostPct and boostKind go together',
    });
  }
  if (bet.legs.length === 1 && bet.legs[0]!.price !== bet.price) {
    ctx.addIssue({
      code: 'custom',
      message: 'single bet: leg price must equal bet price',
    });
  }
});

// --- Pick6 entries (type 'pickem') -------------------------------------------

/** One More/Less pick. No odds: `pregameP` is Dan's own P(win), used as is. */
const pickObject = z.object({
  sport: z.enum(PROP_SPORTS),
  /** Local (America/Chicago) date of the game. */
  eventDate: date,
  /** The two teams, any order. */
  participants: z.tuple([z.string().min(1), z.string().min(1)]),
  eventLabel: z.string().min(1).optional(),
  player: z.string().min(1),
  /** The player's team: one of participants. */
  team: z.string().min(1),
  stat: z.enum(PROP_TYPES),
  line: z.number().nonnegative(),
  side: z.enum(['more', 'less']),
  /** The pick's payout multiplier: recorded and shown, not used in payouts. */
  multiplier: z.number().positive().default(1),
  /** P(win) before the game; default 0.5, or 0.99 for a Gimme. */
  pregameP: z.number().gt(0).lt(1).optional(),
  gimme: z.boolean().default(false),
});

export const pickInputSchema = pickObject
  .superRefine((p, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: 'custom', message });
    const spec = PROP_SPECS[p.stat];
    if (!spec.sports.includes(p.sport))
      issue(`${p.stat} is for ${spec.sports.join(', ')} only (got ${p.sport})`);
    if (!p.participants.includes(p.team))
      issue(`team "${p.team}" is not one of participants`);
    if (p.stat === 'anytime_td' && p.line !== 0.5)
      issue('anytime_td picks are More/Less 0.5');
  })
  .transform((p) => ({
    ...p,
    pregameP: p.pregameP ?? (p.gimme ? DEFAULT_GIMME_P : DEFAULT_PICK_P),
  }));

export const pickemInputSchema = z.strictObject({
  type: z.literal('pickem'),
  ...betInputObject.pick({
    book: true,
    externalBetId: true,
    placedAt: true,
    placedLive: true,
    stake: true,
    bonusBet: true,
    feeCents: true,
    tokenInfo: true,
    notes: true,
    origin: true,
    recommendedAt: true,
    promoIds: true,
  }).shape,
  /** The minimum payout ("$60 or more") in dollars, before any boost. */
  minPayout: dollars,
  /** Winnings boost percent: multiplies the whole payout (6x + 50% = 9x). */
  boostPct: z.number().positive().optional(),
  boostKind: z.literal('winnings_boost').optional(),
  picks: z.array(pickInputSchema).min(2).max(8),
});

/**
 * MCP add_bet's one flat shape for both kinds (an MCP input must be a single
 * object). It only documents and type-checks fields; `parseAddBet` decides.
 */
export const addBetInputSchema = z.object({
  ...betInputObject.shape,
  type: z
    .literal('pickem')
    .optional()
    .describe('pickem = a DraftKings Pick6 entry; omit for a sportsbook bet'),
  price: betInputObject.shape.price
    .optional()
    .describe('Required for a sportsbook bet; never on a pickem entry'),
  legs: betInputObject.shape.legs
    .optional()
    .describe('Required for a sportsbook bet; a pickem entry has picks'),
  minPayout: dollars
    .optional()
    .describe(
      'pickem: the minimum payout in dollars ("$60 or more" = 60), before any winnings boost'
    ),
  picks: z
    .array(pickObject)
    .optional()
    .describe('pickem: 2 to 8 More/Less picks'),
});

export type PickInput = z.input<typeof pickInputSchema>;
export type ParsedPick = z.output<typeof pickInputSchema>;
export type PickemInput = z.input<typeof pickemInputSchema>;
export type LegInput = z.infer<typeof legInputSchema>;
export type BetInput = z.input<typeof betInputSchema>;
export type ParsedBetInput = z.output<typeof betInputSchema>;
