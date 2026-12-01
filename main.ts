// btcrace1800-bot: trend-following BTC (CBBTC/USDC) bot for
// make.fun btc-race-24h-20261201-1800.
//
// Strategy (written from scratch for this competition):
//   * EMA(10) vs EMA(90) on 1-minute closes, long only, one position.
//   * Enter (all cash) when the fast EMA crosses above the slow EMA,
//     the close is above the fast EMA, and the trailing 30-minute
//     return is at least +20 bps (momentum confirmation, so flat
//     chop does not trigger entries). One allowance: if the bot has
//     never traded yet and an uptrend is already established
//     (fast above slow, close above fast, momentum confirmed), enter
//     anyway, so a trend that formed while the EMAs were warming up
//     is not missed entirely.
//   * Exit the whole position when the fast EMA crosses back below
//     the slow EMA, or the close falls 1.00% below the peak since
//     entry (trailing stop), or 0.60% below the entry fill price
//     (hard stop). After an exit, wait 30 bars before re-entering.
//   * Deterministic: pure arithmetic on the closes the harness sends.
//     No clock, no environment, no randomness, no I/O outside the
//     protocol. Two runs on the same bars produce identical replies.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// Strategy parameters (chosen on the dev window; see README).
const FAST_LEN = 10;
const SLOW_LEN = 90;
const MOM_BARS = 30;
const MOM_MIN_BPS = 20; // trailing 30-min return needed to confirm an entry
const TRAIL_BPS = 100; // trailing stop: 1.00% below the peak since entry
const STOP_BPS = 60; // hard stop: 0.60% below the entry fill price
const COOLDOWN_BARS = 30; // bars to wait after an exit before re-entering
const MAX_SLIPPAGE_BPS = 200; // dev max 1-min move was ~52 bps; 200 is headroom

interface BotState {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  prevEmaFast: number | null;
  prevEmaSlow: number | null;
  barsSeen: number;
  entryPrice: number | null; // fill price of the current position (USDC)
  peakPrice: number | null; // highest close since entry (USDC)
  lastExitBar: number; // barsSeen index of the last observed exit
  everTraded: boolean;
  orderPending: boolean; // a buy/sell was sent and its fill not yet seen
}

const st: BotState = {
  closes: [],
  emaFast: null,
  emaSlow: null,
  prevEmaFast: null,
  prevEmaSlow: null,
  barsSeen: 0,
  entryPrice: null,
  peakPrice: null,
  lastExitBar: -1000000,
  everTraded: false,
  orderPending: false,
};

function priceScaleOf(state: BarsState): number {
  const sym = state.symbols.get(SYMBOL);
  return sym === undefined ? 5 : sym.price_scale;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];

    // Learn from this batch's fills first: a buy fill sets the entry
    // price; a sell fill (position now empty) marks the exit bar; a
    // rejected order clears the pending flag so the bot can retry
    // instead of waiting forever for a fill that will never come.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status === "rejected") st.orderPending = false;
      if (fill.status !== "filled") continue;
      if (fill.side === "buy") {
        st.entryPrice = Number(BigInt(fill.price)) / 10 ** priceScaleOf(state);
        st.peakPrice = st.entryPrice;
      }
    }
    const held = state.positions.get(SYMBOL);
    const qty = held === undefined ? 0n : held.qty;
    const inPosition = qty > 0n;
    if (!inPosition) {
      if (st.orderPending && st.entryPrice !== null) {
        // A sell we sent has filled: the position is gone.
        st.lastExitBar = st.barsSeen;
      }
      st.entryPrice = null;
      st.peakPrice = null;
      st.orderPending = false;
    } else if (st.orderPending) {
      // Our buy has filled: the position is now visible.
      st.orderPending = false;
    }

    // Update indicators on this bar's close, remembering the
    // previous bar's EMA values for the cross tests.
    const close = Number(BigInt(bar.c)) / 10 ** priceScaleOf(state);
    st.closes.push(close);
    st.barsSeen += 1;
    st.prevEmaFast = st.emaFast;
    st.prevEmaSlow = st.emaSlow;
    const kFast = 2 / (FAST_LEN + 1);
    const kSlow = 2 / (SLOW_LEN + 1);
    st.emaFast = st.emaFast === null ? close : kFast * close + (1 - kFast) * st.emaFast;
    st.emaSlow = st.emaSlow === null ? close : kSlow * close + (1 - kSlow) * st.emaSlow;
    if (inPosition && st.peakPrice !== null && close > st.peakPrice) {
      st.peakPrice = close;
    }

    if (state.warmingUp) return [];
    if (st.orderPending) return [];
    if (st.barsSeen < SLOW_LEN) return [];

    const emaFast = st.emaFast as number;
    const emaSlow = st.emaSlow as number;

    if (inPosition) {
      // Exits: EMA cross back down, trailing stop, or hard stop.
      const crossedDown =
        st.prevEmaFast !== null &&
        st.prevEmaSlow !== null &&
        st.prevEmaFast >= st.prevEmaSlow &&
        emaFast < emaSlow;
      const hitTrail =
        st.peakPrice !== null && close < st.peakPrice * (1 - TRAIL_BPS / 10000);
      const hitStop =
        st.entryPrice !== null && close < st.entryPrice * (1 - STOP_BPS / 10000);
      if (crossedDown || hitTrail || hitStop) {
        st.orderPending = true;
        return [
          {
            side: "sell",
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // Flat: entries.
    if (st.barsSeen - st.lastExitBar < COOLDOWN_BARS) return [];
    if (st.closes.length <= MOM_BARS) return [];
    const momBps =
      (close / st.closes[st.closes.length - 1 - MOM_BARS] - 1) * 10000;
    if (momBps < MOM_MIN_BPS) return [];
    if (!(emaFast > emaSlow && close > emaFast)) return [];

    // Fresh cross-up this bar, or (only before the first trade) an
    // already-established uptrend that formed during warm-up.
    const crossedUp =
      st.prevEmaFast !== null &&
      st.prevEmaSlow !== null &&
      st.prevEmaFast <= st.prevEmaSlow &&
      emaFast > emaSlow;
    if (!crossedUp && st.everTraded) return [];

    if (state.cash <= 0n) return [];
    st.orderPending = true;
    st.everTraded = true;
    return [
      {
        side: "buy",
        symbol: SYMBOL,
        notional_quote_units: state.cash,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  },
});
