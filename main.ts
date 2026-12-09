// Pump.fun 6H Paper Sprint — hot-coin momentum sniper, V1.
// Strategy, from first principles on the dev dataset (1222 coins, 24h):
// most new coins spike hard in their first minutes and then retrace to ~flat.
// The edge is in buying EARLY (near the creation price) and selling into the
// spike — buying after the runup is already late: the fill lands 2 slots
// after the decision, on the spike's top, and the exit lands on the retrace.
// So we enter on the first sign of real buying (price +10% from creation,
// >= 2 buy trades, within ~5 min), then exit fast: take profit +25%,
// stop loss -10%, or a time exit after ~10 min. One entry per coin, tiny size
// (0.2 SOL), max 5 open positions, so a single bad coin cannot hurt the book.
// Fees are ~1.25% per side + 105k lamports per tx, so the round trip needs
// roughly +3% just to break even; the +25% / -10% exits clear that with room.
// Everything is integer bigint math (no floats, no clock, no randomness), so
// two runs on the same data produce byte-identical action logs.

import { runBot } from "./vendor/makefun-bot.ts";
import type { Batch, BotState } from "./vendor/makefun-bot.ts";

// --- Tunables (chosen from the dev-window offline study, middle values) ---
const BUY_SIZE_LAMPORTS = 200_000_000n; // 0.2 SOL per coin
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL: round-trip guardrail floor
const RUNUP_BPS = 1000n; // +10% from creation price: enter EARLY, before the spike peaks
const MIN_BUYS = 2; // at least 2 buy trades since creation: someone is buying
const MAX_WAIT_SLOTS = 1400; // only enter within ~5 min of creation
const TAKE_PROFIT_BPS = 2500n; // +25% vs entry fill price
const STOP_LOSS_BPS = 1000n; // -10% vs entry fill price
const TIMEOUT_SLOTS = 2800; // ~10 min, then exit at market
const MAX_SLIPPAGE_BPS = 500; // 5% on entries: a buy that ran away is skipped
const SELL_SLIPPAGE_BPS = 2000; // 20% on exits: a stop must execute, not bleed
const BPS = 10_000n;

interface CoinState {
  mint: string;
  createdSlot: number;
  // Creation price as a rational (virtual quote / virtual token), bigints.
  p0q: bigint;
  p0t: bigint;
  buys: number;
  entered: boolean; // a buy order was sent (or filled) for this coin
  buyPending: boolean;
}

interface PositionState {
  mint: string;
  // Entry fill price as a rational (quote lamports spent / tokens received).
  entryQ: bigint;
  entryT: bigint;
  entrySlot: number;
  sellPending: boolean;
}

const coins = new Map<string, CoinState>();
const positions = new Map<string, PositionState>();

// priceNow >= priceBase * (10000 + bps) / 10000, all bigint, no floats.
function atLeast(priceQ: bigint, priceT: bigint, baseQ: bigint, baseT: bigint, bps: bigint): boolean {
  return priceQ * baseT * BPS >= baseQ * priceT * (BPS + bps);
}

// priceNow <= priceBase * (10000 - bps) / 10000.
function atMost(priceQ: bigint, priceT: bigint, baseQ: bigint, baseT: bigint, bps: bigint): boolean {
  return priceQ * baseT * BPS <= baseQ * priceT * (BPS - bps);
}

function curvePrice(state: BotState, mint: string): { q: bigint; t: bigint } | null {
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  if (c.virtual_token_reserves <= 0n || c.virtual_quote_reserves < 0n) return null;
  return { q: c.virtual_quote_reserves, t: c.virtual_token_reserves };
}

// Fold this batch's fills into position state: a buy fill opens the position
// (entry price from what we actually paid), a sell fill or a harness close
// (complete / flatten / writeoff) removes it. A failed or rejected buy frees
// the coin for a later retry while it is still inside its entry window.
function applyFills(state: BotState, batch: Batch): void {
  for (const f of batch.fills) {
    if (f.client_id.startsWith("_")) {
      // Harness close of one of our positions.
      positions.delete(f.mint);
      continue;
    }
    if (f.side === "buy") {
      const coin = coins.get(f.mint);
      if (coin !== undefined) coin.buyPending = false;
      if (f.status === "filled") {
        positions.set(f.mint, {
          mint: f.mint,
          entryQ: BigInt(f.quote_lamports),
          entryT: BigInt(f.token_amount),
          entrySlot: f.slot,
          sellPending: false,
        });
        if (coin !== undefined) coin.entered = true;
      } else if (coin !== undefined) {
        // Failed / rejected buy: do NOT chase. The price already ran away
        // from the decision point; re-entering next batch means buying the
        // top. The coin had its chance; hundreds of others will come.
        coin.entered = true;
      }
      // failed / rejected: coin stays a candidate, buyPending cleared above.
    } else {
      const pos = positions.get(f.mint);
      if (pos !== undefined) pos.sellPending = false;
      if (f.status === "filled" || f.status === "failed") {
        // A filled sell closes the position; a failed sell leaves the tokens
        // in our account, so keep the position and retry next batch.
        if (f.status === "filled") positions.delete(f.mint);
      }
      // rejected sell: keep the position, retry next batch.
    }
  }
}

async function onBatch(state: BotState, batch: Batch) {
  applyFills(state, batch);

  // Track creates and buy flow from this batch's events, in chain order.
  for (const e of batch.events) {
    if (e.event === "CreateEvent") {
      if (!coins.has(e.mint) && !positions.has(e.mint)) {
        coins.set(e.mint, {
          mint: e.mint,
          createdSlot: e.slot,
          p0q: BigInt(e.virtual_quote_reserves),
          p0t: BigInt(e.virtual_token_reserves),
          buys: 0,
          entered: false,
          buyPending: false,
        });
      }
    } else if (e.event === "TradeEvent") {
      const coin = coins.get(e.mint);
      if (coin !== undefined && e.is_buy) coin.buys += 1;
    } else if (e.event === "CompleteEvent") {
      coins.delete(e.mint);
    }
  }

  // Prune stale candidates (past the entry window, never entered).
  for (const [mint, coin] of coins) {
    if (!coin.entered && state.slot - coin.createdSlot > MAX_WAIT_SLOTS) {
      coins.delete(mint);
    }
  }

  const orders: Array<{
    side: "buy" | "sell";
    mint: string;
    quote_lamports?: bigint;
    token_amount?: bigint;
    max_slippage_bps: number;
  }> = [];

  // --- Exits first: never hold a position past its rules. ---
  for (const pos of positions.values()) {
    if (pos.sellPending) continue;
    const price = curvePrice(state, pos.mint);
    if (price === null) continue;
    const holding = state.positions.get(pos.mint);
    if (holding === undefined || holding.token_amount <= 0n) {
      positions.delete(pos.mint);
      continue;
    }
    const takeProfit = atLeast(price.q, price.t, pos.entryQ, pos.entryT, TAKE_PROFIT_BPS);
    const stopLoss = atMost(price.q, price.t, pos.entryQ, pos.entryT, STOP_LOSS_BPS);
    const timedOut = state.slot - pos.entrySlot >= TIMEOUT_SLOTS;
    if (takeProfit || stopLoss || timedOut) {
      orders.push({
        side: "sell",
        mint: pos.mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      pos.sellPending = true;
    }
  }

  // --- Entries: hot coins only, while a position slot and cash are free. ---
  const txFee = state.txFeeLamports();
  for (const coin of coins.values()) {
    if (orders.length >= 14) break; // leave headroom under the 16-order cap
    if (coin.entered || coin.buyPending) continue;
    if (state.slot - coin.createdSlot > MAX_WAIT_SLOTS) continue;
    if (coin.buys < MIN_BUYS) continue;
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
    const price = curvePrice(state, coin.mint);
    if (price === null) continue;
    if (!atLeast(price.q, price.t, coin.p0q, coin.p0t, RUNUP_BPS)) continue;
    const cap = state.maxBuyLamports(coin.mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const size = BUY_SIZE_LAMPORTS < cap ? BUY_SIZE_LAMPORTS : cap;
    if (state.freeCashLamports() < size + txFee) continue;
    orders.push({
      side: "buy",
      mint: coin.mint,
      quote_lamports: size,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    coin.buyPending = true;
    coin.entered = true; // one entry attempt per coin; a rejected fill is not chased
  }

  return orders;
}

await runBot({ onBatch });
console.error("pumpfun-6h sniper run finished");
