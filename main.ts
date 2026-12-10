// Paper-trading bot for the pumpfun-replay/v2 harness (hello / batch / orders / slot).
//
// Two sleeves, both long-only, sized against the per-reply cap (1% of real reserve):
//
// 1. Launch probe (guardrail sleeve). In the first 3 slots after a coin's CreateEvent,
//    if the creator has bought at least 0.5 SOL, has not sold, and the curve already
//    holds at least 1 SOL of real reserve, buy a small probe (0.011-0.015 SOL, always
//    at least the 0.01 SOL round-trip minimum). Exit fast: +18% take-profit, -10%
//    stop, creator sells, or 12 slots held, whichever comes first. Probes stop after
//    40 filled buys so this sleeve's fee bleed stays bounded while still clearing
//    the 20-coin round-trip guardrail on its own.
//
// 2. Graduation momentum (PnL sleeve). The first time a curve's real reserve reaches
//    55 SOL (over halfway to the ~85 SOL completion), buy up to 0.35 SOL (still
//    capped by the 1%-of-reserve order cap). Coins that get this far are the ones
//    with real demand behind them; hold for +30%, stop at -13%, or 300 slots.
//
// Everything is deterministic: decisions use only hello/batch data and slot numbers,
// never the clock, the environment, or randomness. Orders carry a slippage bound so
// a fill that chased a pump during the 2-slot latency is refused instead of filled
// at the top. Positions are valued at what a sell would actually return after the
// 125 bps curve fee, compared with the lamports spent (cost basis from the account).

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

// Launch probe parameters.
const PROBE_MAX_AGE_SLOTS = 3;
const PROBE_MIN_DEV_BUY = SOL / 2n; // 0.5 SOL of creator buying
const PROBE_MIN_REAL = SOL; // 1 SOL real reserve, so the 1% cap allows >= 0.01 SOL
const PROBE_SIZE = 15_000_000n; // 0.015 SOL target, trimmed to the order cap
const PROBE_MIN_SIZE = 11_000_000n; // 0.011 SOL, above the round-trip minimum
const PROBE_MAX_FILLS = 40;
const PROBE_TP_BPS = 1_800n; // +18%
const PROBE_SL_BPS = -1_000n; // -10%
const PROBE_MAX_HOLD_SLOTS = 12;
const PROBE_SLIPPAGE_BPS = 800;

// Graduation momentum parameters.
const GRAD_MIN_REAL = 55n * SOL;
const GRAD_SIZE = 350_000_000n; // 0.35 SOL target, trimmed to the order cap
const GRAD_TP_BPS = 3_000n; // +30%
const GRAD_SL_BPS = -1_300n; // -13%
const GRAD_MAX_HOLD_SLOTS = 300;
const GRAD_SLIPPAGE_BPS = 500;

const SELL_SLIPPAGE_BPS = 2_000;

interface Coin {
  createSlot: number | null;
  creator: string | null;
  devBuy: bigint;
  devSold: boolean;
  probed: boolean;
  gradBought: boolean;
  complete: boolean;
}

interface Held {
  sleeve: 'probe' | 'grad';
  decidedSlot: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let probeFills = 0;
let probePending = 0;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      createSlot: null,
      creator: null,
      devBuy: 0n,
      devSold: false,
      probed: false,
      gradBought: false,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Lamports a sell of `tokens` would return against these reserves, after curve fees. */
function sellValue(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): bigint {
  if (tokens <= 0n || virtualToken <= 0n) return 0n;
  const gross = (tokens * virtualQuote) / (virtualToken + tokens);
  return gross - (gross * CURVE_FEE_BPS) / BPS;
}

function trackEvents(batch: Batch): void {
  for (const e of batch.events) {
    const c = coinOf(e.mint);
    if (e.event === 'CreateEvent') {
      c.createSlot = e.slot;
      c.creator = e.creator;
    } else if (e.event === 'TradeEvent') {
      if (c.creator !== null && e.user === c.creator) {
        if (e.is_buy) c.devBuy += BigInt(e.quote_amount);
        else c.devSold = true;
      }
    } else {
      c.complete = true;
    }
  }
}

function trackFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      const h = held.get(f.mint);
      if (h !== undefined && h.sleeve === 'probe') probeFills += 1;
    }
    if (f.side === 'buy' && f.status !== 'filled') {
      // A refused/failed buy frees the coin: a graduation buy may retry next batch
      // while the curve still qualifies, a probe only within its 3-slot window.
      const h = held.get(f.mint);
      if (h !== undefined) {
        held.delete(f.mint);
        const c = coins.get(f.mint);
        if (c !== undefined) {
          if (h.sleeve === 'grad') c.gradBought = false;
          else c.probed = false;
        }
      }
    }
    if (f.side === 'sell' && f.status === 'filled') held.delete(f.mint);
  }
}

function countPendingProbes(state: BotState): void {
  // Probes sent but not yet filled still spend the probe budget.
  probePending = 0;
  for (const p of state.pending.values()) {
    if (p.order.side !== 'buy') continue;
    const h = held.get(p.order.mint);
    if (h !== undefined && h.sleeve === 'probe') probePending += 1;
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    if (h === undefined || h.selling) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const cost = pos.cost_lamports;
    if (cost <= 0n) continue;
    // Signed return in bps, integer math only.
    const retBps = ((value - cost) * BPS) / cost;
    const age = batch.slot - h.decidedSlot;
    const c = coins.get(mint);
    let exit = false;
    if (h.sleeve === 'probe') {
      exit =
        retBps >= PROBE_TP_BPS ||
        retBps <= PROBE_SL_BPS ||
        age >= PROBE_MAX_HOLD_SLOTS ||
        (c !== undefined && c.devSold);
    } else {
      exit = retBps >= GRAD_TP_BPS || retBps <= GRAD_SL_BPS || age >= GRAD_MAX_HOLD_SLOTS;
    }
    if (exit) {
      h.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch, room: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
  const probeBudget = PROBE_MAX_FILLS - probeFills - probePending;
  let probesThisBatch = 0;

  for (const e of batch.events) {
    if (orders.length >= room || slots <= 0) break;
    if (e.event !== 'TradeEvent') continue;
    const c = coins.get(e.mint);
    if (c === undefined || c.complete || held.has(e.mint)) continue;
    const curve = state.curves.get(e.mint);
    if (curve === undefined || curve.complete) continue;
    const cap = state.maxBuyLamports(e.mint);
    if (cap < PROBE_MIN_SIZE) continue;

    const isGrad = !c.gradBought && curve.real_quote_reserves >= GRAD_MIN_REAL;
    const age = c.createSlot === null ? null : batch.slot - c.createSlot;
    const isProbe =
      !c.probed &&
      age !== null &&
      age <= PROBE_MAX_AGE_SLOTS &&
      c.devBuy >= PROBE_MIN_DEV_BUY &&
      !c.devSold &&
      curve.real_quote_reserves >= PROBE_MIN_REAL &&
      probeBudget - probesThisBatch > 0;

    if (!isGrad && !isProbe) continue;
    const target = isGrad ? GRAD_SIZE : PROBE_SIZE;
    const amount = cap < target ? cap : target;
    if (amount < PROBE_MIN_SIZE || free < amount + tx) continue;

    if (isGrad) c.gradBought = true;
    else {
      c.probed = true;
      probesThisBatch += 1;
    }
    held.set(e.mint, {
      sleeve: isGrad ? 'grad' : 'probe',
      decidedSlot: batch.slot,
      selling: false,
    });
    orders.push({
      side: 'buy',
      mint: e.mint,
      quote_lamports: amount,
      max_slippage_bps: isGrad ? GRAD_SLIPPAGE_BPS : PROBE_SLIPPAGE_BPS,
    });
    free -= amount + tx;
    slots -= 1;
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    trackEvents(batch);
    trackFills(batch);
    countPendingProbes(state);
    const exits = exitOrders(state, batch);
    const room = state.hello.caps.max_orders_per_batch - exits.length;
    const entries = room > 0 ? entryOrders(state, batch, room) : [];
    return [...exits, ...entries];
  },
});
