// Hourly Solana trading bot (paper trading only, bars-replay/v1).
//
// Strategy note: a long-only momentum follower for the 72-hour scored
// window. For each symbol it keeps the hourly closes it has seen
// (warm-up bars included, so indicators are seeded before trading
// opens) and computes two things: the 24-bar return and a fast/slow
// EMA pair (6 / 18). It buys only when both agree the trend is up --
// 24-bar return above +2% and fast EMA above slow EMA -- and ranks
// candidates by that return, holding at most three positions sized at
// a third of equity each (never above the harness weight cap).
// Exits are a trailing stop 8% below the highest close since entry, a
// hard stop 12% below entry cost, or the trend flipping (fast EMA at
// or below slow EMA while the 24-bar return is negative). Anything
// still open at the end is flattened by the harness.
//
// Everything is a pure function of the bars received: no clock, no
// environment, no Math.random, so two runs produce identical logs.
// Orders cap slippage at 150 bps so a fill into a liquidity gap is
// refused (and, for exits, retried on the next bar while the reason
// still holds) instead of filled at a ruinous price.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 6;
const SLOW = 18;
const MOMENTUM_BARS = 24;
const ENTRY_RETURN = 0.015; // +1.5% over 24 bars: selective, but trades in a 72h window
const TRAIL = 0.92; // exit 8% below the peak close since entry
const HARD_STOP_NUM = 22n; // exit at 22/25 of cost (-12%)
const HARD_STOP_DEN = 25n;
const MAX_POSITIONS = 3;
const MAX_SLIPPAGE_BPS = 150;

interface Series {
  closes: number[];
  fast: number | null;
  slow: number | null;
  peak: number; // highest close since entry, 0 when flat
}

const series = new Map<string, Series>();

function emaStep(prev: number | null, span: number, close: number, seen: number): number | null {
  if (prev !== null) return prev + (2 / (span + 1)) * (close - prev);
  return seen >= span ? close : null;
}

function push(symbol: string, close: number): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], fast: null, slow: null, peak: 0 };
    series.set(symbol, s);
  }
  s.closes.push(close);
  if (s.closes.length > MOMENTUM_BARS + 1) s.closes.shift();
  // Seed each EMA with the close that completes its span, then smooth.
  const seen = s.closes.length;
  if (s.fast === null && seen >= FAST) {
    s.fast = s.closes.slice(-FAST).reduce((a, x) => a + x, 0) / FAST;
  } else {
    s.fast = emaStep(s.fast, FAST, close, seen);
  }
  if (s.slow === null && seen >= SLOW) {
    s.slow = s.closes.slice(-SLOW).reduce((a, x) => a + x, 0) / SLOW;
  } else {
    s.slow = emaStep(s.slow, SLOW, close, seen);
  }
  if (s.peak > 0 && close > s.peak) s.peak = close;
  return s;
}

function momentum(s: Series): number | null {
  if (s.closes.length <= MOMENTUM_BARS) return null;
  const past = s.closes[s.closes.length - 1 - MOMENTUM_BARS];
  const now = s.closes[s.closes.length - 1];
  return past > 0 ? now / past - 1 : null;
}

function shouldExit(state: BarsState, symbol: string, s: Series): boolean {
  const held = state.positions.get(symbol);
  if (held === undefined) return false;
  const close = s.closes[s.closes.length - 1];
  if (s.peak > 0 && close <= s.peak * TRAIL) return true;
  const value = state.value(symbol, held.qty);
  if (value * HARD_STOP_DEN <= held.cost * HARD_STOP_NUM) return true;
  const m = momentum(s);
  return s.fast !== null && s.slow !== null && s.fast <= s.slow && m !== null && m < 0;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar.symbol, Number(bar.c));
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const candidates: { symbol: string; score: number }[] = [];

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (s.peak === 0) s.peak = s.closes[s.closes.length - 1];
        if (shouldExit(state, symbol, s)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          s.peak = 0;
        }
      } else {
        const m = momentum(s);
        if (m !== null && m > ENTRY_RETURN && s.fast !== null && s.slow !== null && s.fast > s.slow) {
          candidates.push({ symbol, score: m });
        }
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const slots = Math.min(MAX_POSITIONS, caps.max_open_positions);
    let room = slots - (state.positions.size - sells.length);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let cash = state.cash;
    for (const { symbol } of candidates) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      const s = series.get(symbol)!;
      s.peak = s.closes[s.closes.length - 1];
      cash -= slice;
      room--;
    }
    return orders;
  },
});
