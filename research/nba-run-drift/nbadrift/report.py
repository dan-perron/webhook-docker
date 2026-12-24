"""Build RESULTS.md and drift.png from dev.json, holdout.json, sensitivity.json,
clockcheck.txt and verdict.txt."""
import datetime as dt, json, os
from zoneinfo import ZoneInfo
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
from .run import DRIFT, ROOT


def load(name):
    with open(os.path.join(ROOT, name)) as f:
        return json.load(f) if name.endswith('.json') else f.read().strip()


def ci(b, k=1, d=1):
    return f'{k * b[0]:+.{d}f} [{k * b[1]:+.{d}f}, {k * b[2]:+.{d}f}]'


def reads(b):
    return 'made money' if b[1] > 0 else 'lost money' if b[2] < 0 else 'no edge shown'


def trades_table(r):
    out = ['| Side, exit | Trades | Before costs, ¢ | After costs, ¢ | Before, % of stake | After, % of stake | After costs |',
           '|---|--:|--:|--:|--:|--:|---|']
    for k, v in r['table'].items():
        out.append(f'| {k} | {v["n"]} | {ci(v["gross"])} | {ci(v["net"])} | {ci(v["gross_pct"], 100)} | {ci(v["net_pct"], 100)} | {reads(v["net"])} |')
    return out


def counts(d):
    return '; '.join(f'{k}: {v}' for k, v in sorted(d.items())) or 'none'


def peak_rows(name, p):
    e, c = p['point'], p['ci']
    f = p['first']
    row = lambda what, n, i: f'| {name} | {what} | {n} | {e[i]:+.1f} [{c[0][i]:+.1f}, {c[1][i]:+.1f}] |'
    return [f'| {name} | first new high per game | {f["n"]} | {ci(f["edge"])} |',
            row('all new-high minutes', f'{sum(x[0] for x in p["hi"]):.0f} in {p["games_hi"]} games', 0),
            row('other minutes, same price mix', f'{sum(x[0] for x in p["ot"]):.0f} in {p["games_ot"]} games', 1),
            row('**difference**', '', 2)]


def plot(dev, held):
    fig, axes = plt.subplots(1, 2, figsize=(10, 4.2), sharey=True)
    for ax, r, name in zip(axes, (dev, held), ('First 70% of games', 'Last 30% of games')):
        x, b = list(DRIFT), r['drift']
        ax.axhline(0, color='#888', lw=.8)
        ax.axvline(0, color='#888', lw=.8, ls=':')
        ax.fill_between(x, [v[1] for v in b], [v[2] for v in b], color='#1f6feb', alpha=.2, lw=0, label='95% band')
        ax.plot(x, [v[0] for v in b], color='#1f6feb', marker='o', ms=3.5, label='average')
        ax.set_title(f'{name} ({r["drift_n"]} signals)', fontsize=11)
        ax.set_xlabel('minutes after the first quote following the signal')
        ax.spines[['top', 'right']].set_visible(False)
    axes[0].set_ylabel('change in running team\'s midpoint, ¢')
    axes[0].legend(frameon=False, loc='lower right')
    fig.tight_layout()
    fig.savefig(os.path.join(ROOT, 'drift.png'), dpi=140)


def main():
    dev, held, sens = load('dev.json'), load('holdout.json'), load('sensitivity.json')
    plot(dev, held)
    main5 = held['table']['FOLLOW 5 min']
    se = main5['net'][3]
    L = ['# Do Kalshi NBA prices keep drifting after a run?', '', load('verdict.txt'), '',
         '## Main question', '',
         f'FOLLOW with the 5-minute exit on the last 30% of games: **{ci(main5["net"])}¢ per contract after costs**, {main5["n"]} trades: **{reads(main5["net"])}**. '
         f'Before costs it was {ci(main5["gross"])}¢. With this many trades the test could reliably (80% power) detect an average of about {2.8 * se:.1f}¢ either way.', '',
         'Brackets are 95% intervals from resampling games. "Before costs" is midpoint to midpoint; "after costs" buys at the ask, sells at the bid and pays 0.07 x P x (1-P) per market order (nothing at settlement).', '']
    for name, r in (('First 70% (development)', dev), ('Last 30% (scored once)', held)):
        L += [f'## {name}', '', f'{r["games"]} games, {r["from"]} to {r["to"]}; {r["signals"]} had a signal.', '', *trades_table(r), '',
              f'Skipped entries: {counts(r["skipped"])}.', '', f'How exits filled: {counts(r["exits"])}.', '']
    L += ['## Average drift after the signal', '', '![Average price drift](drift.png)', '']
    combos = len(sens)
    pos = [s for s in sens if s['net'] and s['net'][1] > 0]
    L += ['## Sensitivity (exploratory, first 70% only)', '',
          f'{combos} combinations tried: run size 4/5/6/8 x entry delay 0/30/60/120 s x exit 1/3/5/10 min/settlement x both sides. '
          f'{len(pos)} had a 95% interval entirely above zero; {sum(1 for s in sens if s["net"] and s["net"][2] < 0)} were entirely below. '
          f'With no edge at all and no costs, about {combos * .025:.0f} would land above zero by chance. Entries here are the first real trade at the ask after the delay.', '',
          'After-cost ¢ per contract, 5-minute exit:', '', '| Run | Side | 0 s | 30 s | 60 s | 120 s |', '|--:|---|--:|--:|--:|--:|']
    at = {(s['run'], s['side'], s['delay'], s['hold']): s for s in sens}
    for r in (4, 5, 6, 8):
        for side in ('FOLLOW', 'FADE'):
            L.append(f'| {r}+ | {side} | ' + ' | '.join(ci(at[r, side, d, 5]['net']) for d in (0, 30, 60, 120)) + ' |')
    late = [s for s in pos if s['delay'] > 0]
    L += ['', f'**{len(pos) - len(late)} of the {len(pos)} positive combinations use a 0-second delay.** ESPN stamps a play within about 5 seconds of the price jump, so those entries '
          'are often at a price that has not yet reacted to the basket. That is a race against people at the arena and faster feeds, not a price you could expect to get. '
          f'With a delay of 30 seconds or more, {len(late) or "none"} were positive.']
    L += ['', 'After-cost ¢ per contract, 5+ run, 60 s delay:', '', '| Side | 1 min | 3 min | 5 min | 10 min | settlement |', '|---|--:|--:|--:|--:|--:|']
    for side in ('FOLLOW', 'FADE'):
        L.append(f'| {side} | ' + ' | '.join(ci(at[5, side, 60, h]['net']) for h in (1, 3, 5, 10, None)) + ' |')
    best = sorted(sens, key=lambda s: -s['net'][0])[:5]
    L += ['', 'Best five of all combinations (picked after the fact, so biased upward): ' + '; '.join(
        f'{s["side"]} {s["run"]}+ run, {s["delay"]} s, {str(s["hold"]) + " min" if s["hold"] else "settlement"}: {ci(s["net"])}¢ (n={s["n"]})' for s in best) + '.', '']
    L += ['## Second test: is a new high a good moment to hedge?', '',
          'Teams priced 20-35% before tip-off, at 4th-quarter minutes when their price is 40%+. Edge = later win rate minus price, in points. '
          'Below zero means the price was too high, so selling (hedging) then was better than fair.', '',
          '| Games | Minutes | Count | Win rate minus price |', '|---|---|--:|--:|', *peak_rows('First 70%', dev['peak']), *peak_rows('Last 30%', held['peak']), '']
    for name, r in (('First 70%', dev), ('Last 30%', held)):
        p = r['peak']
        L.append(f'{name}: {p["underdogs"]} such underdogs, {p["won"]} won; at the first new high the average price was {p["first"]["price"]:.1f}% and {p["first"]["win"]:.1f}% won.')
        L.append('')
    L += ['## Data', '', f'{dev["games"] + held["games"]} games used ({counts(dev["seasons"])}). Dropped Kalshi events: {counts(dev["dropped"])}. Every one is listed in `dev.json`.', '',
          '### Are the ESPN timestamps real?', '', 'Correlation of each scoring play with Kalshi trade-price moves, shifting the stamps in time. A positive shift means the price moved after the stamp.', '', '```', load('clockcheck.txt'), '```', '',
          'Every game was then checked the same way against minute candles (`align.json`). ESPN was 24 hours late on Oct 28-30, 2025 (three more games, on Nov 15 and Jan 14, also had stamps over five hours past the start) and an hour off in some games on clock-change days (Mar 8 and Nov 1, 2026). Those games are dropped.', '',
          '### What changed after the first look', '',
          'After a first run on the first 70%, and before the last 30% was scored, I fixed four data problems. None changed the signal, entry or exit rules. '
          'Exits now sell to any bid (a 99¢ bid with nothing offered had been counted as settled). Frozen quotes in decided games are carried forward, which stopped 51 mostly lopsided games being dropped. '
          'Games with wrong ESPN clocks are dropped. The split was pinned to a date so none of this could move a game across it. FOLLOW with the 5-minute exit went from -3.1¢ to -3.2¢.', '',
          '### Five sample trades (FOLLOW, 5-minute exit; US Eastern)', '']
    hm = lambda t: dt.datetime.fromtimestamp(t, ZoneInfo('America/New_York')).strftime('%H:%M:%S')
    L += ['| Game | Triggering play | Clock | Margin (home) | Play and signal | Entry | Gap | Bid/ask in | Exit | Bid out | Net ¢ |', '|---|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|']
    for s in dev['samples']:
        assert s['entry'] >= s['wall'] + 60
        L.append(f'| {s["event"][10:]}, buy {s["bought"]} | {s["text"]} | {int(s["clock"] // 60)}:{int(s["clock"] % 60):02d} | {s["before"]:+d} to {s["after"]:+d} | {hm(s["wall"])} | {hm(s["entry"])} | {s["entry"] - s["wall"]:.0f} s | {s["bid"]:.0f}/{s["ask"]:.0f} | {hm(s["exit_at"])} | {s["exit_bid"]:.0f} | {s["net"]:+.2f} |')
    L.append('')
    with open(os.path.join(ROOT, 'RESULTS.md'), 'w') as f:
        f.write('\n'.join(L))


if __name__ == '__main__':
    main()
