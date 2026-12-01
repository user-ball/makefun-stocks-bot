// Stock race bot for make.fun "Race a tokenized stock trading bot live for 24 hours"
// (stocks-race-24h-20261201-0400). Long only, no leverage, $1,000 paper capital.
//
// Two decoupled modules:
//   1. Main mid-cycle momentum engine on NVDAX / TSLAX / QQQX (SPYX is never traded by it).
//   2. SPYX-only micro backstop state machine (IDLE / PENDING_BUY / PENDING_SELL) that tops
//      filled trades up to 22 so the entry always meets the 20-trade guardrail.
// The backstop symbol is physically isolated from the main pool: the account merges qty/cost
// per symbol, so a full-clear sell on a main symbol would wipe the main position.
//
// Strategy spec: ../SPEC.md (Gemini Neon 6-step review + optimization).
// Determinism: BigInt arithmetic only; no clock, no Math.random, no environment, no network,
// no files outside /bot; symbols always iterated in hello.symbols order; BigInt cross
// multiplication for ranking (no floats anywhere in decisions).

import {
  BPS,
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type Fill,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants (SPEC.md)

const MAIN_SYMBOLS = new Set<string>(['NVDAX', 'TSLAX', 'QQQX']);
const PAD_SYMBOL = 'SPYX';
const PAD_FALLBACK = ['QQQX', 'TSLAX', 'NVDAX'];
const PAD_BUY_USDC = 1_010_000n; // 1.01 USDC per backstop buy
const PAD_TARGET_FILLS = 22; // guardrail is 20; +1 round of redundancy
const PAD_START_SEQ = 900; // ~14:15 EST, liquid regular-session hours
const PAD_LAST_BUY_SEQ = 1435;
const PAD_LAST_SELL_SEQ = 1438;
const MAIN_LAST_ENTRY_SEQ = 1437;
const MAIN_LAST_EXIT_SEQ = 1438;
const CASH_RESERVE = 15_000_000n; // 15 USDC kept for the backstop, never spent by main
const MIN_SLICE = 1_050_000n; // 1.05 USDC; min_notional is 1_000_000
const MAX_MAIN_POSITIONS = 2;
const MAIN_WEIGHT_BPS = 3_800n; // 38% of equity per symbol
const MOMENTUM_FLOOR_BPS = 40n; // R60 must clear at least this (bps)
const TRAIL_ARM_BPS = 10_130n; // trailing arms at +1.30% vs cost
const TRAIL_RET_BPS = 9_950n; // trailing exits at -0.50% from peak close
const HARD_STOP_BPS = 9_820n; // hard stop at -1.80% vs cost
const MAIN_WEIGHT_BPS_HALVED = 1_900n; // 19% after level-1 drawdown
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 250;
const HALT_SELL_SLIPPAGE_BPS = 500;
const PAD_SLIPPAGE_BPS = 400;
const COOLDOWN_BARS = 30;
const DD_LEVEL1_BPS = 1_000n; // 10%: halve main weights
const DD_LEVEL2_BPS = 1_600n; // 16%: halt main for good, keep 9% pad to the 25% red line
const MOMENTUM_BARS = 60; // momentum lookback, bars (SPEC v1: 45; iterated, see BUILD_LOG.md)
const ER15_MIN = 3_500n; // efficiency ratio >= 0.35
const R1_MAX_BPS = 110n; // single-bar move <= 1.10%

// ---------------------------------------------------------------- state (per run)

const closes = new Map<string, (bigint | null)[]>(); // closes[symbol][seq]
const cooldownUntil = new Map<string, number>();
const peakClose = new Map<string, bigint>();
const trailingActive = new Set<string>();
let filledCount = 0;
let peakEquity = 0n;
let mainHalted = false;
let padState: 'IDLE' | 'PENDING_BUY' | 'PENDING_SELL' = 'IDLE';
let padSymbol = PAD_SYMBOL;
let padLockedSymbol: string | null = null; // fallback symbol main must never open
let padBuySeq = -1;
let padSellSeq = -1;
let padNoBarStreak = 0;

// ---------------------------------------------------------------- indicators (BigInt, bps; null when not computable)

function closeAt(symbol: string, seq: number): bigint | null {
  const arr = closes.get(symbol);
  if (arr === undefined) return null;
  const v = arr[seq];
  return v === undefined ? null : v;
}

/** Return over `lookback` bars ending at seq, in bps; null without enough history. */
function retBps(symbol: string, seq: number, lookback: number): bigint | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - lookback);
  if (now === null || then === null || then === 0n) return null;
  return ((now - then) * 10_000n) / then;
}

/** 15-bar efficiency ratio |C_t - C_{t-15}| / sum |steps|, in bps; null when undefined. */
function er15(symbol: string, seq: number): bigint | null {
  const now = closeAt(symbol, seq);
  const then = closeAt(symbol, seq - 15);
  if (now === null || then === null) return null;
  let sum = 0n;
  for (let i = seq - 14; i <= seq; i++) {
    const a = closeAt(symbol, i);
    const b = closeAt(symbol, i - 1);
    if (a === null || b === null) return null;
    sum += a >= b ? a - b : b - a;
  }
  if (sum === 0n) return null;
  const net = now >= then ? now - then : then - now;
  return (net * 10_000n) / sum;
}

/** 60-bar simple moving average of closes, or null without 60 closes. */
function sma60(symbol: string, seq: number): bigint | null {
  let sum = 0n;
  for (let i = seq - 59; i <= seq; i++) {
    const c = closeAt(symbol, i);
    if (c === null) return null;
    sum += c;
  }
  return sum / 60n;
}

// ---------------------------------------------------------------- fills

function processFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && !fill.client_id.startsWith('_')) filledCount += 1;
    // A filled main sell starts the 30-bar cooldown for that symbol.
    if (fill.status === 'filled' && fill.side === 'sell' && MAIN_SYMBOLS.has(fill.symbol)) {
      cooldownUntil.set(fill.symbol, batch.seq + COOLDOWN_BARS);
    }
  }
}

// ---------------------------------------------------------------- exits (sells first in every reply)

function mainExitOrders(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp || batch.seq > MAIN_LAST_EXIT_SEQ) return orders;
  const sma = sma60(PAD_SYMBOL, batch.seq);
  const r15spyx = retBps(PAD_SYMBOL, batch.seq, 15);
  const spyxClose = closeAt(PAD_SYMBOL, batch.seq);
  const marketBreak =
    sma !== null &&
    spyxClose !== null &&
    r15spyx !== null &&
    spyxClose * 10_000n < sma * 9_970n && // SPYX > 0.30% below SMA60
    r15spyx <= -25n; // and down >= 0.25% over 15 bars
  for (const { symbol } of state.hello.symbols) {
    if (!MAIN_SYMBOLS.has(symbol)) continue;
    const held = state.positions.get(symbol);
    if (held === undefined) continue;
    const close = closeAt(symbol, batch.seq);
    if (close === null) continue;
    const value = state.value(symbol, held.qty, close);
    let sell = false;
    let bps = SELL_SLIPPAGE_BPS;
    if (mainHalted) {
      sell = true;
      bps = HALT_SELL_SLIPPAGE_BPS;
    } else if (value * 10_000n <= held.cost * HARD_STOP_BPS) {
      sell = true; // hard stop vs fee-inclusive cost
    } else if (trailingActive.has(symbol)) {
      const peak = peakClose.get(symbol);
      if (peak !== undefined && close * 10_000n <= peak * TRAIL_RET_BPS) sell = true; // retracement from peak
    }
    if (!sell && marketBreak) sell = true;
    if (sell) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: bps });
    }
  }
  return orders;
}

// ---------------------------------------------------------------- SPYX backstop state machine

function backstopOrders(state: BarsState, batch: Batch, hasBar: Map<string, boolean>): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp) return orders;
  const held = state.positions.get(padSymbol);

  if (padState === 'PENDING_BUY') {
    const fill: Fill | undefined = batch.fills.find(
      (f) => f.symbol === padSymbol && f.decided_bar === padBuySeq,
    );
    if (fill !== undefined) {
      if (fill.status === 'filled') {
        padState = 'PENDING_SELL';
        if (held !== undefined && batch.seq <= PAD_LAST_SELL_SEQ) {
          orders.push({ side: 'sell', symbol: padSymbol, qty: held.qty, max_slippage_bps: PAD_SLIPPAGE_BPS });
          padSellSeq = batch.seq;
        } else {
          padState = 'IDLE'; // filled but nothing held: should not happen; recover
        }
      } else {
        if (fill.reason === 'no_bar') padNoBarStreak += 1;
        padState = 'IDLE';
      }
    } else if (batch.seq > padBuySeq + 1) {
      padState = 'IDLE'; // fill never arrived; recover instead of stalling forever
    }
    return orders;
  }

  if (padState === 'PENDING_SELL') {
    const fill: Fill | undefined = batch.fills.find(
      (f) => f.symbol === padSymbol && f.decided_bar === padSellSeq,
    );
    if (fill !== undefined) {
      if (fill.status === 'filled') {
        padState = 'IDLE'; // fall through: a new round may start this same batch
      } else {
        if (held !== undefined && batch.seq <= PAD_LAST_SELL_SEQ) {
          orders.push({ side: 'sell', symbol: padSymbol, qty: held.qty, max_slippage_bps: PAD_SLIPPAGE_BPS });
          padSellSeq = batch.seq;
        }
        return orders;
      }
    } else if (batch.seq > padSellSeq + 1) {
      if (held !== undefined && batch.seq <= PAD_LAST_SELL_SEQ) {
        orders.push({ side: 'sell', symbol: padSymbol, qty: held.qty, max_slippage_bps: PAD_SLIPPAGE_BPS });
        padSellSeq = batch.seq;
      } else {
        padState = 'IDLE';
      }
      return orders;
    } else {
      return orders; // still waiting one more batch for the fill
    }
  }

  // IDLE (or just became IDLE after a filled sell)
  if (held !== undefined) {
    // Safety: holding the pad symbol with no pending state -> flatten it now.
    if (batch.seq <= PAD_LAST_SELL_SEQ) {
      orders.push({ side: 'sell', symbol: padSymbol, qty: held.qty, max_slippage_bps: PAD_SLIPPAGE_BPS });
      padState = 'PENDING_SELL';
      padSellSeq = batch.seq;
    }
    return orders;
  }

  // Extreme no_bar fallback: SPYX unusable late in the window -> hand the remaining
  // rounds to the first main-empty symbol with a bar, and lock main out of it.
  if (padSymbol === PAD_SYMBOL && batch.seq >= 1350 && filledCount < PAD_TARGET_FILLS && padNoBarStreak >= 3) {
    for (const s of PAD_FALLBACK) {
      if (!state.positions.has(s) && hasBar.get(s) === true) {
        padSymbol = s;
        padLockedSymbol = s;
        break;
      }
    }
  }

  const canStart =
    (batch.seq >= PAD_START_SEQ || mainHalted) &&
    filledCount < PAD_TARGET_FILLS &&
    batch.seq <= PAD_LAST_BUY_SEQ;
  if (canStart && hasBar.get(padSymbol) === true && state.cash >= PAD_BUY_USDC) {
    orders.push({ side: 'buy', symbol: padSymbol, notional_quote_units: PAD_BUY_USDC, max_slippage_bps: PAD_SLIPPAGE_BPS });
    padState = 'PENDING_BUY';
    padBuySeq = batch.seq;
  }
  return orders;
}

// ---------------------------------------------------------------- main entries

interface Candidate {
  symbol: string;
  now: bigint;
  then: bigint;
  slice: bigint;
}

function mainEntryOrders(
  state: BarsState,
  batch: Batch,
  hasBar: Map<string, boolean>,
  level1: boolean,
  soldThisBatch: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  if (state.warmingUp || mainHalted || batch.seq > MAIN_LAST_ENTRY_SEQ) return orders;
  // Time gate on the bar's close time, half-open: 14:31-20:54 UTC == 09:31-15:54 EST.
  const utcMin = Math.floor((batch.t % 86_400_000) / 60_000);
  if (utcMin < 871 || utcMin >= 1255) return orders;
  const sma = sma60(PAD_SYMBOL, batch.seq);
  if (sma === null) return orders;
  const spyxClose = closeAt(PAD_SYMBOL, batch.seq);
  if (spyxClose === null || spyxClose * 10_000n < sma * 9_975n) return orders; // SPYX not >0.25% below SMA60
  const weightBps = level1 ? MAIN_WEIGHT_BPS_HALVED : MAIN_WEIGHT_BPS;

  const cands: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (!MAIN_SYMBOLS.has(symbol)) continue;
    if (symbol === padLockedSymbol) continue;
    if (soldThisBatch.has(symbol)) continue; // never buy a symbol we are selling this batch
    if (hasBar.get(symbol) !== true) continue;
    if (batch.seq < (cooldownUntil.get(symbol) ?? -1)) continue;
    const r45 = retBps(symbol, batch.seq, MOMENTUM_BARS);
    const r10 = retBps(symbol, batch.seq, 10);
    const r1 = retBps(symbol, batch.seq, 1);
    if (r45 === null || r10 === null || r1 === null) continue;
    const er = er15(symbol, batch.seq);
    if (er === null || er < ER15_MIN) continue;
    if (r10 <= 0n) continue; // short-term direction: above the 10-bar-ago close
    const absR1 = r1 < 0n ? -r1 : r1;
    if (absR1 > R1_MAX_BPS) continue; // extreme one-bar pin / spike filter
    const held = state.positions.get(symbol);
    const heldVal = held === undefined ? 0n : state.value(symbol, held.qty);
    const targetVal = (weightBps * state.equity) / BPS;
    if (heldVal >= targetVal) continue;
    let avail = state.cash - CASH_RESERVE;
    if (avail < 0n) avail = 0n;
    let estBuy = targetVal - heldVal;
    const room = (state.weightRoom(symbol) * 95n) / 100n;
    if (estBuy > room) estBuy = room;
    if (estBuy > avail) estBuy = avail;
    if (estBuy < MIN_SLICE) continue;
    // Cost-adaptive momentum bar: round-trip friction is 29.97bps + 2x impact.
    const imp = state.impactBps(symbol, (estBuy * 9_990n) / 10_000n) ?? 0n;
    const need = 38n + 2n * imp;
    const threshold = need > MOMENTUM_FLOOR_BPS ? need : MOMENTUM_FLOOR_BPS;
    if (r45 < threshold) continue;
    const depth = state.depthAt(symbol);
    if (depth === null || depth.length === 0) continue;
    const depthCap = (depth[0] * 8n) / 10_000n; // single buy's net impact <= 8bps
    const slice = estBuy < depthCap ? estBuy : depthCap;
    if (slice < MIN_SLICE) continue;
    const now = closeAt(symbol, batch.seq);
    const then = closeAt(symbol, batch.seq - MOMENTUM_BARS);
    if (now === null || then === null) continue;
    cands.push({ symbol, now, then, slice });
  }

  // Rank by R45 (now/then) descending with exact BigInt cross-multiplication;
  // Array.sort is stable, so ties keep hello.symbols order.
  cands.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });

  let mainHeld = 0;
  for (const s of MAIN_SYMBOLS) if (state.positions.has(s)) mainHeld += 1;
  let newSlots = MAX_MAIN_POSITIONS - mainHeld;
  if (newSlots < 0) newSlots = 0;
  let avail = state.cash - CASH_RESERVE;
  if (avail < 0n) avail = 0n;
  for (const c of cands) {
    if (!state.positions.has(c.symbol)) {
      if (newSlots <= 0) continue;
      newSlots -= 1;
    }
    let slice = c.slice;
    if (slice > avail) slice = avail;
    if (slice < MIN_SLICE) continue;
    avail -= slice;
    orders.push({ side: 'buy', symbol: c.symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS });
  }
  return orders;
}

// ---------------------------------------------------------------- run loop

await runBars({
  onHello(state) {
    peakEquity = BigInt(state.hello.capital.quote_units);
    for (const { symbol } of state.hello.symbols) closes.set(symbol, []);
  },
  onBatch(state, batch) {
    // 1. History always advances, warm-up included.
    const hasBar = new Map<string, boolean>();
    for (const b of batch.bars) hasBar.set(b.symbol, true);
    for (const { symbol } of state.hello.symbols) {
      closes.get(symbol)?.push(state.close(symbol));
    }
    if (padSymbol === PAD_SYMBOL && batch.seq >= 1350) {
      if (hasBar.get(PAD_SYMBOL) === true) padNoBarStreak = 0;
      else padNoBarStreak += 1;
    }
    if (state.warmingUp) return [];

    // 2. Fills: count real fills, start cooldowns on filled main sells.
    processFills(state, batch);

    // 3. Trailing-stop bookkeeping on held main positions.
    for (const [symbol, held] of state.positions) {
      if (!MAIN_SYMBOLS.has(symbol)) continue;
      const close = closeAt(symbol, batch.seq);
      if (close === null) continue;
      const prev = peakClose.get(symbol);
      peakClose.set(symbol, prev === undefined || close > prev ? close : prev);
      const value = state.value(symbol, held.qty, close);
      if (value * 10_000n >= held.cost * TRAIL_ARM_BPS) trailingActive.add(symbol); // arms the trailing stop
    }
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) {
        peakClose.delete(symbol);
        trailingActive.delete(symbol);
      }
    }

    // 4. Drawdown circuit breaker (decoupled from the backstop: it never blocks it).
    if (state.equity > peakEquity) peakEquity = state.equity;
    const ddBps = peakEquity > 0n ? ((peakEquity - state.equity) * 10_000n) / peakEquity : 0n;
    if (!mainHalted && ddBps >= DD_LEVEL2_BPS) mainHalted = true;
    const level1 = ddBps >= DD_LEVEL1_BPS;

    // 5. Orders: sells first, then buys; never over the per-bar cap.
    const exitOrders = mainExitOrders(state, batch);
    const soldThisBatch = new Set(exitOrders.map((o) => o.symbol));
    const padOrders = backstopOrders(state, batch, hasBar);
    const entryOrders = mainEntryOrders(state, batch, hasBar, level1, soldThisBatch);
    const orders: OrderInput[] = [...exitOrders, ...padOrders, ...entryOrders];
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
