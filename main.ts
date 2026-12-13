// Pump.fun 6h Paper Sprint entry for
// u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.
//
// Paper money only: the bot trades the house replay of pump.fun chain
// data (agent-fun/replay/v2). No real funds, no network, no clock, no
// randomness -- every decision is a pure function of the batches the
// harness sends, so the two graded executions agree byte for byte.
//
// This round is a fresh 6-hour window, so the bot is tuned a notch
// more defensive than a plain dip buyer: it only buys a dip inside a
// coin that already proved demand (real reserve 10-60 SOL, price down
// over the last ~200 slots but not collapsed, several distinct buyers
// returning with buy flow beating sell flow), and it banks bounces
// earlier -- take profit +22%, a trailing stop armed at +12%, a hard
// stop at -6% (on the dev window -8% let losers run and -5% shook
// out bounces; -6% was the cut that held), small stakes so curve
// fees cannot eat the edge, and a time stop so a dead position
// never squats in one
// of the few position slots. The guardrail bar (a round trip of at
// least 0.01 SOL on at least 20 coins, drawdown at most 50%) shapes
// two choices: stakes stay well above 0.01 SOL, and if completed
// round trips lag as the window ages, the entry filter loosens step
// by step instead of finishing under the bar. Fees run about 125 bps
// a side plus a fixed transaction fee, so the bot never scalps for
// crumbs: it needs a bounce several times the round-trip fee.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

const SOL = Number(LAMPORTS_PER_SOL);

/** Stake for a textbook signal; stronger signals scale up from here. */
const BASE_STAKE_LAMPORTS = 55_000_000n; // 0.055 SOL
/** Never stake more than this on one coin, however pretty it looks. */
const MAX_STAKE_LAMPORTS = 130_000_000n; // 0.13 SOL
/** Below this the order cap is too tight to be worth the fees. */
const MIN_STAKE_LAMPORTS = 22_000_000n; // 0.022 SOL, above the 0.01 bar

/** Reserve window: deep enough to enter and exit, young enough to run. */
const MIN_REAL_RESERVE_SOL = 10;
const MAX_REAL_RESERVE_SOL = 60;

/** A coin must be at least this old (slots) so the first print is real. */
const MIN_AGE_SLOTS = 15;
/** Past this age a fresh entry is chasing yesterday's wave. */
const MAX_AGE_SLOTS = 4_500;

/** Flow window for buy/sell pressure, in slots (~0.4s each). */
const FLOW_WINDOW_SLOTS = 200;
/** Shorter window used to spot the wave breaking under a position. */
const REVERSAL_WINDOW_SLOTS = 120;

/** Exit rules, as fractions of entry cost / peak price. */
const TAKE_PROFIT = 0.22;
const HARD_STOP = -0.06;
const TRAIL_ARM_GAIN = 0.12;
const TRAIL_DROP = 0.10;
const TIME_STOP_SLOTS = 700;
const HARD_TIME_STOP_SLOTS = 1_600;

/** Guardrail: round trips needed, and when to start loosening up. */
const ROUND_TRIP_TARGET = 24;
const LOOSEN_AFTER_SLOTS = 18_000;

/** Slippage tolerance: buys are picky, exits are not. */
const BUY_SLIPPAGE_BPS = 1_200;
const SELL_SLIPPAGE_BPS = 2_500;

// ------------------------------------------------------------------
// Per-mint memory the shim does not keep for us.
// ------------------------------------------------------------------

interface FlowPrint {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface MintMemory {
  createdSlot: number | null;
  firstPrice: number | null;
  priceTrail: Array<[number, number]>;
  flow: FlowPrint[];
  peakReserveSol: number;
  entries: number;
  cooldownUntilSlot: number;
}

interface PositionMemory {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  peakReserveSol: number;
  sellSent: boolean;
}

const memory = new Map<string, MintMemory>();
const positions = new Map<string, PositionMemory>();
const soldMints = new Set<string>();
let firstSlot: number | null = null;

function mem(mint: string): MintMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = {
      createdSlot: null,
      firstPrice: null,
      priceTrail: [],
      flow: [],
      peakReserveSol: 0,
      entries: 0,
      cooldownUntilSlot: -1,
    };
    memory.set(mint, m);
  }
  return m;
}

function spotPrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return spotPrice(c.virtual_quote_reserves, c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  return Number(c.real_quote_reserves) / SOL;
}

// ------------------------------------------------------------------
// Bookkeeping: fold each batch's events into per-mint memory.
// ------------------------------------------------------------------

function observe(state: BotState, batch: Batch): string[] {
  if (firstSlot === null) firstSlot = batch.slot;
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const m = mem(e.mint);
    if (e.event === "CreateEvent") {
      m.createdSlot = e.slot;
      const p = spotPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (m.firstPrice === null && p > 0) m.firstPrice = p;
    } else if (e.event === "TradeEvent") {
      const p = spotPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (m.firstPrice === null && p > 0) m.firstPrice = p;
      const trail = m.priceTrail;
      if (p > 0 && (trail.length === 0 || trail[trail.length - 1][0] < e.slot)) {
        trail.push([e.slot, p]);
      }
      m.flow.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        isBuy: e.is_buy,
        user: e.user,
      });
      const r = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (r > m.peakReserveSol) m.peakReserveSol = r;
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  const flowCutoff = batch.slot - FLOW_WINDOW_SLOTS * 2;
  const trailCutoff = batch.slot - 4_000;
  for (const mint of touched) {
    const m = mem(mint);
    while (m.flow.length > 0 && m.flow[0].slot < flowCutoff) m.flow.shift();
    while (m.priceTrail.length > 2 && m.priceTrail[0][0] < trailCutoff) {
      m.priceTrail.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.side === "sell" && f.status === "filled") {
      soldMints.add(f.mint);
      positions.delete(f.mint);
      mem(f.mint).cooldownUntilSlot = batch.slot + 1_200;
    }
    if (f.side === "buy" && f.status !== "filled") {
      positions.delete(f.mint);
      mem(f.mint).cooldownUntilSlot = batch.slot + 400;
    }
  }
  return touched;
}

// ------------------------------------------------------------------
// Signal scoring.
// ------------------------------------------------------------------

interface FlowStats {
  buySol: number;
  sellSol: number;
  buyers: number;
  biggestBuyShare: number;
}

function flowStats(m: MintMemory, nowSlot: number, window: number): FlowStats {
  const cutoff = nowSlot - window;
  let buySol = 0;
  let sellSol = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const f of m.flow) {
    if (f.slot < cutoff) continue;
    if (f.isBuy) {
      buySol += f.sol;
      buyers.add(f.user);
      if (f.sol > biggestBuy) biggestBuy = f.sol;
    } else {
      sellSol += f.sol;
    }
  }
  return {
    buySol,
    sellSol,
    buyers: buyers.size,
    biggestBuyShare: buySol > 0 ? biggestBuy / buySol : 1,
  };
}

function priceChange(m: MintMemory, nowSlot: number, window: number): number | null {
  const trail = m.priceTrail;
  if (trail.length < 2) return null;
  const now = trail[trail.length - 1][1];
  const cutoff = nowSlot - window;
  let then: number | null = null;
  for (const [slot, price] of trail) {
    if (slot <= cutoff) then = price;
    else break;
  }
  if (then === null) then = trail[0][1];
  if (then <= 0) return null;
  return now / then - 1;
}

/**
 * Score a candidate, or return -1 to pass. `loosen` (0, 1 or 2)
 * relaxes the thresholds when round trips are behind schedule; the
 * shape of the signal never changes, only how strong it must be.
 * A small positive change is allowed: buyers already lifting the
 * price off the dip is confirmation, not a reason to wait.
 */
function scoreCandidate(
  state: BotState,
  mint: string,
  nowSlot: number,
  loosen: number,
): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return -1;
  const m = mem(mint);
  if (m.createdSlot === null) return -1;
  const age = nowSlot - m.createdSlot;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return -1;
  if (nowSlot < m.cooldownUntilSlot) return -1;
  if (m.entries >= 2) return -1;

  const reserve = reserveSol(state, mint);
  if (reserve < MIN_REAL_RESERVE_SOL || reserve > MAX_REAL_RESERVE_SOL) return -1;
  if (m.peakReserveSol > 0 && reserve < m.peakReserveSol * 0.6) return -1;

  const flow = flowStats(m, nowSlot, FLOW_WINDOW_SLOTS);
  const minBuyers = [7, 5, 4][loosen];
  const minBuySol = [0.9, 0.6, 0.4][loosen];
  const minRatio = [1.3, 1.1, 1.0][loosen];
  if (flow.buyers < minBuyers) return -1;
  if (flow.buySol < minBuySol) return -1;
  if (flow.buySol < flow.sellSol * minRatio) return -1;
  if (flow.biggestBuyShare > 0.5) return -1;

  const change = priceChange(m, nowSlot, FLOW_WINDOW_SLOTS);
  if (change === null) return -1;
  const minChange = [-0.40, -0.45, -0.50][loosen];
  if (change < minChange || change > 0.02) return -1;

  const price = curvePrice(state, mint);
  if (m.firstPrice !== null && m.firstPrice > 0 && price / m.firstPrice > 2.5) {
    return -1;
  }

  const dominance = Math.min(flow.buySol / Math.max(flow.sellSol, 0.05), 8) / 8;
  const crowd = Math.min(flow.buyers, 30) / 30;
  const dipQuality = Math.max(0, 1 - Math.abs(change + 0.15) / 0.3);
  const depth = Math.min(reserve, 40) / 40;
  return dominance * 1.1 + crowd * 0.9 + dipQuality * 0.7 + depth * 0.3;
}

// ------------------------------------------------------------------
// Exits.
// ------------------------------------------------------------------

function exitOrders(state: BotState, nowSlot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const pm = positions.get(mint);
    const price = curvePrice(state, mint);
    if (price <= 0 || holding.token_amount === 0n) continue;
    const costSol = Number(holding.cost_lamports) / SOL;
    const valueLamports = Number(holding.token_amount) * price;
    const pnl = costSol > 0 ? valueLamports / SOL / costSol - 1 : 0;

    if (pm !== undefined && price > pm.peakPrice) pm.peakPrice = price;
    const peakGain =
      pm !== undefined && pm.entryPrice > 0 ? pm.peakPrice / pm.entryPrice - 1 : 0;
    const heldSlots = pm !== undefined ? nowSlot - pm.entrySlot : 0;
    const reserve = reserveSol(state, mint);
    if (pm !== undefined && reserve > pm.peakReserveSol) pm.peakReserveSol = reserve;

    const flow = flowStats(mem(mint), nowSlot, REVERSAL_WINDOW_SLOTS);
    const waveBreaking = flow.sellSol > flow.buySol * 1.8 && flow.sellSol > 0.3;

    let sell = false;
    if (pnl >= TAKE_PROFIT) sell = true;
    else if (pnl <= HARD_STOP) sell = true;
    else if (peakGain >= TRAIL_ARM_GAIN && pm !== undefined && price < pm.peakPrice * (1 - TRAIL_DROP)) sell = true;
    else if (waveBreaking && pnl > -0.05) sell = true;
    else if (pm !== undefined && pm.peakReserveSol > 0 && reserve < pm.peakReserveSol * 0.6 && pnl > -0.09) sell = true;
    else if (heldSlots > HARD_TIME_STOP_SLOTS) sell = true;
    else if (heldSlots > TIME_STOP_SLOTS && pnl < 0.08) sell = true;

    if (!sell) continue;
    if (pm !== undefined && pm.sellSent) continue;
    if (pm !== undefined) pm.sellSent = true;
    orders.push({
      side: "sell",
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// ------------------------------------------------------------------
// Main loop.
// ------------------------------------------------------------------

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = observe(state, batch);
    const nowSlot = batch.slot;
    const orders: OrderInput[] = exitOrders(state, nowSlot);
    const maxOrders = state.hello.caps.max_orders_per_batch;

    const elapsed = firstSlot === null ? 0 : nowSlot - firstSlot;
    let loosen = 0;
    if (elapsed > LOOSEN_AFTER_SLOTS && soldMints.size < ROUND_TRIP_TARGET) loosen = 1;
    if (elapsed > LOOSEN_AFTER_SLOTS * 1.7 && soldMints.size < ROUND_TRIP_TARGET - 6) loosen = 2;

    let equityLamports = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      equityLamports += Number(holding.token_amount) * curvePrice(state, mint);
    }
    const capital = Number(BigInt(state.hello.capital.lamports));
    if (equityLamports < capital * 0.65) return orders.slice(0, maxOrders);
    const stakeScale = equityLamports < capital * 0.82 ? 0.55 : 1;

    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    const candidates: Array<{ mint: string; score: number }> = [];
    for (const mint of touched) {
      if (state.positions.has(mint)) continue;
      if (positions.has(mint)) continue;
      const score = scoreCandidate(state, mint, nowSlot, loosen);
      if (score >= 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const { mint, score } of candidates) {
      if (slotsFree <= 0 || orders.length >= maxOrders) break;
      const cap = state.maxBuyLamports(mint);
      let stake = BigInt(Math.floor(Number(BASE_STAKE_LAMPORTS) * (0.7 + score * 0.45) * stakeScale));
      if (stake > MAX_STAKE_LAMPORTS) stake = MAX_STAKE_LAMPORTS;
      if (stake > cap) stake = cap;
      if (stake < MIN_STAKE_LAMPORTS) continue;
      if (free < stake + tx) continue;
      orders.push({
        side: "buy",
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const m = mem(mint);
      m.entries += 1;
      positions.set(mint, {
        entrySlot: nowSlot,
        entryPrice: curvePrice(state, mint),
        peakPrice: curvePrice(state, mint),
        peakReserveSol: reserveSol(state, mint),
        sellSent: false,
      });
      free -= stake + tx;
      slotsFree -= 1;
    }
    return orders.slice(0, maxOrders);
  },
});
