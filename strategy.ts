// Selective momentum paper bot for the pump.fun bonding-curve replay.
//
// The dev leaderboard's lesson is fee discipline: the only profitable entry traded
// far less than the rest, and every heavy trader bled the ~125 bps curve fee plus
// 105,000 lamports of tx fees on each round trip. This bot therefore waits for a
// mature curve whose recent tape shows broad, accelerating buy pressure, starts
// small, adds only into strength, and leaves quickly when the tape turns. A cheap
// probe round trip now and then keeps the run above the 20-coin guardrail.
//
// Everything is a pure function of the batch stream: no clock, no randomness, and
// iteration only over insertion-ordered maps, so both graded executions agree.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry signal -----------------------------------------------------------
const WINDOW_SLOTS = 40; // tape lookback for the entry signal
const MIN_AGE_SLOTS = 20; // ignore a curve's first moments (bundled launches)
const MIN_NET_SOL = 0.8; // net SOL inflow over the window
const MIN_BUYS = 4; // buy trades in the window
const MIN_BUYERS = 4; // distinct buying wallets
const MAX_BUYER_SHARE = 0.5; // one wallet may not dominate the inflow
const MIN_PRICE_UP = 0.04; // price rise across the window
const MAX_PRICE_UP = 1.2; // already ran too far: skip
const NEAR_HIGH = 0.97; // price must sit near the window high
const ACCEL_MIN = 0.7; // newer-half net inflow vs older half
const MIN_RQ_SOL = 0.5; // real SOL on the curve at entry
const MAX_RQ_SOL = 85; // completion is ~85 SOL of real reserves

// ---- sizing -----------------------------------------------------------------
const FIRST_BUY_SOL = 0.06;
const ADD_BUY_SOL = 0.06;
const MAX_STAKE_SOL = 0.24; // per position, all buys together
const ADD_STEP = 1.03; // add only 3% above the last buy's decision price
const ADD_MIN_NET_SOL = 0.3; // tape still flowing in when adding
const MAX_MAIN_POSITIONS = 4; // the 5th slot is kept for guardrail probes
const MAX_EXPOSURE_SOL = 1.2; // total cost across open positions
const BUY_SLIPPAGE_BPS = 300;

// ---- exits ------------------------------------------------------------------
const STOP_LOSS = 0.82; // sell when close value falls to 82% of cost
const TRAIL_ARM = 1.12; // trailing stop arms at +12%
const TRAIL_KEEP = 0.88; // then sell 12% below the best close value
const MAX_HOLD_SLOTS = 600; // time exit
const FADE_WINDOW_SLOTS = 20;
const FADE_NET_SOL = -0.4; // net outflow over the fade window exits
const BIG_SELL_SOL = 1.5; // a single recorded sell this big exits
const COOLDOWN_SLOTS = 300; // pause before re-entering the same curve
const MAX_ENTRIES_PER_CURVE = 3;

// ---- guardrail probes -------------------------------------------------------
const TARGET_COINS = 20; // guardrail: round trips >= 0.01 SOL on 20+ coins
const PROBE_SOL = 0.012;
const PROBE_MIN_RQ_SOL = 2; // probe only curves with some depth
const PROBE_PACE_SLOTS = 1200; // slots of run per still-missing coin

interface TapeTrade {
  slot: number;
  flowSol: number; // +buy / -sell, in SOL
  buyer: Pubkey | null; // wallet on buys, null on sells
  price: number; // virtual quote per token after the trade
}

interface CurveMemory {
  tape: TapeTrade[];
  entries: number;
  cooldownUntil: number;
  bigSellSlot: number; // slot of the latest big recorded sell, -1 if none
}

interface PositionMemory {
  firstSlot: number;
  peakValue: number; // best close value seen, lamports
  lastBuyPrice: number;
  spentSol: number; // buys sent for this position, SOL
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
  const feeBps = Number(BigInt(state.hello.fees.protocol_bps_fallback) + BigInt(state.hello.fees.creator_bps_fallback));
  return gross * (1 - feeBps / 10_000);
}

export function createStrategy(): Bot {
  const memories = new Map<Pubkey, CurveMemory>();
  const positions = new Map<Pubkey, PositionMemory>();
  const roundTripped = new Set<Pubkey>(); // coins with a finished >= 0.01 SOL round trip
  const boughtCost = new Map<Pubkey, number>(); // buy lamports sent per coin, for round-trip credit
  let startSlot = -1;

  function memoryOf(mint: Pubkey): CurveMemory {
    let m = memories.get(mint);
    if (m === undefined) {
      m = { tape: [], entries: 0, cooldownUntil: -1, bigSellSlot: -1 };
      memories.set(mint, m);
    }
    return m;
  }

  function recordTape(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const m = memoryOf(e.mint);
      const flow = Number(BigInt(e.quote_amount)) / SOL;
      m.tape.push({
        slot: e.slot,
        flowSol: e.is_buy ? flow : -flow,
        buyer: e.is_buy ? e.user : null,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      if (!e.is_buy && flow >= BIG_SELL_SOL) m.bigSellSlot = e.slot;
      // Keep a little more than the widest lookback.
      const cutoff = e.slot - Math.max(WINDOW_SLOTS, FADE_WINDOW_SLOTS) - 5;
      while (m.tape.length > 0 && m.tape[0].slot < cutoff) m.tape.shift();
    }
  }

  interface Signal {
    netSol: number;
    ok: boolean;
  }

  function entrySignal(state: BotState, mint: Pubkey): Signal {
    const curve = state.curves.get(mint);
    const m = memories.get(mint);
    if (curve === undefined || m === undefined || curve.complete) return { netSol: 0, ok: false };
    if (curve.created_slot === null || state.slot - curve.created_slot < MIN_AGE_SLOTS) return { netSol: 0, ok: false };
    const rqSol = Number(curve.real_quote_reserves) / SOL;
    if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) return { netSol: 0, ok: false };

    const from = state.slot - WINDOW_SLOTS;
    let net = 0;
    let olderNet = 0;
    let newerNet = 0;
    let buys = 0;
    let buySol = 0;
    let high = 0;
    let firstPrice = 0;
    const buyers = new Map<Pubkey, number>();
    for (const t of m.tape) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      if (t.price > high) high = t.price;
      net += t.flowSol;
      if (t.slot < state.slot - WINDOW_SLOTS / 2) olderNet += t.flowSol;
      else newerNet += t.flowSol;
      if (t.buyer !== null) {
        buys += 1;
        buySol += t.flowSol;
        buyers.set(t.buyer, (buyers.get(t.buyer) ?? 0) + t.flowSol);
      }
    }
    if (buys < MIN_BUYS || buyers.size < MIN_BUYERS || net < MIN_NET_SOL) return { netSol: net, ok: false };
    if (buySol <= 0) return { netSol: net, ok: false };
    for (const share of buyers.values()) {
      if (share / buySol > MAX_BUYER_SHARE) return { netSol: net, ok: false };
    }
    const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (firstPrice <= 0 || high <= 0 || now <= 0) return { netSol: net, ok: false };
    const up = now / firstPrice - 1;
    if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return { netSol: net, ok: false };
    if (now < high * NEAR_HIGH) return { netSol: net, ok: false };
    if (olderNet > 0 && newerNet < olderNet * ACCEL_MIN) return { netSol: net, ok: false };
    return { netSol: net, ok: true };
  }

  function fadeNet(state: BotState, mint: Pubkey): number {
    const m = memories.get(mint);
    if (m === undefined) return 0;
    const from = state.slot - FADE_WINDOW_SLOTS;
    let net = 0;
    for (const t of m.tape) if (t.slot >= from) net += t.flowSol;
    return net;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = state.slot;
    recordTape(batch);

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

    // Round-trip credit: a coin we bought >= 0.01 SOL of and no longer hold or
    // have pending counts toward the 20-coin guardrail.
    for (const [mint, cost] of boughtCost) {
      if (cost >= 10_000_000 && !state.positions.has(mint) && !buyPending.has(mint) && !sellPending.has(mint)) {
        roundTripped.add(mint);
      }
    }

    // ---- exits first: free the slot before considering entries ----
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
        exit = true; // probes sell as soon as the buy has landed
      } else if (cost > 0 && value <= cost * STOP_LOSS) {
        exit = true;
      } else if (pm !== undefined) {
        if (value > pm.peakValue) pm.peakValue = value;
        if (cost > 0 && pm.peakValue >= cost * TRAIL_ARM && value <= pm.peakValue * TRAIL_KEEP) exit = true;
        else if (state.slot - pm.firstSlot >= MAX_HOLD_SLOTS) exit = true;
        else if (fadeNet(state, mint) <= FADE_NET_SOL) exit = true;
        else {
          const m = memories.get(mint);
          if (m !== undefined && m.bigSellSlot >= pm.firstSlot) exit = true;
        }
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      free -= txFee;
      const m = memoryOf(mint);
      m.cooldownUntil = state.slot + COOLDOWN_SLOTS;
      positions.delete(mint);
    }

    // ---- entries and adds ----
    let exposureSol = 0;
    for (const holding of state.positions.values()) exposureSol += Number(holding.cost_lamports) / SOL;
    let mainOpen = 0;
    for (const pm of positions.values()) if (!pm.probe) mainOpen += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && !positions.has(p.order.mint)) mainOpen += 1;
    }

    const tryBuy = (mint: Pubkey, wantSol: number, probe: boolean): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      const amount = BigInt(Math.floor(wantSol * SOL));
      const spend = amount < cap ? amount : cap;
      if (spend < 5_000_000n) return false; // below 0.005 SOL a buy is not worth its tx fee
      if (free < spend + txFee) return false;
      orders.push({ side: 'buy', mint, quote_lamports: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= spend + txFee;
      boughtCost.set(mint, (boughtCost.get(mint) ?? 0) + Number(spend));
      const curve = state.curves.get(mint);
      const price = curve === undefined ? 0 : priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const pm = positions.get(mint);
      if (pm === undefined) {
        positions.set(mint, {
          firstSlot: state.slot,
          peakValue: 0,
          lastBuyPrice: price,
          spentSol: Number(spend) / SOL,
          probe,
        });
      } else {
        pm.lastBuyPrice = price;
        pm.spentSol += Number(spend) / SOL;
      }
      return true;
    };

    // Adds into strength for positions already open.
    for (const [mint, pm] of positions) {
      if (pm.probe || buyPending.has(mint) || sellPending.has(mint)) continue;
      if (pm.spentSol >= MAX_STAKE_SOL) continue;
      if (exposureSol >= MAX_EXPOSURE_SOL) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const now = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (pm.lastBuyPrice <= 0 || now < pm.lastBuyPrice * ADD_STEP) continue;
      if (entrySignal(state, mint).netSol < ADD_MIN_NET_SOL) continue;
      if (tryBuy(mint, Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - pm.spentSol), false)) {
        exposureSol += ADD_BUY_SOL;
      }
    }

    // Fresh entries, in the order curves were first seen.
    for (const mint of state.curves.keys()) {
      if (mainOpen >= MAX_MAIN_POSITIONS) break;
      if (exposureSol >= MAX_EXPOSURE_SOL) break;
      if (positions.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
      const m = memoryOf(mint);
      if (m.entries >= MAX_ENTRIES_PER_CURVE) continue;
      if (state.slot < m.cooldownUntil) continue;
      if (!entrySignal(state, mint).ok) continue;
      if (tryBuy(mint, FIRST_BUY_SOL, false)) {
        m.entries += 1;
        mainOpen += 1;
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
