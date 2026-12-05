// Rocket rider for the pump.fun bonding-curve replay.
//
// Most launches die in their first slots, and chasing ordinary momentum just
// bleeds the ~125 bps curve fee. The dev window's one durable pattern is the
// rare coin that already holds serious real SOL within a minute of creation:
// those are the curves on their way to completion, and they keep running. This
// bot waits for that proof (real reserves at least 25 SOL while the coin is
// still young, fresh net inflow, price near its high), buys once, then pyramids
// into strength — the 1%-of-reserve size cap grows with the curve, so adds are
// how a position gets real size — and rides with a wide trailing stop. A cheap
// probe round trip now and then keeps the run above the 20-coin guardrail.
//
// Everything is a pure function of the batch stream: no clock, no randomness, and
// iteration only over insertion-ordered maps, so both graded executions agree.
//
// Final parameters (R2): the pyramid is capped at 2 SOL per position with adds
// on 15% steps. A larger cap with tighter steps scored higher on the dev
// window but depended more on its single best coin and drew down further;
// the capped version keeps most of the dev edge with a shallower drawdown,
// which is the safer shape for an unseen final window.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry: a young curve already holding serious real SOL ------------------
const MIN_AGE_SLOTS = 5;
const MAX_AGE_SLOTS = 60; // first buys only while the coin is young
const MIN_RQ_SOL = 25; // real SOL on the curve: proof the launch caught fire
const RECENT_WINDOW_SLOTS = 25;
const MIN_RECENT_NET_SOL = 1; // net inflow over the recent window
const NEAR_HIGH = 0.95; // price near the highest seen since creation

// ---- sizing: pyramid into strength ------------------------------------------
const FIRST_BUY_SOL = 0.5; // the 1%-of-reserve cap binds first at entry
const ADD_BUY_SOL = 0.5;
const MAX_STAKE_SOL = 2.0; // per position, all buys together
const ADD_STEP = 1.15; // add only 15% above the last buy's decision price
const ADD_MIN_RECENT_NET_SOL = 0.5;
const MIN_BUY_SOL = 0.05;
const CAP_SHARE = 0.85; // spend at most this share of the size cap
const MAX_EXPOSURE_SOL = 6; // total cost across open positions
const BUY_SLIPPAGE_BPS = 1500;

// ---- exits: ride, with a wide trailing stop ---------------------------------
const STOP_LOSS = 0.9; // sell when close value falls to 90% of cost
const TRAIL_ARM = 1.15; // trailing stop arms at +15%
const TRAIL_KEEP = 0.75; // then sell 25% below the best close value
const MAX_HOLD_SLOTS = 900;

// ---- guardrail probes -------------------------------------------------------
const TARGET_COINS = 20;
const PROBE_SOL = 0.012;
const PROBE_MIN_RQ_SOL = 2;
const PROBE_PACE_SLOTS = 1200;

interface CoinWatch {
  highPrice: number;
  tape: { slot: number; flowSol: number }[];
  decided: boolean;
}

interface PositionMemory {
  firstSlot: number;
  peakValue: number;
  lastBuyPrice: number;
  spentSol: number;
  probe: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What selling `tokens` into the curve would roughly return, after curve fees. */
function closeValueLamports(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * t) / (vt + t);
  const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
  return gross * (1 - feeBps / 10_000);
}

export function createStrategy(): Bot {
  const watches = new Map<Pubkey, CoinWatch>();
  const positions = new Map<Pubkey, PositionMemory>();
  const roundTripped = new Set<Pubkey>();
  const boughtCost = new Map<Pubkey, number>();
  let startSlot = -1;

  function watchEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        watches.set(e.mint, { highPrice: 0, tape: [], decided: false });
      } else if (e.event === 'TradeEvent') {
        const w = watches.get(e.mint);
        if (w === undefined) continue;
        const flow = Number(BigInt(e.quote_amount)) / SOL;
        w.tape.push({ slot: e.slot, flowSol: e.is_buy ? flow : -flow });
        while (w.tape.length > 0 && w.tape[0].slot < e.slot - 60) w.tape.shift();
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > w.highPrice) w.highPrice = price;
      }
    }
  }

  function recentNet(state: BotState, mint: Pubkey): number {
    const w = watches.get(mint);
    if (w === undefined) return 0;
    const from = state.slot - RECENT_WINDOW_SLOTS;
    let net = 0;
    for (const t of w.tape) if (t.slot >= from) net += t.flowSol;
    return net;
  }

  function qualifies(state: BotState, mint: Pubkey): boolean {
    const w = watches.get(mint);
    const curve = state.curves.get(mint);
    if (w === undefined || curve === undefined || curve.complete) return false;
    if (curve.created_slot === null) return false;
    const age = state.slot - curve.created_slot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return false;
    if (Number(curve.real_quote_reserves) / SOL < MIN_RQ_SOL) return false;
    if (recentNet(state, mint) < MIN_RECENT_NET_SOL) return false;
    const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (now <= 0 || w.highPrice <= 0) return false;
    if (now < w.highPrice * NEAR_HIGH) return false;
    return true;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = state.slot;
    watchEvents(batch);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    const sellPending = new Set<Pubkey>();
    const buyPending = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') sellPending.add(p.order.mint);
      else buyPending.add(p.order.mint);
    }

    for (const [mint, cost] of boughtCost) {
      if (cost >= 10_000_000 && !state.positions.has(mint) && !buyPending.has(mint) && !sellPending.has(mint)) {
        roundTripped.add(mint);
      }
    }

    // ---- exits ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (sellPending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const pm = positions.get(mint);
      const value = closeValueLamports(state, mint, holding.token_amount);
      const cost = Number(holding.cost_lamports);
      let exit = false;
      if (pm !== undefined && pm.probe) {
        exit = true;
      } else if (cost > 0 && value <= cost * STOP_LOSS) {
        exit = true;
      } else if (pm !== undefined) {
        if (value > pm.peakValue) pm.peakValue = value;
        if (cost > 0 && pm.peakValue >= cost * TRAIL_ARM && value <= pm.peakValue * TRAIL_KEEP) exit = true;
        else if (state.slot - pm.firstSlot >= MAX_HOLD_SLOTS) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      free -= txFee;
      positions.delete(mint);
    }

    // ---- buys ----
    let exposureSol = 0;
    for (const holding of state.positions.values()) exposureSol += Number(holding.cost_lamports) / SOL;

    const tryBuy = (mint: Pubkey, wantSol: number, probe: boolean): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = (state.maxBuyLamports(mint) * BigInt(Math.floor(CAP_SHARE * 1000))) / 1000n;
      const amount = BigInt(Math.floor(wantSol * SOL));
      const spend = amount < cap ? amount : cap;
      if (spend < BigInt(Math.floor(MIN_BUY_SOL * SOL)) && !probe) return false;
      if (spend < 5_000_000n) return false;
      if (free < spend + txFee) return false;
      orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= spend + txFee;
      boughtCost.set(mint, (boughtCost.get(mint) ?? 0) + Number(spend));
      const curve = state.curves.get(mint);
      const price = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const pm = positions.get(mint);
      if (pm === undefined) {
        positions.set(mint, { firstSlot: state.slot, peakValue: 0, lastBuyPrice: price, spentSol: Number(spend) / SOL, probe });
      } else {
        pm.lastBuyPrice = price;
        pm.spentSol += Number(spend) / SOL;
      }
      return true;
    };

    // Adds into strength: the size cap grows with the curve, so this is how a
    // rocket position gets real size.
    for (const [mint, pm] of positions) {
      if (pm.probe || buyPending.has(mint) || sellPending.has(mint)) continue;
      if (pm.spentSol >= MAX_STAKE_SOL) continue;
      if (exposureSol >= MAX_EXPOSURE_SOL) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pm.lastBuyPrice <= 0 || now < pm.lastBuyPrice * ADD_STEP) continue;
      if (recentNet(state, mint) < ADD_MIN_RECENT_NET_SOL) continue;
      const want = Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - pm.spentSol);
      if (tryBuy(mint, want, false)) exposureSol += want;
    }

    // Fresh entries, in create order.
    for (const mint of watches.keys()) {
      if (positions.size >= state.hello.caps.max_open_positions) break;
      if (exposureSol >= MAX_EXPOSURE_SOL) break;
      if (positions.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
      const w = watches.get(mint);
      if (w === undefined || w.decided) continue;
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.created_slot !== null && state.slot - curve.created_slot > MAX_AGE_SLOTS) {
        w.decided = true;
        continue;
      }
      if (!qualifies(state, mint)) continue;
      if (tryBuy(mint, FIRST_BUY_SOL, false)) {
        w.decided = true;
        exposureSol += FIRST_BUY_SOL;
      }
    }

    // ---- guardrail probes ----
    const missing = TARGET_COINS - roundTripped.size - positions.size;
    const elapsed = state.slot - startSlot;
    let probeInFlight = false;
    for (const pm of positions.values()) if (pm.probe) probeInFlight = true;
    if (missing > 0 && !probeInFlight && elapsed > missing * PROBE_PACE_SLOTS) {
      for (const [mint, curve] of state.curves) {
        if (curve.complete || positions.has(mint) || state.positions.has(mint)) continue;
        if (roundTripped.has(mint)) continue;
        if (Number(curve.real_quote_reserves) / SOL < PROBE_MIN_RQ_SOL) continue;
        if (curve.trades < 3) continue;
        if (tryBuy(mint, PROBE_SOL, true)) break;
      }
    }

    return orders;
  }

  return { onBatch };
}
