// Dip Hunter: a patient dip-buying bot for four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// The idea, in one paragraph: these names drift sideways most of the day with sharp
// intraday air pockets, and a round trip costs roughly 40 bps in fees, slippage and
// price impact, so frequent scalping cannot pay. The bot therefore waits for a real
// dip -- the close at least 70 bps below the highest close of the last 60 bars --
// buys a quarter of equity, and, if the dip deepens to 150 bps, averages down with
// a second quarter (never more than half the equity in one name). It then waits for
// the bounce and scales out in thirds: a third of the position goes at +90 bps over
// its fee-inclusive cost, a third at +140 bps, the rest at +200 bps, with a -200 bps
// stop and a 360-bar (six-hour) time stop so no position can bleed through the whole
// window. Every rule is the same on all four
// symbols; in practice the quiet index names (QQQX, SPYX) almost never dip far
// enough to trigger, so the action concentrates where the volatility is.
//
// All decisions use integer (bigint) arithmetic on the closes the harness sent, so
// two runs on the same bars produce the same orders. No clock, no network, no
// environment, no files: the only state is the close history and the position
// bookkeeping below.

import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** How far back the rolling high is measured, in bars (closes). */
const LOOKBACK_BARS = 60;
/** First entry: the close this many bps below the rolling high. */
const DIP_ENTRY_BPS = 70;
/** Scale-in: the close this many bps below the rolling high while holding tier 1. */
const DIP_ADD_BPS = 150;
/** First exit: sell a third of the position at this gain over its cost, in bps. */
const TAKE_FIRST_BPS = 90;
/** Second exit: sell half of what is left at this gain over its cost, in bps. */
const TAKE_SECOND_BPS = 140;
/** Third exit: sell the rest at this gain over its cost, in bps. */
const TAKE_REST_BPS = 200;
/** Stop: sell everything at this loss against its cost, in bps. */
const STOP_BPS = 200;
/** Time stop: sell everything this many bars after the position opened. */
const MAX_HOLD_BARS = 360;
/** One tranche is this share of equity, in bps (25%). */
const TIER_BPS = 2500;
/** How far past the latest close a fill may print before the order is refused. */
const MAX_SLIPPAGE_BPS = 100;

/** Everything the bot remembers about one symbol. */
interface Track {
  /** Closes as received, latest last (trimmed to a few hundred). */
  closes: bigint[];
  /** Batch seq at which the current position's first buy filled (-1 when flat). */
  entryBar: number;
  /** How many buy fills built the current position (0 when flat). */
  buys: number;
  /** Which scale-out stage the position has reached: 0, 1 or 2 thirds sold. */
  stage: number;
}

function newTrack(): Track {
  return { closes: [], entryBar: -1, buys: 0, stage: 0 };
}

const tracks = new Map<string, Track>();

function trackOf(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) tracks.set(symbol, (t = newTrack()));
  return t;
}

/** The highest close of the last LOOKBACK_BARS closes, or null before enough bars. */
function rollingHigh(t: Track): bigint | null {
  if (t.closes.length < LOOKBACK_BARS) return null;
  let hi = t.closes[t.closes.length - LOOKBACK_BARS];
  for (let i = t.closes.length - LOOKBACK_BARS + 1; i < t.closes.length; i++) {
    const c = t.closes[i]!;
    if (c > hi) hi = c;
  }
  return hi;
}

/** How far the latest close sits below the rolling high, in bps, or null. */
function dipBps(t: Track): bigint | null {
  const hi = rollingHigh(t);
  const last = t.closes[t.closes.length - 1];
  if (hi === null || last === undefined || hi === 0n) return null;
  return ((hi - last) * 10_000n) / hi;
}

/** Fold the batch's fills into the per-symbol bookkeeping. */
function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const t = trackOf(fill.symbol);
    if (fill.side === 'buy') {
      if (t.buys === 0) {
        t.entryBar = batch.seq;
        t.stage = 0;
      }
      t.buys += 1;
    } else if (t.buys > 0 && state.positions.get(fill.symbol) === undefined) {
      // The whole position is gone: forget the trade.
      t.entryBar = -1;
      t.buys = 0;
      t.stage = 0;
    }
  }
}

await runBars({
  onBatch(state, batch) {
    // Record every fresh close first, so this bar's dip is measured on it.
    for (const bar of batch.bars) {
      const t = trackOf(bar.symbol);
      t.closes.push(BigInt(bar.c));
      if (t.closes.length > 256) t.closes.splice(0, t.closes.length - 256);
    }
    applyFills(state, batch);
    if (state.warmingUp) return [];

    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const t = trackOf(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const dip = dipBps(t);
      const held = state.positions.get(symbol);

      if (held !== undefined) {
        // Gain or loss against the fee-inclusive cost of what is still held.
        const value = state.value(symbol, held.qty);
        const gainBps = ((value - held.cost) * 10_000n) / held.cost;
        if (gainBps <= BigInt(-STOP_BPS) || state.seq - t.entryBar >= MAX_HOLD_BARS) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        if (!t.stage && gainBps >= BigInt(TAKE_FIRST_BPS)) {
          sells.push({ side: 'sell', symbol, qty: held.qty / 3n, max_slippage_bps: MAX_SLIPPAGE_BPS });
          t.stage = 1;
          continue;
        }
        if (t.stage === 1 && gainBps >= BigInt(TAKE_SECOND_BPS)) {
          sells.push({ side: 'sell', symbol, qty: held.qty / 2n, max_slippage_bps: MAX_SLIPPAGE_BPS });
          t.stage = 2;
          continue;
        }
        if (t.stage === 2 && gainBps >= BigInt(TAKE_REST_BPS)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          continue;
        }
        // Still holding tier 1 and the dip deepened: average down once.
        if (t.buys === 1 && dip !== null && dip >= BigInt(DIP_ADD_BPS)) {
          let slice = (state.equity * BigInt(TIER_BPS)) / BPS;
          const room = state.weightRoom(symbol);
          if (slice > room) slice = room;
          if (slice > cashLeft) slice = cashLeft;
          if (slice >= minNotional) {
            buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= slice;
          }
        }
        continue;
      }

      // Flat: enter on a real dip.
      if (dip === null || dip < BigInt(DIP_ENTRY_BPS)) continue;
      let slice = (state.equity * BigInt(TIER_BPS)) / BPS;
      const room = state.weightRoom(symbol);
      if (slice > room) slice = room;
      if (slice > cashLeft) slice = cashLeft;
      if (slice < minNotional) continue;
      buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= slice;
    }

    const orders = [...sells, ...buys];
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
