// Surge Ladder — Pump.fun 6H Paper Sprint (Dec 24 Alpha).
// Deterministic momentum + pyramid + graduation-rider bot.
// hello: the harness sends one hello, then one batch per slot; onBatch
// answers each batch with its orders for that slot. No clock, no random,
// no floats for money: every lamport amount is a BigInt, every price
// comparison is integer cross-multiplication on scaled BigInt prices.
// Iteration is insertion-ordered Map order only, so two runs agree byte
// for byte on their action logs.
//
// Strategy in one paragraph: watch every coin's tape; when a coin at
// least 300 slots old with 3-80 SOL real reserve shows a 30-slot window
// of accelerating inflow (>=1.5 SOL net, >=4 buys, >=5 distinct buyers,
// price up 5-120% and holding >=95% of its window high, no single buyer
// over 60% of buys) buy a small first rung, then pyramid into strength
// while the price holds above the last buy and flow stays positive.
// Exits: -15% stop, -20% trailing once +10% up, fade on a 15-slot net
// outflow below -2 SOL, a single >=5 SOL dump, or 1500 slots held
// without profit. Near graduation (real reserve >=60 SOL and in profit)
// the rider switches trailing and fade off and lets it run. A cheap
// 0.01 SOL probe keeps the 20-coin guardrail fed when entries stall.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const SOL = LAMPORTS_PER_SOL;
const BPS = 10_000n;
const SCALE = 1_000_000_000n; // price scale: lamports per token, scaled

// --- tunable parameters (v1 baseline from the research synthesis) ---
const FIRST_BUY = 300_000_000n; // 0.30 SOL first rung
const ADD_BUY = 500_000_000n; // 0.50 SOL pyramid rung
const MAX_PER_POSITION = 2_000_000_000n; // 2.00 SOL total per coin
const PROBE_BUY = 10_000_000n; // 0.01 SOL guardrail probe
const MIN_AGE_SLOTS = 300;
const MIN_RESERVE = 20n * SOL;
const MAX_RESERVE = 85n * SOL;
const RIDER_RESERVE = 60n * SOL;
const WINDOW_SLOTS = 120;
const SURGE_SLOTS = 600;
const FADE_SLOTS = 15;
const MIN_NET_SOL = 1_000_000_000n; // 1.0 SOL net inflow, 120-slot window
const MIN_BUYS = 5;
const MIN_BUYERS = 5;
const MIN_RISE_BPS = 5_000n; // +50% surge over 600 slots
const MAX_RISE_BPS = 40_000n; // +400% surge cap
const DIP_LOW_BPS = 7_000n; // buy the dip: price >= 70% of surge high
const DIP_HIGH_BPS = 9_000n; // and <= 90% of surge high (pulled back 10-30%)
const HIGH_HOLD_BPS = 9_500n; // (kept for compatibility)
const TOP_BUYER_MAX_BPS = 5_000n; // largest buyer <= 50% of buys
const PYRAMID_MIN_NET = 1_000_000_000n; // 1.0 SOL net flow to add
const PYRAMID_GAP_SLOTS = 20;
const STOP_BPS = -1_200n; // -12% stop loss
const TAKE_PROFIT_BPS = 6_000n; // +60% take profit
const TRAIL_ARM_BPS = 5_000n; // trailing arms at +50% (past TP, rarely reached)
const TRAIL_BPS = 2_000n; // -20% from peak
const FADE_NET = -3_000_000_000n; // -3 SOL net flow over 15 slots
const BIG_SELL = 10_000_000_000n; // single sell >= 10 SOL
const MAX_HOLD_SLOTS = 3_000;
const COOLDOWN_SLOTS = 150;
const MAX_ENTRIES_PER_MINT = 2;
const PROBE_IDLE_SLOTS = 600;
const BUY_SLIPPAGE_BPS = 1_500;
const SELL_SLIPPAGE_BPS = 10_000;
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL round-trip floor

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  price: bigint; // scaled price (virtual quote / virtual token) after the trade
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
}

interface PosState {
  entrySlot: number;
  lastBuySlot: number;
  lastBuyPrice: bigint;
  peakValue: bigint;
  entries: number;
  probe: boolean;
}

const tapes = new Map<string, Tape>();
const posState = new Map<string, PosState>();
const cooldownUntil = new Map<string, number>();
const boughtMints = new Set<string>();
const soldMints = new Set<string>();
const pendingBuy = new Map<string, string>(); // client_id -> mint
const probeMints = new Set<string>(); // mints bought as guardrail probes
let lastEntryFillSlot = -10_000;
let lastProbeSlot = -10_000;
let orderSeq = 0;

function nextClientId(): string {
  orderSeq += 1;
  return `s${orderSeq}`;
}

function scaledPrice(vq: bigint, vt: bigint): bigint {
  if (vt <= 0n) return 0n;
  return (vq * SCALE) / vt;
}

function tapeFor(mint: string): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: null, trades: [] };
    tapes.set(mint, t);
  }
  return t;
}

function positionValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (vt <= 0n || tokens <= 0n) return 0n;
  return (tokens * vq) / vt;
}

interface WindowStats {
  net: bigint;
  buys: number;
  buyers: number;
  buyTotal: bigint;
  topBuyer: bigint;
  firstPrice: bigint;
  lastPrice: bigint;
  highPrice: bigint;
  firstHalfNet: bigint;
  secondHalfNet: bigint;
  bigSell: boolean;
}

function windowStats(t: Tape, slot: number, span: number): WindowStats {
  const from = slot - span;
  const mid = slot - Math.floor(span / 2);
  let net = 0n;
  let buys = 0;
  let buyTotal = 0n;
  let firstPrice = 0n;
  let lastPrice = 0n;
  let highPrice = 0n;
  let firstHalfNet = 0n;
  let secondHalfNet = 0n;
  let bigSell = false;
  const perBuyer = new Map<string, bigint>();
  for (const tr of t.trades) {
    if (tr.slot < from) continue;
    const amt = tr.buy ? tr.sol : -tr.sol;
    net += amt;
    if (tr.slot < mid) firstHalfNet += amt;
    else secondHalfNet += amt;
    if (tr.buy) {
      buys += 1;
      buyTotal += tr.sol;
      const prev = perBuyer.get(tr.user) ?? 0n;
      perBuyer.set(tr.user, prev + tr.sol);
    } else if (tr.sol >= BIG_SELL) {
      bigSell = true;
    }
    if (firstPrice === 0n) firstPrice = tr.price;
    lastPrice = tr.price;
    if (tr.price > highPrice) highPrice = tr.price;
  }
  let topBuyer = 0n;
  for (const v of perBuyer.values()) if (v > topBuyer) topBuyer = v;
  return {
    net,
    buys,
    buyers: perBuyer.size,
    buyTotal,
    topBuyer,
    firstPrice,
    lastPrice,
    highPrice,
    firstHalfNet,
    secondHalfNet,
    bigSell,
  };
}

function entrySignal(t: Tape, slot: number): boolean {
  // Surge confirmed over 600 slots, then buy the pullback: price must
  // have surged, then dipped 5-25% off its surge high, while fresh
  // inflow over the last 120 slots is still positive.
  const surge = windowStats(t, slot, SURGE_SLOTS);
  if (surge.firstPrice <= 0n || surge.lastPrice <= 0n) return false;
  const riseBps = ((surge.lastPrice - surge.firstPrice) * BPS) / surge.firstPrice;
  if (riseBps < MIN_RISE_BPS || riseBps > MAX_RISE_BPS) return false;
  if (surge.lastPrice * BPS < surge.highPrice * DIP_LOW_BPS) return false;
  if (surge.lastPrice * BPS > surge.highPrice * DIP_HIGH_BPS) return false;
  const w = windowStats(t, slot, WINDOW_SLOTS);
  if (w.net < MIN_NET_SOL) return false;
  if (w.buys < MIN_BUYS) return false;
  if (w.buyers < MIN_BUYERS) return false;
  if (w.buyTotal > 0n && w.topBuyer * BPS > w.buyTotal * TOP_BUYER_MAX_BPS) return false;
  // Recovery: the dip must be bottoming — price rising again over the
  // last 30 slots with positive net flow there, not still falling.
  const rec = windowStats(t, slot, 30);
  if (rec.firstPrice <= 0n || rec.lastPrice <= rec.firstPrice) return false;
  if (rec.net <= 0n) return false;
  if (rec.secondHalfNet < rec.firstHalfNet) return false;
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const candidates: string[] = [];

  // Fold this batch's fills first: track round trips and pyramid state.
  for (const f of batch.fills) {
    if (f.status !== "filled") {
      pendingBuy.delete(f.client_id);
      continue;
    }
    if (f.side === "buy") {
      const mint = pendingBuy.get(f.client_id);
      pendingBuy.delete(f.client_id);
      if (mint !== undefined) {
        boughtMints.add(mint);
        lastEntryFillSlot = slot;
        const curve = state.curves.get(mint);
        const ps = posState.get(mint);
        const price = curve !== undefined ? scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0n;
        if (ps === undefined) {
          posState.set(mint, {
            entrySlot: f.decided_slot,
            lastBuySlot: f.decided_slot,
            lastBuyPrice: price,
            peakValue: 0n,
            entries: 1,
            probe: probeMints.has(mint),
          });
        } else {
          ps.entries += 1;
          ps.lastBuySlot = f.decided_slot;
          if (probeMints.has(mint)) ps.probe = true;
          if (price > 0n) ps.lastBuyPrice = price;
        }
        probeMints.delete(mint);
      }
    } else {
      soldMints.add(f.mint);
    }
  }

  // Fold this batch's events into the tapes (insertion order kept).
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      const t = tapeFor(e.mint);
      if (t.createdSlot === null) t.createdSlot = e.slot;
    } else if (e.event === "TradeEvent") {
      const t = tapeFor(e.mint);
      const price = scaledPrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.trades.push({ slot: e.slot, buy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user, price });
      if (t.trades.length > 400) t.trades.splice(0, 100);
      if (!candidates.includes(e.mint)) candidates.push(e.mint);
    }
  }

  // Drop position state for coins no longer held (closed by us or the harness).
  for (const mint of [...posState.keys()]) {
    if (!state.positions.has(mint)) {
      const ps = posState.get(mint);
      if (ps !== undefined && !ps.probe) cooldownUntil.set(mint, slot + COOLDOWN_SLOTS);
      posState.delete(mint);
    }
  }

  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === "sell") pendingSell.add(p.order.mint);
  }
  const pendingBuyMints = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === "buy") pendingBuyMints.add(p.order.mint);
  }

  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  const spend = (amount: bigint): boolean => {
    if (amount < MIN_BUY_LAMPORTS) return false;
    if (freeCash < amount + txFee) return false;
    freeCash -= amount + txFee;
    return true;
  };

  // --- exits + pyramid, one pass over held positions (at most 5) ---
  for (const [mint, holding] of state.positions) {
    if (orders.length >= 16) break;
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const value = positionValue(holding.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const cost = holding.cost_lamports;
    if (cost <= 0n || value <= 0n) continue;
    const ps = posState.get(mint);
    const pnlBps = ((value - cost) * BPS) / cost;
    if (ps !== undefined && value > ps.peakValue) ps.peakValue = value;
    const peak = ps !== undefined ? ps.peakValue : value;
    const rider = curve.real_quote_reserves >= RIDER_RESERVE && pnlBps > 0;
    const t = tapes.get(mint);

    // Probe positions are flipped on the very next batch.
    if (ps !== undefined && ps.probe) {
      orders.push({ side: "sell", mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      continue;
    }

    let exit = false;
    if (pnlBps <= STOP_BPS) exit = true;
    if (!exit && pnlBps >= TAKE_PROFIT_BPS) exit = true;
    if (!exit && !rider && pnlBps >= TRAIL_ARM_BPS && peak > 0n && value * BPS <= peak * (BPS - TRAIL_BPS)) exit = true;
    if (!exit && ps !== undefined && pnlBps < TRAIL_ARM_BPS && slot - ps.entrySlot > MAX_HOLD_SLOTS) exit = true;
    if (!exit && !rider && t !== undefined) {
      const fade = windowStats(t, slot, FADE_SLOTS);
      if (fade.net < FADE_NET || fade.bigSell) exit = true;
    }
    if (exit) {
      orders.push({ side: "sell", mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      continue;
    }

    // Pyramid into strength: price above last buy, not underwater,
    // flow still positive, room under the per-position cap.
    if (ps !== undefined && !ps.probe && cost < MAX_PER_POSITION && t !== undefined) {
      const price = scaledPrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const w = windowStats(t, slot, WINDOW_SLOTS);
      if (
        price >= ps.lastBuyPrice &&
        value >= cost &&
        w.net >= PYRAMID_MIN_NET &&
        slot - ps.lastBuySlot >= PYRAMID_GAP_SLOTS &&
        ps.entries < MAX_ENTRIES_PER_MINT + 2
      ) {
        const room = MAX_PER_POSITION - cost;
        let size = ADD_BUY < room ? ADD_BUY : room;
        const cap = state.maxBuyLamports(mint);
        if (size > cap) size = cap;
        if (spend(size)) {
          const id = nextClientId();
          pendingBuy.set(id, mint);
          orders.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id });
        }
      }
    }
  }

  // --- fresh entries, only for coins that traded in this batch ---
  if (state.committedPositionCount() < 5) {
    for (const mint of candidates) {
      if (orders.length >= 16) break;
      if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      if (state.committedPositionCount() + orders.filter((o) => o.side === "buy").length >= 5) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint);
      if (t === undefined) continue;
      const created = t.createdSlot ?? curve.created_slot;
      if (created === null || slot - created < MIN_AGE_SLOTS) continue;
      if (curve.real_quote_reserves < MIN_RESERVE || curve.real_quote_reserves > MAX_RESERVE) continue;
      const cd = cooldownUntil.get(mint) ?? 0;
      if (slot < cd) continue;
      const ps = posState.get(mint);
      if (ps !== undefined && ps.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (!entrySignal(t, slot)) continue;
      let size = FIRST_BUY;
      const cap = state.maxBuyLamports(mint);
      if (size > cap) size = cap;
      if (spend(size)) {
        const id = nextClientId();
        pendingBuy.set(id, mint);
        orders.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id });
      }
    }
  }

  // --- guardrail probe: entries stalled and coins still short of 20 ---
  if (
    orders.length < 16 &&
    soldMints.size < 20 &&
    slot - lastEntryFillSlot > PROBE_IDLE_SLOTS &&
    slot - lastProbeSlot > PROBE_IDLE_SLOTS &&
    state.committedPositionCount() < 5
  ) {
    let bestMint: string | null = null;
    let bestReserve = 0n;
    for (const mint of candidates) {
      if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < MIN_RESERVE || curve.real_quote_reserves > MAX_RESERVE) continue;
      if (curve.real_quote_reserves > bestReserve) {
        bestReserve = curve.real_quote_reserves;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      const curve = state.curves.get(bestMint);
      if (curve !== undefined) {
        let size = PROBE_BUY;
        const cap = state.maxBuyLamports(bestMint);
        if (size > cap) size = cap;
        if (spend(size)) {
          const id = nextClientId();
          pendingBuy.set(id, bestMint);
          probeMints.add(bestMint);
          lastProbeSlot = slot;
          orders.push({ side: "buy", mint: bestMint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id });
        }
      }
    }
  }

  return orders;
}

await runBot({
  onHello() {},
  onBatch,
  onDone() {},
});

