// Pump.fun 6H Paper Sprint bot.
//
// Idea: two earlier versions of this bot lost steadily -- chasing
// momentum bought the top from earlier buyers, and sniping brand-new
// coins bought mostly deaths. What both got wrong is entry price:
// on a bonding curve you are always trading against the flow that
// just moved the price. The remaining long-only edge is the reverse:
// coins that have already attracted a deep reserve (real demand,
// survived the first minutes) and then get sold down hard in a short
// window tend to bounce part of the way back once selling exhausts,
// because the curve price overshoots in both directions. So:
//
//   1. only established coins: large real reserve, not brand-new;
//   2. only after a sharp in-window drop, and only once buyers are
//      visibly returning (net inflow positive again, broad wallets);
//   3. modest size, a bounce-sized take-profit, a tight stop if the
//      drop resumes, and a short clock -- this is a bounce trade,
//      not an investment.
//
// Fees are ~1.25% a side, so the bounce must clear ~3% to pay;
// entries demand a drop several times that. Deterministic: no
// clock, no randomness, decisions depend only on batches received.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const WINDOW_SLOTS = 900; // drop lookback (~6 minutes of slots)
const FLOW_SLOTS = 200; // recent flow: are buyers returning?
const MIN_RESERVE_SOL = 12; // established: deep real reserve
const MAX_RESERVE_SOL = 260; // not yet at the migration end
const MIN_DROP = 0.16; // price down at least 16% across the window
const MAX_DROP = 0.75; // beyond this it is a death, not a dip
const MIN_NET_IN_SOL = 0.3; // recent net inflow, buyers returning
const MIN_BUYERS = 3; // distinct recent buyer wallets
const TARGET_POSITION_SOL = 0.2;
const TAKE_PROFIT = 0.18; // a bounce, banked at +18%
const TRAIL_ARM = 0.11; // once up 11%, trail the peak...
const TRAIL_GIVEBACK = 0.065; // ...exit on a 6.5% fall from that peak
const STOP_LOSS = -0.09; // drop resumed: out at -9%
const TIME_STOP_SLOTS = 1800; // ~12 minutes, then out regardless
const WINNER_TIME_STOP_SLOTS = 3600;
const REBUY_COOLDOWN_SLOTS = 6000;
const SLIPPAGE_BPS = 900;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // curve price right after this trade
}

interface CoinWatch {
  ticks: TradeTick[];
  firstPrice: number;
  lastPrice: number;
  lastSlot: number;
  createdSlot: number | null; // null when first seen through a trade
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  soldHalf: boolean;
}

const watch = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const lastExitSlot = new Map<string, number>();
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function observe(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      watch.set(ev.mint, {
        ticks: [],
        firstPrice: p,
        lastPrice: p,
        lastSlot: batch.slot,
        createdSlot: batch.slot,
      });
    } else if (ev.event === 'TradeEvent') {
      let w = watch.get(ev.mint);
      const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      if (!w) {
        w = { ticks: [], firstPrice: p, lastPrice: p, lastSlot: batch.slot, createdSlot: null };
        watch.set(ev.mint, w);
      }
      w.ticks.push({
        slot: batch.slot,
        buy: ev.is_buy,
        sol: Number(BigInt(ev.quote_amount)) / LAMPORTS,
        user: ev.user,
        price: p,
      });
      w.lastPrice = p;
      w.lastSlot = batch.slot;
    }
  }
  // Prune stale flow so the map stays bounded over a 6-hour window.
  for (const [mint, w] of watch) {
    while (w.ticks.length && w.ticks[0].slot < batch.slot - WINDOW_SLOTS) w.ticks.shift();
    if (!open.has(mint) && batch.slot - w.lastSlot > 4000) watch.delete(mint);
  }
}

interface Flow {
  netIn: number;
  buyers: number;
  sellShare: number;
  rise: number; // price change across the window itself
  accelerating: boolean; // second half of the window brought in more SOL
}

function flowOf(w: CoinWatch, nowSlot: number, window: number): Flow {
  let netIn = 0;
  let earlyNet = 0;
  let lateNet = 0;
  let buys = 0;
  let sells = 0;
  const buyers = new Set<string>();
  const midSlot = nowSlot - window / 2;
  let startPrice = w.lastPrice;
  for (const t of w.ticks) {
    if (t.slot < nowSlot - window) continue;
    if (startPrice === w.lastPrice) startPrice = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    netIn += signed;
    if (t.slot < midSlot) earlyNet += signed;
    else lateNet += signed;
    if (t.buy) {
      buys++;
      buyers.add(t.user);
    } else {
      sells++;
    }
  }
  const total = buys + sells;
  return {
    netIn,
    buyers: buyers.size,
    sellShare: total ? sells / total : 1,
    rise: startPrice > 0 ? w.lastPrice / startPrice - 1 : 0,
    accelerating: lateNet > earlyNet && lateNet > 0,
  };
}

function exits(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    const trade = open.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (!trade) {
      // Position we did not record (should not happen): adopt it now.
      open.set(mint, { entrySlot: batch.slot, entryPrice: price, peakPrice: price, soldHalf: false });
      continue;
    }
    if (price > trade.peakPrice) trade.peakPrice = price;
    const ret = trade.entryPrice > 0 ? price / trade.entryPrice - 1 : 0;
    const held = batch.slot - trade.entrySlot;
    const w = watch.get(mint);
    const flow = w ? flowOf(w, batch.slot, FLOW_SLOTS) : null;

    const flowDead = flow !== null && held > 300 && ret < 0.05 && flow.netIn < -2.0;
    const peakRet = trade.entryPrice > 0 ? trade.peakPrice / trade.entryPrice - 1 : 0;
    const trailedOut =
      peakRet >= TRAIL_ARM && price <= trade.peakPrice * (1 - TRAIL_GIVEBACK);
    const timeStop = ret > 0.2 ? WINNER_TIME_STOP_SLOTS : TIME_STOP_SLOTS;
    if (
      ret >= TAKE_PROFIT ||
      ret <= STOP_LOSS ||
      held >= timeStop ||
      flowDead ||
      trailedOut
    ) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
      });
      open.delete(mint);
      lastExitSlot.set(mint, batch.slot);
    }
  }
  // Forget trades whose position is gone (filled sells, completions).
  for (const mint of [...open.keys()]) {
    if (!state.positions.has(mint) && !state.pending.size) open.delete(mint);
  }
}

function entries(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const maxPositions = state.hello.caps.max_open_positions;
  const pendingBuys = [...open.keys()].filter((m) => !state.positions.has(m)).length;
  let slotsFree = maxPositions - state.positions.size - pendingBuys;
  if (slotsFree <= 0) return;

  interface Candidate {
    mint: string;
    score: number;
    reserveSol: number;
  }
  const candidates: Candidate[] = [];
  for (const [mint, w] of watch) {
    if (state.positions.has(mint) || open.has(mint)) continue;
    const exited = lastExitSlot.get(mint);
    if (exited !== undefined && batch.slot - exited < REBUY_COOLDOWN_SLOTS) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) continue;
    const drop = -flowOf(w, batch.slot, WINDOW_SLOTS).rise;
    if (drop < MIN_DROP || drop > MAX_DROP) continue;
    const flow = flowOf(w, batch.slot, FLOW_SLOTS);
    if (flow.netIn < MIN_NET_IN_SOL) continue; // buyers returning
    if (flow.buyers < MIN_BUYERS) continue;
    if (flow.sellShare > 0.45) continue;
    // Rank by depth of drop with returning flow behind it.
    const score = drop * 10 + flow.netIn / Math.sqrt(reserveSol);
    candidates.push({ mint, score, reserveSol });
  }
  candidates.sort((a, b) => b.score - a.score);

  let cash = Number(state.freeCashLamports()) / LAMPORTS;
  for (const c of candidates) {
    if (slotsFree <= 0) break;
    // The harness caps buys in one reply at 1% of real reserve.
    const capSol = c.reserveSol * (state.hello.caps.max_order_bps_of_real_reserve / 10_000);
    const sizeSol = Math.min(TARGET_POSITION_SOL, capSol * 0.92, cash * 0.25);
    if (sizeSol < 0.012) continue; // guardrail round trip needs >= 0.01 SOL
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    const w = watch.get(c.mint);
    open.set(c.mint, {
      entrySlot: batch.slot,
      entryPrice: w ? w.lastPrice : 0,
      peakPrice: w ? w.lastPrice : 0,
      soldHalf: false,
    });
    cash -= sizeSol;
    slotsFree--;
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    observe(batch);
    const orders: OrderInput[] = [];
    exits(state, batch, orders);
    entries(state, batch, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
