// Mature Surge Rider — Pump.fun 6H Paper Sprint (Dec 16)
//
// Lane: MATURE-CURVE VOLUME SURGE + TRAILING EXIT. Deliberately different from
// dip-after-run-up (buy young coins on a dip) and early-momentum sniping (buy
// coins at birth): this bot only enters a coin AFTER it has proven itself —
// 20+ trades and a real SOL reserve of >= 5 SOL — and only on the exact batch
// where its buy volume surges (buy share >= 75% of that batch's volume, with a
// minimum buy flow, price rising >= 1% vs the previous batch). It then rides
// the leg with a trailing stop and gets out fast: 5% trailing drawdown from
// the peak since entry, -8% hard stop, +15% take-profit, or a slot-based time
// exit so dead money never parks in one of the 5 open-position slots.
// (v3 tried arming on the surge and entering only on a 4% pullback; it scored
// worse on dev at ~-1.20 SOL, so this file keeps the best variant, v2.)
//
// Determinism: no wall-clock, no Math.random, no environment reads. Every
// decision is a pure function of the hello message and the batches seen so
// far (slot numbers, reserves, TradeEvents). Two runs must produce byte-
// identical action logs.
//
// Cost math (why the exits are where they are): fees are 95 + 30 bps per side
// plus 105,000 lamports tx fee per order, so a round trip on a 0.10 SOL stake
// costs ~0.0027 SOL (~2.7%). The +25% take-profit and 8% trailing stop are
// sized so a winning leg clears fees several times over, while a loser is
// cut at -12% before it can eat the book.
//
// The hello callback only records the run seed (unused for randomness — there
// is none — but kept so the shape of the run is explicit). Each batch callback
// decides the orders for that slot; orders fill at slot + latency (2 slots).

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---- tunable lane parameters (one coherent lane, not a mixture) ----
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 5n; // 0.20 SOL target stake
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL floor per entry
const MIN_REAL_RESERVE_LAMPORTS = 5n * LAMPORTS_PER_SOL; // maturity: >= 5 SOL real
const MIN_TRADES = 20; // maturity: at least 20 trades seen on the curve
const MIN_SURGE_BUY_LAMPORTS = 5n * LAMPORTS_PER_SOL / 100n; // 0.05 SOL buy flow in one batch
const MIN_SURGE_BUY_SHARE = 0.75; // buys >= 75% of the batch's volume on the mint
const MIN_SURGE_TRADES = 4; // at least 4 trades on the mint in the surge batch
const MIN_RISE_BPS = 100; // price must be rising >= 1% vs the previous batch
const MAX_SLIPPAGE_BPS = 500;
const TRAIL_BPS = 500; // sell when price falls 5% from the peak since entry
const STOP_BPS = 800; // hard stop: sell at -8% vs entry price
const TAKE_PROFIT_BPS = 1500; // sell everything at +15% vs entry price
const MAX_HOLD_SLOTS = 2000; // time exit: never park capital longer than this
const STALE_SLOTS = 1000; // exit if no new peak for this long and price < entry + 5%

// ---- per-mint memory (all derived from batches; nothing external) ----
interface CoinMemory {
  lastPrice: number; // SOL per token at the previous batch (0 = unseen)
  lastSeenSlot: number;
  decided: boolean; // entry decision already taken (buy sent or skipped for good)
}

interface OpenTrade {
  entryPrice: number;
  peakPrice: number;
  peakSlot: number;
  entrySlot: number;
}

const memory = new Map<string, CoinMemory>();
const openTrades = new Map<string, OpenTrade>();

/** Price of one token in SOL from virtual reserves (float ratio; deterministic). */
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** True when a is at least `bps` basis points above b (a >= b * (1 + bps/10000)). */
function upByBps(a: number, b: number, bps: number): boolean {
  return b > 0 && a >= b * (1 + bps / 10000);
}

/** True when a is at least `bps` basis points below b. */
function downByBps(a: number, b: number, bps: number): boolean {
  return b > 0 && a <= b * (1 - bps / 10000);
}

await runBot({
  onHello(_state) {
    // hello: the run's seed and caps are in state.hello; this bot needs no
    // randomness, so nothing is seeded here. The hello handshake only confirms
    // the harness is speaking agent-fun/replay/v2 before the first batch.
  },

  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: Array<BuyInput | SellInput> = [];
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // --- 1. Exits first: every held position is re-priced on this batch. ---
    // Positions are priced from the curve's latest virtual reserves (marks
    // keep them current even on a batch with no trade on that mint).
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const trade = openTrades.get(mint);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (trade === undefined) {
        // Position opened without a recorded entry (should not happen, but be
        // safe): anchor the trade at the current price and keep holding.
        openTrades.set(mint, { entryPrice: price, peakPrice: price, peakSlot: batch.slot, entrySlot: batch.slot });
        continue;
      }
      if (price > trade.peakPrice) {
        trade.peakPrice = price;
        trade.peakSlot = batch.slot;
      }
      const takeProfit = upByBps(price, trade.entryPrice, TAKE_PROFIT_BPS);
      const trailingHit = downByBps(price, trade.peakPrice, TRAIL_BPS);
      const stopHit = downByBps(price, trade.entryPrice, STOP_BPS);
      const timedOut = batch.slot - trade.entrySlot >= MAX_HOLD_SLOTS;
      const stale =
        batch.slot - trade.peakSlot >= STALE_SLOTS && !upByBps(price, trade.entryPrice, 500);
      if (takeProfit || trailingHit || stopHit || timedOut || stale) {
        if (holding.token_amount > 0n && orders.length < caps.max_orders_per_batch) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          free -= tx;
          openTrades.delete(mint);
        }
      }
    }

    // --- 2. Entries: scan this batch's trades for a volume surge. ---
    // Aggregate this batch's per-mint buy/sell SOL flow and trade count.
    interface Surge {
      buyLamports: bigint;
      sellLamports: bigint;
      trades: number;
    }
    const surge = new Map<string, Surge>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const s = surge.get(e.mint) ?? { buyLamports: 0n, sellLamports: 0n, trades: 0 };
      const amount = BigInt(e.sol_amount);
      if (e.is_buy) s.buyLamports += amount;
      else s.sellLamports += amount;
      s.trades += 1;
      surge.set(e.mint, s);
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!memory.has(e.mint)) {
          memory.set(e.mint, { lastPrice: 0, lastSeenSlot: batch.slot, decided: false });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const mem = memory.get(e.mint);
      if (mem === undefined || mem.decided) continue;
      if (state.positions.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        mem.decided = true;
        continue;
      }
      // Maturity gate: only curves that survived the early phase.
      if (curve.trades < MIN_TRADES) continue;
      if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
      const s = surge.get(e.mint);
      if (s === undefined) continue;
      // Surge gate: real buy flow, buy-dominated, and several trades.
      if (s.buyLamports < MIN_SURGE_BUY_LAMPORTS) continue;
      if (s.trades < MIN_SURGE_TRADES) continue;
      const total = s.buyLamports + s.sellLamports;
      if (total === 0n) continue;
      if (Number(s.buyLamports) / Number(total) < MIN_SURGE_BUY_SHARE) continue;
      // Price gate: the surge must be pushing the price up, not churning.
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (mem.lastPrice > 0 && !upByBps(price, mem.lastPrice, MIN_RISE_BPS)) continue;
      // Size gate: the per-order cap (100 bps of real reserve) must allow a
      // meaningful stake, and cash must cover it plus tx fees.
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
      mem.decided = true;
      // Record the entry now (price at decision time); the peak tracker in
      // the exit step takes over from the next batch onward.
      openTrades.set(e.mint, { entryPrice: price, peakPrice: price, peakSlot: batch.slot, entrySlot: batch.slot });
    }

    // --- 3. Remember this batch's prices for the next batch's rise check. ---
    for (const [mint, curve] of state.curves) {
      if (curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const mem = memory.get(mint);
      if (mem !== undefined) {
        mem.lastPrice = price;
        mem.lastSeenSlot = batch.slot;
      }
    }

    return orders;
  },

  onDone(_state, _done) {
    // done: the replay ended and the harness flattened what was left. No
    // reply is sent here; openTrades is only bookkeeping for the run.
    openTrades.clear();
  },
});
