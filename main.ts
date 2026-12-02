// SlowTide: a patient regime rider for the 24-hour cbBTC bars race
// (agent-fun/bars-replay/v1, one 1-minute bar per batch, $1,000 paper USDC).
//
// Why this shape: on this pool a one-minute close moves about 4.6 bps on
// average while a round trip costs the 4 bps fill fee and 2 bps of slippage
// on each side plus price impact against the bar's pool depth — roughly
// 30-40 bps all-in at full size. Any signal that flips the book every few
// minutes donates that spread to the pool (the kit's own fast baselines
// finish the dev window deep underwater). The moves that actually pay are
// the slow ones: multi-hour drifts. So SlowTide holds exactly one idea:
//
//   Regime core. A trailing mean of the closes (expanding until it holds
//   MEAN_CAP closes, then sliding) divides the day into "drift up" and
//   "everything else". While the close sits above the mean by ENTER_BPS the
//   bot is long with almost all of its cash; when the close sinks below
//   the mean by EXIT_BPS it steps aside into cash and waits. The exit band
//   is wider than the entry band on purpose: the mean is a noisy line, and
//   the asymmetry keeps the bot from sawing itself on it. Over 1,440 bars
//   the core expects to enter once or twice and otherwise leave the book
//   alone — on the dev window that is the difference between keeping the
//   +2.9% drift and paying it away in fees. And once the core has stepped
//   aside it is in no hurry to return: a re-entry waits out a cooldown and
//   needs a stronger push above the mean than the first entry did,
//   because the bounces after a regime break impersonate fresh uptrends
//   and full-size re-entries into them are pure cost.
//
//   Scout probes. A race entry must trade at least once and keep its
//   drawdown under 25% on a window nobody has seen. If that window falls
//   all day, the regime core never enters and the book would sit at zero
//   trades. So while flat, SlowTide runs a slow rhythm of small probes:
//   buy a PROBE_USD slice, hold it PROBE_HOLD bars, sell it back. Each
//   probe risks about a dollar of drift plus its round-trip cost, and a
//   full day of them costs a few dollars — cheap insurance that the entry
//   always trades, and a standing sample of the market if the regime
//   turns. Probes never overlap the core and never run while an order is
//   still in flight.
//
// Discipline: at most one order per batch, decided only from the bars and
// fills the harness sent (no clock, no environment, no randomness), money
// in bigint, indicators in float64 accumulated in arrival order so the two
// graded executions agree byte for byte.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Trailing-mean length once mature (it expands from the first close until then). */
const MEAN_CAP = 420;
/** No core entry before this many batches: the mean must be worth trusting. */
const ENTRY_FROM = 150;
/** Enter when the close is at least this far above the trailing mean. */
const ENTER_BPS = 8;
/** Leave when the close is at least this far below it (wider: hysteresis). */
const EXIT_BPS = 30;
/** Share of the cash balance the core commits, in percent. */
const CORE_PERCENT = 98n;
/**
 * After a core exit the core stays out for at least this many batches, and
 * re-enters only on the stronger REENTER_BPS signal: a regime break is
 * followed by bounces that look exactly like a fresh uptrend to a slow
 * mean, and re-committing full size into the first bounce is how a good
 * day gets handed back. Probes keep running through the cooldown.
 */
const REENTRY_COOLDOWN = 240;
/** Re-entry needs the close this far above the trailing mean (first entry: ENTER_BPS). */
const REENTER_BPS = 35;
/** Probe size in whole USDC: big enough to matter, small enough to be insurance. */
const PROBE_USD = 101n;
/** Bars a filled probe is held before its exit is decided. */
const PROBE_HOLD = 10;
/** Minimum batches between two probe entries while flat. */
const PROBE_EVERY = 90;
/** No probes before this batch: let the first minutes settle. */
const PROBE_FROM = 45;
/** Every order refuses a fill further than this from the close it was decided on. */
const MAX_SLIPPAGE_BPS = 300;

// ---------------------------------------------------------------- indicators

/** Mean of the closes, over the last MEAN_CAP of them (all of them before that). */
class SlidingMean {
  #ring: number[] = [];
  #sum = 0;
  push(close: number): number {
    this.#ring.push(close);
    this.#sum += close;
    if (this.#ring.length > MEAN_CAP) this.#sum -= this.#ring.shift()!;
    return this.#sum / this.#ring.length;
  }
}

// ---------------------------------------------------------------- state

type Book = 'flat' | 'long' | 'probe';
type PendingKind = 'core-in' | 'core-out' | 'probe-in' | 'probe-out' | 'cleanup';

const mean = new SlidingMean();
let book: Book = 'flat';
/** The single order in flight, by the client id we gave it, or null. */
let pending: { id: string; kind: PendingKind } | null = null;
/** Batch seq at which an open probe's exit gets decided. */
let probeExitSeq = -1;
/** Batch seq of the last probe entry decision (the probe rhythm runs off it). */
let lastProbeSeq = -1_000_000_000;
/** Batch seq on which the last core exit fill was reported, or null before any. */
let lastCoreExitSeq: number | null = null;
let orderCount = 0;

await runBars({
  onBatch(state: BarsState, batch) {
    // Settle the order we sent on an earlier batch, if this batch reports it.
    for (const fill of batch.fills) {
      if (pending === null || fill.client_id !== pending.id) continue;
      const kind = pending.kind;
      pending = null;
      if (fill.status !== 'filled') {
        // A refused order changes nothing: the book-keeping below re-derives
        // the stance from the actual position on the next batch.
        if (kind === 'probe-in') lastProbeSeq = batch.seq;
        continue;
      }
      if (kind === 'core-in') book = 'long';
      else if (kind === 'core-out') { book = 'flat'; lastCoreExitSeq = batch.seq; }
      else if (kind === 'cleanup') book = 'flat';
      else if (kind === 'probe-in') { book = 'probe'; probeExitSeq = batch.seq + PROBE_HOLD; }
      else if (kind === 'probe-out') book = 'flat';
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    const meanNow = mean.push(close);
    if (state.warmingUp || pending !== null) return [];

    const seq = batch.seq;
    const held = state.positions.get(SYMBOL);
    const quoteScale = 10n ** BigInt(state.hello.capital.quote_scale);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    const send = (kind: PendingKind, order: BuyInput | SellInput) => {
      orderCount += 1;
      const id = `s${orderCount}`;
      pending = { id, kind };
      return [{ ...order, client_id: id }];
    };
    const sellAll = (kind: PendingKind) =>
      send(kind, { side: 'sell', symbol: SYMBOL, qty: held!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });

    // A position the state machine does not expect (a fill landed while a
    // transition was misread): sell it back and start clean.
    if (held !== undefined && book === 'flat') return sellAll('cleanup');

    // An open probe leaves on its schedule, whatever the regime says.
    if (book === 'probe') {
      if (held === undefined) { book = 'flat'; return []; }
      if (seq >= probeExitSeq) return sellAll('probe-out');
      return [];
    }

    // The core steps aside when the drift turns down.
    if (book === 'long') {
      if (held === undefined) { book = 'flat'; return []; }
      if (close < meanNow * (1 - EXIT_BPS / 10_000)) return sellAll('core-out');
      return [];
    }

    // Flat with empty hands. First choice: the regime core. The first entry
    // of the run takes the plain ENTER_BPS signal; a re-entry after a core
    // exit must wait out the cooldown and clear the higher REENTER_BPS bar.
    const reentry = lastCoreExitSeq !== null;
    const enterBps = reentry ? REENTER_BPS : ENTER_BPS;
    const cooledDown = !reentry || seq - lastCoreExitSeq >= REENTRY_COOLDOWN;
    if (seq >= ENTRY_FROM && cooledDown && close > meanNow * (1 + enterBps / 10_000)) {
      const notional = (state.cash * CORE_PERCENT) / 100n;
      if (notional >= minNotional) {
        return send('core-in', { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      return [];
    }

    // Second choice: a scout probe, on its slow rhythm.
    if (seq >= PROBE_FROM && seq - lastProbeSeq >= PROBE_EVERY) {
      const notional = PROBE_USD * quoteScale < state.cash ? PROBE_USD * quoteScale : state.cash;
      if (notional >= minNotional) {
        lastProbeSeq = seq;
        return send('probe-in', { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return [];
  },
});
