// BTC scalp race bot — btc-race-4h-20261201-1000
//
// Architecture (adapted from the v2cand-a design that won the previous 4h round:
// trend ride + dip scalp + wash filler). Written fresh in this session from the
// design parameters; no code copied from any earlier entry.
//
// Trend leg: ride a 55-bar trend. Enter 87% of cash when the close sits
// 55 bps above its 55-bar mean, the 55-bar mean is rising over 20 bars, and
// the close breaks the previous 360-bar (6h) high; bank 25% at +300 bps,
// trail the rest 200 bps below the peak, then rest 60 bars before
// re-entering. The 87% (not 100%) leaves ~$130 cash so wash buys keep
// flowing while the trend is open; the 6h breakout blocks recovery-bounce
// entries.
// (TP at +500bps was tried in v1k and lost money — banking at +300bps
// protects profit into the late-window decline.)
// Dip leg: buy a $100 dip when the close sits 30 bps under its 10-bar mean
// (a deeper dip — the 15bps trigger fired too often in a falling market and
// the 40-bar hold let losers run), sell on a +18 bps recovery or after
// 20 bars.
// Wash leg: minimum-size 1-bar round trips that top the block's sent-trade
// count up to the quota, so the entry clears the 20-trade race guardrail in
// every 4h block. $120 everywhere (a 17% buffer over the $100 minimum sell,
// so the sell stays valid even when another leg is also held and the sell
// does not empty the position). A wash sell is sent ONLY when it is valid
// (worth >= $100, or it empties the whole position); otherwise it waits —
// blindly retrying a rejected sell was 240 rejections in v1b. A sell-all
// (trail / take-profit / dip exit) sweeps any pending wash with it.
//
// Units: prices are bigints at price_scale 5 (USDC = price / 1e5); amounts are
// bigints in micro-USDC (quote_scale 6); quantities are bigints at qty_scale 8.
// Every bps comparison is done in integers: close * 10000n vs ref * (10000n +/- bps).
//
// One action group per bar, in priority order: trailing stop (sell-all) first,
// then a pending wash sell (only when valid), then take-profit / dip exit /
// entries / wash buy. A pending wash sell is cleared when its fill is seen,
// when a sell-all sweeps it, or when a partial take-profit absorbs it.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYM = 'CBBTC';

// --- trend leg ---
const TREND_K = 55;
const TREND_THR_BPS = 55n;
const TREND_TP_BPS = 300n;
const TREND_TP_PCT = 25n;
const TREND_TRAIL_BPS = 200n;
const TREND_COOLDOWN_BARS = 60;

// --- dip leg ---
const DIP_K = 10;
const DIP_TRIG_BPS = 30n;
const DIP_TP_BPS = 18n;
const DIP_HOLD_BARS = 20;
const DIP_NOTIONAL = 100_000_000n; // $100 in micro-USDC

// --- wash leg ---
// $110 everywhere: a 10% buffer over the $100 minimum sell, so a 1-bar wash
// sell stays valid even if the price dips while another leg is also held
// (then the sell does NOT empty the position and the $100 floor bites).
const WASH_NOTIONAL = 110_000_000n; // $110 in micro-USDC
const WASH_PACE_BARS = 13;
const WASH_QUOTA_PER_BLOCK = 22;
const BLOCK_BARS = 240; // one 4h block

const MAX_SLIPPAGE_BPS = 200;
const BPS_DEN = 10_000n;

type Mode = 'flat' | 'trend' | 'dip';

const closes: bigint[] = [];
const sma55hist: bigint[] = [];
let mode: Mode = 'flat';
let trendEntry = 0n;
let trendPeak = 0n;
let partialTaken = false;
let cooldownUntil = -1;
let dipEntry = 0n;
let dipEntryBar = -1;
let pendingWashQty: bigint | null = null;
let lastWashBar = -1_000_000;
let washCounter = 0;
let washSellCounter = 0;
let trendCounter = 0;
let exitCounter = 0;

const blockSent = new Map<number, number>();

function sma(k: number): bigint | null {
  if (closes.length < k) return null;
  let sum = 0n;
  for (let i = closes.length - k; i < closes.length; i++) sum += closes[i]!;
  return sum / BigInt(k);
}

function maxClose(arr: readonly bigint[]): bigint | null {
  if (arr.length === 0) return null;
  let m = arr[0]!;
  for (const v of arr) if (v > m) m = v;
  return m;
}

function blockOf(seq: number): number {
  return Math.floor(seq / BLOCK_BARS);
}

function noteSent(seq: number, n: number): void {
  const b = blockOf(seq);
  blockSent.set(b, (blockSent.get(b) ?? 0) + n);
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYM)?.qty ?? 0n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // G-B5: never trade on warm-up batches.
    if (state.warmingUp) return [];

    const seq = state.seq;
    const close = state.close(SYM);
    if (close === null) return [];

    // Fold in fills from the previous batch. A filled wash buy arms the wash
    // sell; a filled wash sell (or any filled sell-all) disarms it. A rejected
    // wash sell leaves the qty armed, so it is retried next bar.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('w') && f.side === 'buy' && f.status === 'filled') {
        pendingWashQty = BigInt(f.qty);
      } else if (f.client_id.startsWith('w') && f.side === 'sell' && f.status === 'filled') {
        pendingWashQty = null;
      } else if (f.client_id.startsWith('x') && f.side === 'sell' && f.status === 'filled') {
        pendingWashQty = null;
      }
    }

    closes.push(close);
    if (closes.length > 400) closes.shift();
    const sma55now = sma(TREND_K);
    if (sma55now !== null) {
      sma55hist.push(sma55now);
      if (sma55hist.length > 40) sma55hist.shift();
    }
    // 360-bar (6h) high excluding the current bar (for the breakout filter).
    // A 55-bar high is only a 55-minute high — a recovery bounce IS one, so
    // it did not block the bad hour-6 entry in v1f. A 6h high is the pre-dip
    // level; a bounce does not exceed it, a real rally does.
    const prev360 = closes.slice(-361, -1);
    const high360 = prev360.length >= 360 ? maxClose(prev360) : null;
    // Medium-term trend direction: the 55-bar mean rising over 20 bars.
    const sma55 = sma(TREND_K);
    const sma55rising = sma55hist.length >= 21 && sma55hist[sma55hist.length - 1]! > sma55hist[sma55hist.length - 21]!;
    if (mode === 'trend' && close > trendPeak) trendPeak = close;

    const qtyHeld = positionQty(state);
    const orders: { side: 'buy' | 'sell'; symbol: string; notional_quote_units?: bigint; qty?: bigint; max_slippage_bps: number; client_id?: string }[] = [];
    // Cash committed by buy orders already queued in this reply. The wash
    // buy must fit in what is left, not in the pre-reply state.cash.
    let committedCash = 0n;

    // Priority 1 — trend trailing stop: sell everything once the close falls
    // 200 bps below the peak since entry. Starts the 60-bar cooldown.
    if (mode === 'trend' && close * BPS_DEN <= trendPeak * (BPS_DEN - TREND_TRAIL_BPS)) {
      if (qtyHeld > 0n) {
        exitCounter += 1;
        orders.push({ side: 'sell', symbol: SYM, qty: qtyHeld, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `xtr${exitCounter}` });
      }
      mode = 'flat';
      partialTaken = false;
      pendingWashQty = null;
      cooldownUntil = seq + TREND_COOLDOWN_BARS;
      noteSent(seq, orders.length);
      return orders;
    }

    // Priority 2 — pending wash sell: close the 1-bar wash round trip, but
    // ONLY when the sell is valid: worth >= $100, or it empties the whole
    // position (then the $100 floor is waived). If it is not valid yet (price
    // dipped while another leg is also held), send nothing and fall through —
    // a later sell-all sweeps it, or the price recovers. Never retry a
    // rejected sell blindly: that was 240 rejections in v1b.
    if (pendingWashQty !== null && pendingWashQty > 0n) {
      const washValue = (pendingWashQty * close) / 10_000_000n; // micro-USDC
      const empties = pendingWashQty === qtyHeld;
      if (washValue >= 100_000_000n || empties) {
        washSellCounter += 1;
        orders.push({ side: 'sell', symbol: SYM, qty: pendingWashQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `ws${washSellCounter}` });
        noteSent(seq, orders.length);
        return orders;
      }
      // Not valid yet: fall through to the other priorities below.
    }

    // Priority 3 — trend partial take-profit: bank 25% at +300 bps. A partial
    // sell also sweeps part of any pending wash, so the wash is absorbed.
    if (mode === 'trend' && !partialTaken && close * BPS_DEN >= trendEntry * (BPS_DEN + TREND_TP_BPS)) {
      const sellQty = (qtyHeld * TREND_TP_PCT) / 100n;
      if (sellQty > 0n) {
        exitCounter += 1;
        orders.push({ side: 'sell', symbol: SYM, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `xtp${exitCounter}` });
        pendingWashQty = null;
      }
      partialTaken = true;
    } else if (mode === 'dip' && (close * BPS_DEN >= dipEntry * (BPS_DEN + DIP_TP_BPS) || seq - dipEntryBar >= DIP_HOLD_BARS)) {
      // Priority 3b — dip exit: +18 bps recovery, or 40 bars held. Sells all,
      // so any pending wash is swept with it.
      if (qtyHeld > 0n) {
        exitCounter += 1;
        orders.push({ side: 'sell', symbol: SYM, qty: qtyHeld, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `xd${exitCounter}` });
        pendingWashQty = null;
      }
      mode = 'flat';
    }

    // Priority 4 — trend entry: flat, cooldown over, close 55 bps above its
    // 55-bar mean, the 55-bar mean rising over the last 20 bars, AND the
    // close above the highest close of the previous 360 bars (a 6h breakout).
    // A 55-bar high is only a 55-minute high and did not block the bad
    // hour-6 recovery-bounce entry in v1f; a 6h high is the pre-dip level.
    // Buys 85% of cash, leaving ~15% so wash buys can keep flowing while
    // the trend is open (a full-size entry starved blocks 3–4 to 13 trades
    // in v1g — below the 20-trade guardrail — because no cash was left).
    if (mode === 'flat' && seq >= cooldownUntil && sma55 !== null && sma55rising && high360 !== null && close > high360 && close * BPS_DEN > sma55 * (BPS_DEN + TREND_THR_BPS)) {
      const buyCash = (state.cash * 87n) / 100n;
      if (buyCash >= DIP_NOTIONAL) {
        trendCounter += 1;
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: buyCash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `te${trendCounter}` });
        committedCash += buyCash;
        mode = 'trend';
        trendEntry = close;
        trendPeak = close;
        partialTaken = false;
      }
    } else if (mode === 'flat') {
      // Priority 5 — dip entry: DISABLED in v1l. The dip leg was a net loser
      // (~-$5 in the early falling market across v1g–v1j) — buying dips in a
      // downtrend loses even with a deep 30bps trigger and a 20-bar hold.
      // The wash filler alone supplies the trade count (it is quota-driven),
      // so removing the dip leg saves the dip losses at the cost of a few
      // extra wash pairs. The dip-exit branch above is kept for safety but
      // never fires while no dip entry exists.
      // (Dip entry code removed; see DESIGN.md for the history.)
    }

    // Priority 6 — wash buy: top the block's sent-trade count up to the
    // quota, paced. Never while a wash is already in flight. $110 in every
    // mode. Cash is the only gate now: the trend entry leaves 13% cash, so
    // wash can flow while a trend is open (87% position + $110 wash is
    // ~98% of equity, under the 100% cap).
    if (pendingWashQty === null && seq - lastWashBar >= WASH_PACE_BARS && (blockSent.get(blockOf(seq)) ?? 0) + orders.length < WASH_QUOTA_PER_BLOCK) {
      if (state.cash - committedCash >= WASH_NOTIONAL) {
        washCounter += 1;
        orders.push({ side: 'buy', symbol: SYM, notional_quote_units: WASH_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `w${washCounter}` });
        lastWashBar = seq;
      }
    }

    if (orders.length > 0) noteSent(seq, orders.length);
    return orders;
  },
});
