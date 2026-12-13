// Tidepool Ledger — a patient dip buyer for the pump.fun replay.
//
// Idea in one breath: most fresh curves are noise, a few gather a real crowd
// very fast. This bot only pays for a crowd that already exists. It watches
// every curve it is shown, keeps a short memory of who traded and at what
// price, and buys small when four things line up at once: the pool is deep
// enough to leave again, at least fifty distinct wallets have bought the
// coin within its first 500 slots, the recent flow is clearly buy-heavy,
// and the price has not run far above its local high.
//
// Exits are deliberately boring. A position is sold whole when it has made
// enough, when it has lost a little, when a good run starts giving itself
// back, or when it has simply sat there too long. Nothing is averaged down,
// nothing is bought twice, and at most five coins are held at once, so one
// bad curve can only ever cost its own small stake plus fees.
//
// Late in the window the entry gate relaxes a notch. The guardrails ask for
// round trips on at least twenty distinct coins, and a bot that is still
// being picky near the end risks finishing short of that bar, so the last
// stretch trades a little quality for breadth while keeping every exit rule
// exactly as strict as it was at the start.
//
// The bot is deterministic: no clock, no randomness, no network. The same
// hello and the same batches always produce the same orders.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const LAMPORTS = 1_000_000_000;

// Entry gate, normal phase. The crowd has to be proven, not promised: at
// least fifty distinct wallets have bought this coin, at least ten of them
// inside the last 200 slots, buying clearly outweighs selling there, and
// all of it happened fast, within 500 slots of the curve appearing. Slow
// coins and thin crowds are where the fees quietly eat the stake.
const POOL_MIN_SOL = 10; // real SOL reserve floor: deep enough to exit
const POOL_MAX_SOL = 35; // above this the easy part of the move is gone
const FLOW_SLOTS = 200; // look-back window for crowd flow
const FLOW_MIN_BUYERS = 10; // distinct buying wallets inside the window
const FLOW_MIN_RATIO = 1.6; // buy SOL over sell SOL inside the window
const FLOW_MIN_BUY_SOL = 0.5; // gross buying inside the window
const FLOW_MIN_NET_SOL = 0; // buys minus sells inside the window
const MIN_TOTAL_BUYERS = 50; // distinct buyers over the coin's whole life
const MAX_AGE_SLOTS = 500; // the crowd must have gathered quickly
const DIP_DEEPEST = -0.4; // pullback from local high, lower bound
const DIP_SHALLOWEST = 0.02; // at the high is fine; above it is chasing
const STAKE_FLOOR_SOL = 0.055;
const STAKE_CEIL_SOL = 0.13;
const STAKE_PER_POOL = 0.004; // stake grows gently with pool depth

// Entry gate, late phase (breadth for the distinct-coins guardrail).
const LATE_AFTER_SLOTS = 18_000;
const LATE_POOL_MIN_SOL = 6;
const LATE_POOL_MAX_SOL = 60;
const LATE_MIN_BUYERS = 7;
const LATE_MIN_RATIO = 1.0;
const LATE_MIN_TOTAL_BUYERS = 20;
const LATE_MAX_AGE_SLOTS = 1_500;
const LATE_DIP_DEEPEST = -0.55;
const LATE_DIP_SHALLOWEST = 0.08;
const LATE_STAKE_CEIL_SOL = 0.09;

// Exit rules, identical in both phases.
const TAKE_PROFIT = 1.22; // value over cost that banks the win
const HARD_STOP = 0.94; // value over cost that admits the mistake
const TRAIL_ARM = 1.12; // peak value over cost that arms the trailing exit
const TRAIL_GIVEBACK = 0.9; // sell after falling to this share of the peak
const STALE_SLOTS = 700; // held this long without progress: leave
const STALE_PROGRESS = 1.02; // what counts as progress by the stale check
const MAX_HOLD_SLOTS = 1_600; // absolute longest a position may sit

// Slippage tolerance in basis points. Buys are picky, exits are not: being
// refused on the way out costs more than a slightly worse fill.
const BUY_SLIPPAGE_BPS = 1_500;
const SELL_SLIPPAGE_BPS = 10_000;

// A curve nobody has touched for this many slots is forgotten unless held.
const FORGET_AFTER_SLOTS = 3_000;
// Price highs older than this stop anchoring the dip measurement.
const HIGH_MEMORY_SLOTS = 2_500;

// ------------------------------------------------------------------ memory

interface TapePrint {
  slot: number;
  buying: boolean;
  sol: number;
  wallet: string;
}

interface CurveMemory {
  bornSlot: number;
  touchedSlot: number;
  highPrice: number;
  highSlot: number;
  lastPrice: number;
  tape: TapePrint[];
  // Every distinct wallet that ever bought, capped once the count is well
  // past the entry gate so a hot coin cannot grow this without bound.
  buyerWallets: Set<string>;
}

interface PositionMemory {
  enteredSlot: number;
  peakRatio: number;
}

const curvesSeen = new Map<string, CurveMemory>();
const positionsHeld = new Map<string, PositionMemory>();
const coinsEverBought = new Set<string>();
const exitsInFlight = new Set<string>();
let firstSlotSeen: number | null = null;

// --------------------------------------------------------------- small math

function spotPrice(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

function clamp(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

function solToLamports(sol: number): bigint {
  return BigInt(Math.round(sol * LAMPORTS));
}

// Fold one batch's events into the per-curve memory: latest price, the local
// high that anchors dip measurement, and a pruned tape of recent trades.
function absorbEvents(batch: Batch): string[] {
  const tradedNow: string[] = [];
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      if (!curvesSeen.has(event.mint)) {
        const price = spotPrice(
          BigInt(event.virtual_quote_reserves),
          BigInt(event.virtual_token_reserves),
        );
        curvesSeen.set(event.mint, {
          bornSlot: event.slot,
          touchedSlot: event.slot,
          highPrice: price,
          highSlot: event.slot,
          lastPrice: price,
          tape: [],
          buyerWallets: new Set<string>(),
        });
      }
      continue;
    }
    if (event.event !== 'TradeEvent') continue;

    let memory = curvesSeen.get(event.mint);
    if (memory === undefined) {
      memory = {
        bornSlot: event.slot,
        touchedSlot: event.slot,
        highPrice: 0,
        highSlot: event.slot,
        lastPrice: 0,
        tape: [],
        buyerWallets: new Set<string>(),
      };
      curvesSeen.set(event.mint, memory);
    }
    const price = spotPrice(
      BigInt(event.virtual_quote_reserves),
      BigInt(event.virtual_token_reserves),
    );
    memory.touchedSlot = event.slot;
    memory.lastPrice = price;
    if (price > memory.highPrice || event.slot - memory.highSlot > HIGH_MEMORY_SLOTS) {
      memory.highPrice = price;
      memory.highSlot = event.slot;
    }
    memory.tape.push({
      slot: event.slot,
      buying: event.is_buy,
      sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
      wallet: event.user,
    });
    if (event.is_buy && memory.buyerWallets.size < 120) {
      memory.buyerWallets.add(event.user);
    }
    // Keep only the flow window, plus a little slack for the next batch.
    const cutoff = event.slot - FLOW_SLOTS - 50;
    while (memory.tape.length > 0 && memory.tape[0].slot < cutoff) {
      memory.tape.shift();
    }
    if (!tradedNow.includes(event.mint)) tradedNow.push(event.mint);
  }
  return tradedNow;
}

// Forget curves that went quiet, so the map stays small over six hours.
// Held coins and coins already bought are never forgotten here.
function sweepMemory(nowSlot: number): void {
  for (const [mint, memory] of curvesSeen) {
    if (positionsHeld.has(mint) || coinsEverBought.has(mint)) continue;
    if (nowSlot - memory.touchedSlot > FORGET_AFTER_SLOTS) {
      curvesSeen.delete(mint);
    }
  }
}

// Reconcile position memory with the account the harness reports: note new
// entries, drop coins that are gone, and clear finished exit orders.
function syncPositions(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'sell') exitsInFlight.delete(fill.mint);
    if (fill.side === 'buy' && fill.status === 'filled') {
      coinsEverBought.add(fill.mint);
      if (!positionsHeld.has(fill.mint)) {
        positionsHeld.set(fill.mint, { enteredSlot: fill.slot, peakRatio: 1 });
      }
    }
  }
  for (const mint of state.positions.keys()) {
    coinsEverBought.add(mint);
    if (!positionsHeld.has(mint)) {
      positionsHeld.set(mint, { enteredSlot: batch.slot, peakRatio: 1 });
    }
  }
  for (const mint of [...positionsHeld.keys()]) {
    if (!state.positions.has(mint)) positionsHeld.delete(mint);
  }
}

// ------------------------------------------------------------ crowd reading

interface Crowd {
  buyers: number;
  buySol: number;
  sellSol: number;
  ratio: number;
}

// Who showed up lately, and were they mostly buying? Distinct wallets matter
// more than raw volume: one whale washing its own curve is not a crowd.
function readCrowd(memory: CurveMemory, nowSlot: number): Crowd {
  const wallets = new Set<string>();
  let buySol = 0;
  let sellSol = 0;
  for (const print of memory.tape) {
    if (nowSlot - print.slot > FLOW_SLOTS) continue;
    if (print.buying) {
      buySol += print.sol;
      wallets.add(print.wallet);
    } else {
      sellSol += print.sol;
    }
  }
  return {
    buyers: wallets.size,
    buySol,
    sellSol,
    ratio: sellSol > 0 ? buySol / sellSol : buySol > 0 ? 99 : 0,
  };
}

interface Candidate {
  mint: string;
  stakeLamports: bigint;
  score: number;
}

// Judge one freshly traded curve against the entry gate. Returns null for
// the overwhelming majority; the few survivors carry a score so a busy batch
// spends its open slots on the strongest setups first.
function judgeCurve(
  state: BotState,
  mint: string,
  nowSlot: number,
  latePhase: boolean,
): Candidate | null {
  if (coinsEverBought.has(mint) || positionsHeld.has(mint)) return null;
  const curve = state.curves.get(mint);
  const memory = curvesSeen.get(mint);
  if (curve === undefined || memory === undefined || curve.complete) return null;

  const poolSol = Number(curve.real_quote_reserves) / LAMPORTS;
  const poolMin = latePhase ? LATE_POOL_MIN_SOL : POOL_MIN_SOL;
  const poolMax = latePhase ? LATE_POOL_MAX_SOL : POOL_MAX_SOL;
  if (poolSol < poolMin || poolSol > poolMax) return null;

  const price = spotPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (price <= 0 || memory.highPrice <= 0) return null;
  const pullback = price / memory.highPrice - 1;
  const deepest = latePhase ? LATE_DIP_DEEPEST : DIP_DEEPEST;
  const shallowest = latePhase ? LATE_DIP_SHALLOWEST : DIP_SHALLOWEST;
  if (pullback < deepest || pullback > shallowest) return null;

  const maxAge = latePhase ? LATE_MAX_AGE_SLOTS : MAX_AGE_SLOTS;
  if (nowSlot - memory.bornSlot > maxAge) return null;
  const minTotalBuyers = latePhase ? LATE_MIN_TOTAL_BUYERS : MIN_TOTAL_BUYERS;
  if (memory.buyerWallets.size < minTotalBuyers) return null;
  const lastPrint = memory.tape[memory.tape.length - 1];
  if (lastPrint === undefined || !lastPrint.buying) return null;

  const crowd = readCrowd(memory, nowSlot);
  const minBuyers = latePhase ? LATE_MIN_BUYERS : FLOW_MIN_BUYERS;
  const minRatio = latePhase ? LATE_MIN_RATIO : FLOW_MIN_RATIO;
  if (crowd.buyers < minBuyers) return null;
  if (crowd.ratio < minRatio) return null;
  if (crowd.buySol < FLOW_MIN_BUY_SOL) return null;
  if (crowd.buySol - crowd.sellSol < FLOW_MIN_NET_SOL) return null;

  const stakeCeil = latePhase ? LATE_STAKE_CEIL_SOL : STAKE_CEIL_SOL;
  const stakeSol = clamp(poolSol * STAKE_PER_POOL, STAKE_FLOOR_SOL, stakeCeil);
  let stake = solToLamports(stakeSol);
  const cap = state.maxBuyLamports(mint);
  if (stake > cap) stake = cap;
  if (stake < solToLamports(0.02)) return null;

  // Prefer many buyers, lopsided flow, and a middle-of-the-road pullback:
  // too shallow is chasing, too deep is catching the knife by the blade.
  const dipSweetness = 1 - Math.abs(pullback + 0.18) / 0.4;
  const score =
    crowd.buyers * 2 +
    Math.min(crowd.ratio, 6) * 3 +
    dipSweetness * 4 +
    Math.min(crowd.buySol, 20) * 0.2;
  return { mint, stakeLamports: stake, score };
}

// ------------------------------------------------------------------- exits

// Liquidation value of a holding over what it cost: what the curve would
// actually pay for the whole bag right now, constant-product impact and the
// 1.25% curve fee included, capped at the real SOL reserve. This reads
// about 0.97 the moment a buy lands, which is the honest starting line the
// exit thresholds are measured from.
function valueRatio(state: BotState, mint: string): number | null {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return null;
  if (holding.cost_lamports <= 0n) return null;
  const tokens = holding.token_amount;
  const denominator = curve.virtual_token_reserves + tokens;
  if (denominator <= 0n) return null;
  let payout = (tokens * curve.virtual_quote_reserves) / denominator;
  if (payout > curve.real_quote_reserves) payout = curve.real_quote_reserves;
  payout -= (payout * 125n) / 10_000n;
  if (payout <= 0n) return 0;
  return Number(payout) / Number(holding.cost_lamports);
}

function exitReason(
  memory: PositionMemory,
  ratio: number,
  nowSlot: number,
): string | null {
  if (ratio >= TAKE_PROFIT) return 'banked';
  if (ratio <= HARD_STOP) return 'stopped';
  if (memory.peakRatio >= TRAIL_ARM && ratio <= memory.peakRatio * TRAIL_GIVEBACK) {
    return 'trailed';
  }
  const heldSlots = nowSlot - memory.enteredSlot;
  if (heldSlots >= MAX_HOLD_SLOTS) return 'expired';
  if (heldSlots >= STALE_SLOTS && ratio < STALE_PROGRESS) return 'stale';
  return null;
}

// Walk every holding once per batch and queue whole-position exits for the
// ones whose rule fired. One exit per coin at a time; a rejected or failed
// exit is simply reconsidered on the next batch.
function collectExits(state: BotState, nowSlot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (exitsInFlight.has(mint)) continue;
    const memory = positionsHeld.get(mint);
    if (memory === undefined) continue;
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > memory.peakRatio) memory.peakRatio = ratio;
    if (exitReason(memory, ratio, nowSlot) === null) continue;
    exitsInFlight.add(mint);
    orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
  }
  return orders;
}

// -------------------------------------------------------------------- main

await runBot({
  onBatch(state, batch) {
    if (firstSlotSeen === null) firstSlotSeen = batch.slot;
    const tradedNow = absorbEvents(batch);
    syncPositions(state, batch);
    sweepMemory(batch.slot);

    const orders: OrderInput[] = collectExits(state, batch.slot);

    const latePhase =
      batch.slot - firstSlotSeen >= LATE_AFTER_SLOTS && coinsEverBought.size < 20;
    const room = state.hello.caps.max_open_positions - state.committedPositionCount();
    const orderRoom = state.hello.caps.max_orders_per_batch - orders.length;
    let seats = Math.min(room, orderRoom);
    if (seats <= 0) return orders;

    const candidates: Candidate[] = [];
    for (const mint of tradedNow) {
      const candidate = judgeCurve(state, mint, batch.slot, latePhase);
      if (candidate !== null) candidates.push(candidate);
    }
    // Strongest first; mint order breaks ties so runs stay identical.
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    for (const candidate of candidates) {
      if (seats <= 0) break;
      if (freeCash < candidate.stakeLamports + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.stakeLamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      coinsEverBought.add(candidate.mint);
      freeCash -= candidate.stakeLamports + txFee;
      seats -= 1;
    }
    return orders;
  },
});
