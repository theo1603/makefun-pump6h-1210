// Pump.fun 6h paper sprint bot.
//
// Idea: chasing fresh bonding-curve bursts mostly buys the local top (the
// fill lands two slots after the signal) and curve fees punish frequent
// trading, so this bot trades rarely and only on established, liquid curves:
// heavy recent activity from many distinct buyers, buy-volume dominance, and
// a price still near its peak, on a curve with 35-65 SOL of real reserve to
// exit into. Sizing stays under the harness per-order cap with a tight
// slippage limit, and mechanical exits do the rest: a hard stop, a trailing
// stop once a position has run, a momentum-reversal exit, and time exits so
// capital never sits in a dead coin. Tiny filler positions keep the
// distinct-mints guardrail on pace when selective entries are scarce.
// Fully deterministic: no clock, no randomness, no environment.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry parameters -------------------------------------------------------
const WINDOW_SLOTS = 750; // ~5 minutes of chain time looked back for momentum
const MIN_WINDOW_TRADES = 35; // the coin must be genuinely active, not one wallet painting flow
const MIN_DISTINCT_BUYERS = 10;
const MIN_BUY_SHARE = 0.7; // buy volume / total volume in the window
const MIN_PEAK_FRACTION = 0.88; // price still near its high: trend intact, not a falling knife
const MAX_PRICE_RISE = 1.5; // ... but not already parabolic in the window (late entry)
const MIN_REAL_RESERVE_SOL = 35; // enough liquidity to exit; also makes the 1% order cap meaningful
const MAX_REAL_RESERVE_SOL = 65; // late-stage curves near completion have little headroom left
const MAX_POSITION_SOL = 0.9;
// Guardrail pacing: the competition wants round trips on at least 20 distinct
// mints. Main entries are deliberately selective, so if the pace of distinct
// mints held falls behind, tiny filler positions on liquid active coins keep
// the guardrail safely met without risking real size on weak signals.
const FILLER_TARGET_MINTS = 24;
const FILLER_PACE_SLOTS = 3500; // one distinct mint per this many slots of pace
const FILLER_SIZE_SOL = 0.012;
const FILLER_MIN_RESERVE_SOL = 10;
const FILLER_MIN_WINDOW_TRADES = 10;
const MIN_POSITION_SOL = 0.05;
const MAX_BUYS_PER_MINT = 1;
const REBUY_COOLDOWN_SLOTS = 6000;
const BUY_SLIPPAGE_BPS = 300; // tight: refuse to chase a price that ran away during latency

// ---- exit parameters --------------------------------------------------------
const STOP_LOSS = 0.86; // estimated value / cost at or below this: sell
const TRAIL_ARM = 1.35; // trailing stop arms once value/cost has reached this
const TRAIL_KEEP = 0.8; // sell when value falls to this fraction of its peak
const TAKE_PROFIT = 3.5; // bank a very large move outright
const SOFT_TIME_SLOTS = 1500; // leave if not clearly working
const SOFT_TIME_MIN_RATIO = 1.02;
const HARD_TIME_SLOTS = 6000; // leave regardless
const REVERSAL_SLOTS = 150;
const REVERSAL_SELL_MULT = 1.8; // recent sell volume this multiple of buy volume
const SELL_SLIPPAGE_BPS = 1500;

interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token, scaled
}

interface MintWatch {
  ticks: TradeTick[];
  buys: number; // times we have bought this mint
  lastExitSlot: number;
  entrySlot: number; // slot our current position was first seen held
  peakRatio: number; // best estimated value/cost seen for current position
  peakPrice: number; // highest trade price seen for this mint
}

const watches = new Map<string, MintWatch>();
let startSlot = -1;
const heldMints = new Set<string>(); // distinct mints ever held (guardrail pace)
let lastFillerSlot = -1_000_000;

function watch(mint: string): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { ticks: [], buys: 0, lastExitSlot: -1_000_000, entrySlot: -1, peakRatio: 0, peakPrice: 0 };
    watches.set(mint, w);
  }
  return w;
}

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  // Scale to keep the ratio in a comfortable float range.
  return (Number(vQuote) / Number(vToken)) * 1e6;
}

/** Estimated SOL proceeds of selling `tokens` into the curve, before curve fees. */
function sellEstimateSol(state: BotState, mint: string, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0) return 0;
  return (vq * t) / (vt + t) / LAMPORTS;
}

function prune(w: MintWatch, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let i = 0;
  while (i < w.ticks.length && w.ticks[i].slot < cutoff) i++;
  if (i > 0) w.ticks.splice(0, i);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const slot = batch.slot;
  if (startSlot < 0) startSlot = slot;
  for (const mint of state.positions.keys()) heldMints.add(mint);

  // Record this batch's trades into the rolling windows; remember which mints
  // traded so entry checks only run where something just happened.
  const traded = new Set<string>();
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const w = watch(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (price > w.peakPrice) w.peakPrice = price;
    w.ticks.push({
      slot: e.slot,
      buy: e.is_buy,
      sol: Number(BigInt(e.sol_amount)) / LAMPORTS,
      user: e.user,
      price,
    });
    traded.add(e.mint);
  }

  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    else pendingBuy.add(p.order.mint);
  }

  // ---- exits first: freeing a slot matters more than a new entry ----------
  for (const [mint, pos] of state.positions) {
    const w = watch(mint);
    if (w.entrySlot < 0) {
      w.entrySlot = slot;
      w.peakRatio = 0;
    }
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const costSol = Number(pos.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    // Net of an assumed ~1.25% curve fee on the way out.
    const ratio = (sellEstimateSol(state, mint, pos.token_amount) * 0.9875) / costSol;
    if (ratio > w.peakRatio) w.peakRatio = ratio;
    const held = slot - w.entrySlot;

    let sell = false;
    if (ratio <= STOP_LOSS) sell = true;
    else if (ratio >= TAKE_PROFIT) sell = true;
    else if (w.peakRatio >= TRAIL_ARM && ratio <= w.peakRatio * TRAIL_KEEP) sell = true;
    else if (held >= HARD_TIME_SLOTS) sell = true;
    else if (held >= SOFT_TIME_SLOTS && ratio < SOFT_TIME_MIN_RATIO) sell = true;
    else if (ratio < 1.1) {
      // Momentum reversal: recent flow has flipped hard to the sell side.
      let buyVol = 0;
      let sellVol = 0;
      for (let i = w.ticks.length - 1; i >= 0; i--) {
        const t = w.ticks[i];
        if (t.slot < slot - REVERSAL_SLOTS) break;
        if (t.buy) buyVol += t.sol;
        else sellVol += t.sol;
      }
      if (sellVol > 0.2 && sellVol >= buyVol * REVERSAL_SELL_MULT) sell = true;
    }

    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      w.lastExitSlot = slot;
      w.entrySlot = -1;
      w.peakRatio = 0;
    }
  }

  // Positions that vanished (completed / flattened) reset their bookkeeping.
  for (const [mint, w] of watches) {
    if (w.entrySlot >= 0 && !state.positions.has(mint) && !pendingBuy.has(mint)) {
      w.entrySlot = -1;
      w.peakRatio = 0;
      if (slot - w.lastExitSlot > REBUY_COOLDOWN_SLOTS) w.lastExitSlot = slot;
    }
  }

  // ---- entries -------------------------------------------------------------
  const maxOpen = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  // Sells sent this batch do not free a position slot until they fill, so
  // `committed` stays as the harness counts it.
  if (committed < maxOpen) {
    interface Candidate { mint: string; score: number; sizeSol: number }
    const candidates: Candidate[] = [];

    for (const mint of traded) {
      if (state.positions.has(mint) || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const w = watch(mint);
      if (w.buys >= MAX_BUYS_PER_MINT) continue;
      if (slot - w.lastExitSlot < REBUY_COOLDOWN_SLOTS) continue;

      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (realSol < MIN_REAL_RESERVE_SOL || realSol > MAX_REAL_RESERVE_SOL) continue;

      prune(w, slot);
      const ticks = w.ticks;
      if (ticks.length < MIN_WINDOW_TRADES) continue;

      let buyVol = 0;
      let sellVol = 0;
      const buyers = new Set<string>();
      for (const t of ticks) {
        if (t.buy) {
          buyVol += t.sol;
          buyers.add(t.user);
        } else {
          sellVol += t.sol;
        }
      }
      if (buyers.size < MIN_DISTINCT_BUYERS) continue;
      const total = buyVol + sellVol;
      if (total <= 0 || buyVol / total < MIN_BUY_SHARE) continue;

      const firstPrice = ticks[0].price;
      const lastPrice = ticks[ticks.length - 1].price;
      if (firstPrice <= 0 || lastPrice <= 0) continue;
      const rise = lastPrice / firstPrice - 1;
      if (rise > MAX_PRICE_RISE) continue;
      if (w.peakPrice <= 0 || lastPrice < w.peakPrice * MIN_PEAK_FRACTION) continue;

      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const sizeSol = Math.min(MAX_POSITION_SOL, capSol * 0.95);
      if (sizeSol < MIN_POSITION_SOL) continue;

      // Rank by breadth and flow strength, not raw rise (chasing the biggest
      // spike is how you buy the top).
      const score = buyers.size * (buyVol / total) * Math.min(ticks.length, 80);
      candidates.push({ mint, score, sizeSol });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let freeCash = state.freeCashLamports();
    for (const c of candidates) {
      if (committed >= maxOpen) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const lamports = BigInt(Math.floor(c.sizeSol * LAMPORTS));
      if (lamports <= 0n || lamports + state.txFeeLamports() > freeCash) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: lamports,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      watch(c.mint).buys += 1;
      freeCash -= lamports + state.txFeeLamports();
      committed += 1;
    }
  }

  // ---- guardrail filler ------------------------------------------------------
  const elapsed = slot - startSlot;
  const paceNeeded = Math.min(FILLER_TARGET_MINTS, Math.floor(elapsed / FILLER_PACE_SLOTS));
  if (
    heldMints.size < paceNeeded &&
    slot - lastFillerSlot >= 2000 &&
    state.committedPositionCount() < maxOpen &&
    orders.length < state.hello.caps.max_orders_per_batch
  ) {
    let bestMint: string | null = null;
    let bestTrades = -1;
    for (const mint of traded) {
      if (heldMints.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (Number(curve.real_quote_reserves) / LAMPORTS < FILLER_MIN_RESERVE_SOL) continue;
      const w = watch(mint);
      if (w.buys >= MAX_BUYS_PER_MINT) continue;
      prune(w, slot);
      if (w.ticks.length < FILLER_MIN_WINDOW_TRADES) continue;
      if (w.ticks.length > bestTrades) {
        bestTrades = w.ticks.length;
        bestMint = mint;
      }
    }
    if (bestMint !== null) {
      const lamports = BigInt(Math.floor(FILLER_SIZE_SOL * LAMPORTS));
      if (lamports + state.txFeeLamports() <= state.freeCashLamports()) {
        orders.push({
          side: 'buy',
          mint: bestMint,
          quote_lamports: lamports,
          max_slippage_bps: 1000,
        });
        watch(bestMint).buys += 1;
        lastFillerSlot = slot;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
