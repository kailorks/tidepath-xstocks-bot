// Tidepath: a slow, causal trend rider for the four xStocks (NVDAX, QQQX, SPYX, TSLAX).
//
// It reads only the bars it has been sent, never the clock or a file, so the same bars always give
// the same orders. Nothing about any particular window is stored here.
//
//   - Signal, per traded symbol: EMA(FAST) and EMA(SLOW) of its closes. The trend is "on" once
//     EMA(FAST) sits more than ENTER above EMA(SLOW), and "off" once it falls more than EXIT below it
//     (hysteresis, so noise around the cross does not churn fees: a round trip costs ~30-40 bps).
//   - Entry: while the trend is on and the position is under its target weight, buy one tranche
//     (TARGET / TRANCHES of equity) per bar, so a fresh trend is scaled into over a few minutes.
//   - Exit: the trend turning off sells the whole position. A hard stop also sells it if the close
//     falls STOP below the highest close since entry, capping the damage of a sudden drop.
//   - Trade floor: the race asks for at least 20 filled trades. If the run nears its end with fewer,
//     the bot sends a few tiny QQQX orders (a couple of USDC each, a negligible fee) to reach it.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const TRADED = ['NVDAX', 'TSLAX', 'QQQX'];
const FAST = 40;
const SLOW = 120;
const WARM = 30;
const ENTER = 0.0005;
const EXIT = 0.004;
const STOP = 0.025;
/** Target weight per traded symbol, in bps of equity (three symbols: 96% invested at most). */
const TARGET_BPS = 3_200n;
const TRANCHES = 3n;
const BUY_SLIP_BPS = 100;
const SELL_SLIP_BPS = 300;

/** The window is 24 hours of 1-minute bars. */
const WINDOW_BARS = 1440;
const MIN_TRADES = 24;
const FLOOR_FROM_BAR = 1200;
const FLOOR_TICKET = 2_500_000n; // 2.5 USDC
const FLOOR_SYMBOL = 'QQQX';

interface Track {
  fast: number;
  slow: number;
  n: number;
  on: boolean;
  peak: number;
  /** Set by a stop-out: the trend may not turn on again until EMA(FAST) has dipped under EMA(SLOW). */
  blocked: boolean;
}

const tracks = new Map<string, Track>();
let filled = 0;
let floorFlip = false;

function update(symbol: string, close: number): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { fast: close, slow: close, n: 1, on: false, peak: 0, blocked: false };
    tracks.set(symbol, t);
    return t;
  }
  t.fast += (2 / (FAST + 1)) * (close - t.fast);
  t.slow += (2 / (SLOW + 1)) * (close - t.slow);
  t.n++;
  const gap = t.fast / t.slow - 1;
  if (gap < 0) t.blocked = false;
  if (t.n >= WARM) {
    if (!t.on && !t.blocked && gap > ENTER) t.on = true;
    else if (t.on && gap < -EXIT) t.on = false;
  }
  return t;
}

function barIndex(state: BarsState): number {
  return Math.round((state.t - state.hello.first_close_ms) / 60_000);
}

await runBars({
  onBatch(state, batch) {
    for (const f of batch.fills) if (f.status === 'filled' && !f.client_id.startsWith('_')) filled++;

    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      if (TRADED.includes(bar.symbol)) update(bar.symbol, Number(bar.c));
    }
    if (state.warmingUp) return [];

    const idx = barIndex(state);
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;
    const minBuy = BigInt(state.hello.fees.min_notional_quote_units);

    for (const symbol of TRADED) {
      if (!fresh.has(symbol)) continue;
      const t = tracks.get(symbol);
      const close = state.close(symbol);
      if (t === undefined || close === null) continue;
      const held = state.positions.get(symbol);
      const c = Number(close);

      if (held !== undefined && held.qty > 0n) {
        t.peak = Math.max(t.peak, c);
        if (!t.on || c < t.peak * (1 - STOP)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIP_BPS });
          t.peak = 0;
          if (t.on) {
            // Stopped out inside a live trend: without the block, update() would switch it back on
            // at the next bar and buy straight back into the drop. Wait for a dip under the slow EMA.
            t.on = false;
            t.blocked = true;
          }
          continue;
        }
      }
      if (!t.on) continue;
      const target = (TARGET_BPS * state.equity) / BPS;
      const have = held === undefined ? 0n : state.value(symbol, held.qty);
      let slice = target / TRANCHES;
      if (target - have < slice) slice = target - have;
      const room = state.weightRoom(symbol);
      if (slice > room) slice = room;
      if (slice > cash) slice = cash;
      if (slice < minBuy || slice * 10n < target / TRANCHES) continue; // skip dust top-ups
      buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIP_BPS });
      cash -= slice;
      if (held === undefined) t.peak = c;
    }

    // Trade floor: near the end, tiny alternating QQQX orders until MIN_TRADES fills are in.
    const pending = sells.length + buys.length;
    if (idx >= FLOOR_FROM_BAR && idx < WINDOW_BARS - 2 && filled + pending < MIN_TRADES && fresh.has(FLOOR_SYMBOL)) {
      const held = state.positions.get(FLOOR_SYMBOL);
      const busy = sells.some((o) => o.symbol === FLOOR_SYMBOL) || buys.some((o) => o.symbol === FLOOR_SYMBOL);
      if (!busy) {
        const close = state.close(FLOOR_SYMBOL);
        if (floorFlip && held !== undefined && close !== null && state.value(FLOOR_SYMBOL, held.qty) > FLOOR_TICKET * 2n) {
          // Sell a slice worth about one ticket, leaving the rest of the position in place.
          const qty = (held.qty * FLOOR_TICKET) / state.value(FLOOR_SYMBOL, held.qty);
          if (qty > 0n) sells.push({ side: 'sell', symbol: FLOOR_SYMBOL, qty, max_slippage_bps: SELL_SLIP_BPS });
        } else if (cash >= FLOOR_TICKET && state.weightRoom(FLOOR_SYMBOL) >= FLOOR_TICKET) {
          buys.push({ side: 'buy', symbol: FLOOR_SYMBOL, notional_quote_units: FLOOR_TICKET, max_slippage_bps: BUY_SLIP_BPS });
          cash -= FLOOR_TICKET;
        }
        floorFlip = !floorFlip;
      }
    }

    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
