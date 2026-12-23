// The hedge screen's odds input: answers at once, in the browser, from the
// numbers the server rendered into #hedge. The same arithmetic as
// src/hedge/math.ts (test/hedge.test.ts compares them). Without a reliable
// price there is no p, and a price that passes 20 s old here (a dropped
// connection, a phone waking up) stops counting.
(() => {
  const MAX_AGE = 20;

  const toDecimal = (a) => (a > 0 ? 1 + a / 100 : 1 + 100 / -a);

  const compute = (i, american) => {
    const { payout, p, bankroll, fee, parlayCost } = i;
    const worth = (payout ** 2 * p * (1 - p)) / (2 * bankroll);
    const denominator = payout * p + worth - fee;
    let worst = 'no price works';
    if (denominator > 0) {
      const d = payout / denominator;
      if (d <= 1) worst = 'any price works';
      else {
        const exact = d >= 2 ? (d - 1) * 100 : -100 / (d - 1);
        const a = Math.floor(exact + 1e-9) + 1;
        worst = a > 0 ? `+${a}` : `${a}`;
      }
    }
    if (american == null) return { worth, worst };
    const d = toDecimal(american);
    const cost = payout / d - payout * p + fee;
    const stake = Math.round((payout / d) * 100) / 100;
    const out = parlayCost + stake + fee;
    return {
      worth,
      worst,
      stake,
      cost,
      verdict: cost < worth ? 'HEDGE' : 'LET IT RIDE',
      ifParlayWins: payout - out,
      ifHedgeWins: stake * d - out,
    };
  };
  globalThis.hedgeCompute = compute;
  if (typeof document === 'undefined') return;

  const $ = (id) => document.getElementById(id);
  const usd = (n) =>
    `${n < 0 ? '−' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  /** "+298", "298", "-150"; null while it isn't valid odds. */
  const odds = (s) => {
    const t = s.trim().replace(/[−–]/g, '-');
    if (!/^[+-]?\d{3,6}$/.test(t)) return null;
    const n = Number(t);
    return Math.abs(n) >= 100 ? n : null;
  };

  let received = Date.now();
  const row = (k, v) => {
    const div = document.createElement('div');
    const label = document.createElement('span');
    label.textContent = k;
    const value = document.createElement('strong');
    value.textContent = v;
    div.append(label, value);
    return div;
  };

  const update = () => {
    const root = $('hedge');
    if (!root) return;
    const calc = JSON.parse(root.dataset.calc);
    const age =
      calc.ageSeconds == null
        ? null
        : calc.ageSeconds + (Date.now() - received) / 1000;
    if (age != null && $('hedge-age'))
      $('hedge-age').textContent = `${Math.round(age)}s old`;

    const option = $('hedge-book').selectedOptions[0];
    const american = odds($('hedge-odds').value);
    const query = new URLSearchParams();
    if (option && option.value) query.set('book', option.value);
    if (american != null) query.set('price', String(american));
    $('hedge-log').href = `${calc.logUrl}${query.size ? `?${query}` : ''}`;

    const result = $('hedge-result');
    if (calc.p != null && age > MAX_AGE) {
      $('hedge-worst').textContent = 'No reliable price';
      $('hedge-reason').textContent = `the price is ${Math.round(age)}s old`;
      for (const el of document.querySelectorAll('[data-price-only]'))
        el.textContent = '–';
      result.replaceChildren();
      return;
    }
    // The server already said why there is no price or bankroll.
    if (calc.p == null || calc.bankroll == null)
      return result.replaceChildren();

    const r = compute({ ...calc, fee: Number(option.dataset.fee) }, american);
    $('hedge-worst').textContent = /^[+-]/.test(r.worst)
      ? `Hedge only at ${r.worst} or better`
      : r.worst[0].toUpperCase() + r.worst.slice(1);
    if (american == null) return result.replaceChildren();
    const verdict = document.createElement('div');
    verdict.className = `verdict ${r.verdict === 'HEDGE' ? 'yes' : 'no'}`;
    verdict.textContent = r.verdict;
    const rows = document.createElement('div');
    rows.className = 'hedge-rows';
    rows.append(
      row('Stake', usd(r.stake)),
      row('Cost', usd(r.cost)),
      row('Worth', usd(r.worth)),
      row('Profit if the parlay wins', usd(r.ifParlayWins)),
      row('Profit if the hedge wins', usd(r.ifHedgeWins))
    );
    result.replaceChildren(verdict, rows);
  };

  document.addEventListener('input', update);
  document.addEventListener('click', (e) => {
    if (!e.target.closest || !e.target.closest('#hedge-sign')) return;
    // Phone number pads have no minus key.
    const input = $('hedge-odds');
    const digits = input.value.replace(/[^\d]/g, '');
    input.value = /^\s*[-−–]/.test(input.value) ? `+${digits}` : `-${digits}`;
    input.focus();
    update();
  });
  // app.js fires this after each server update.
  document.addEventListener('bets:update', () => {
    received = Date.now();
    update();
  });
  setInterval(update, 1000);
  update();
})();
