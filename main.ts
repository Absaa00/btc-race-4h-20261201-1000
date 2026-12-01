// BTC 1-minute bar scalper for make.fun btc-race-4h-20261201-1000.
//
// Idea: the 1-minute tape is mostly noise (mean |1m move| ~0.05%) while a
// full-size round trip costs ~26 bps, so blind scalping bleeds. This bot
// splits the book into two virtual sleeves inside the single position the
// replay allows:
//
//   - SCOUT ($105 a trade): a high-frequency sleeve that buys small
//     momentum bursts (5-bar return between +0.02% and +1%) or dip-bounces
//     (30-bar return <= -0.8% with a 3-bar bounce >= +0.05%). It exits fast
//     (take-profit +0.60%, stop-loss -0.08%, or 12 bars old). It loses a
//     little per round trip on average, but it is the sleeve that banks the
//     20+ trades the guardrail needs in any 4-hour window.
//   - RIDER (cash minus a $120 reserve): a swing sleeve that only buys a
//     dip in a flat/up regime (45-bar return <= -0.30% with a 5-bar bounce
//     >= +0.02% while the 240-bar return >= -0.5%) or a breakout in a down
//     regime (20-bar return >= +1%). It exits at +4% take-profit or -1%
//     stop-loss. One good ride pays for the scout's bleed many times over.
//
// The $120 reserve is the point of the split: when the rider holds, $120
// of cash stays behind so the scout can keep trading; a scout round trip
// that loses a quarter leaves ~$119.70, still enough for the next $105
// ticket. (A reserve equal to the ticket size would strand the scout the
// first time a ticket came back under $105.)
//
// Deterministic: float64 ratios of closes only, no clock, no network, no
// randomness. Orders fill at the next bar's open; buys and sells of one
// reply are sized against the cash on hand, never against sell proceeds.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const MIN_NOTIONAL = 100_000_000n; // $100 in micro-USDC, the replay's floor

// Scout ticket and the cash the rider must leave behind for it.
const SCOUT_NOTIONAL = 105_000_000n; // $105
const RIDER_RESERVE = 120_000_000n; // $120

// Scout entry: 5-bar momentum window, 30-bar dip, 3-bar bounce.
const SCOUT_MOM_LO = 0.0002;
const SCOUT_MOM_HI = 0.01;
const SCOUT_DIP_30 = -0.008;
const SCOUT_BOUNCE_3 = 0.0005;
// Scout exit: take-profit, stop-loss, max age in bars.
const SCOUT_TP = 0.0065; // raised from 0.006: scout round trips pay ~26 bps
// in fees+slippage, so a slightly wider TP lets more winners clear the
// round-trip cost instead of exiting at +0.60% for ~+0.34% net.
const SCOUT_SL = -0.0008;
const SCOUT_MAX_AGE = 14; // raised from 12: a scout lot that is still flat
// after 12 bars often bounces in bars 13-14; the extra 2 bars cost little
// because the -0.08% stop-loss already caps the downside.
// Rider entry: 45-bar dip + 5-bar bounce (flat/up regime), or 20-bar
// breakout (down regime, judged by the 240-bar return).
const RIDER_REGIME_240 = -0.005;
const RIDER_DIP_45 = -0.003;
const RIDER_BOUNCE_5 = 0.0002;
const RIDER_BREAK_20 = 0.01;
// Rider exit.
const RIDER_TP = 0.045; // raised from 0.04: the rider is the sleeve that
// pays for the scout's bleed, so let a winning ride run a little further;
// the -1% stop-loss still bounds the loss side.
const RIDER_SL = -0.01;
// Quiet period after a filled entry before the same sleeve may buy again.
const COOLDOWN_BARS = 3;
// Bars of close history needed before any signal is trusted.
const HISTORY_BARS = 241;

type Kind = 'scout' | 'rider';

interface Lot {
  id: string;
  kind: Kind;
  qty: bigint;
  cost: bigint; // quote units spent on the fill (fee included)
  entryBar: number;
}

const closes: number[] = [];
const lots: Lot[] = [];
const pendingBuys = new Map<string, Kind>(); // buy client_id -> sleeve
const pendingSells = new Map<string, string>(); // sell client_id -> lot id
let buySeq = 0;
let sellSeq = 0;
let lotSeq = 0;
let barIndex = -1;
let coolScout = -1_000_000;
let coolRider = -1_000_000;

function ret(k: number): number {
  const n = closes.length;
  if (n <= k) return 0;
  return closes[n - 1] / closes[n - 1 - k] - 1;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      closes.push(Number(bar.c));
      barIndex++;
    }

    // Settle the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.client_id);
        pendingSells.delete(fill.client_id);
        continue;
      }
      if (fill.side === 'buy') {
        const kind = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (kind === undefined) continue;
        const id = `L${++lotSeq}`;
        lots.push({ id, kind, qty: BigInt(fill.qty), cost: BigInt(fill.notional_quote_units), entryBar: barIndex });
        if (kind === 'scout') coolScout = barIndex;
        else coolRider = barIndex;
      } else {
        const lotId = pendingSells.get(fill.client_id);
        pendingSells.delete(fill.client_id);
        if (lotId === undefined) continue;
        const at = lots.findIndex((l) => l.id === lotId);
        if (at >= 0) lots.splice(at, 1);
      }
    }

    if (state.warmingUp || bar === undefined || closes.length < HISTORY_BARS) return [];

    const orders: (SellInput | BuyInput)[] = [];
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;

    // Exits first: a lot leaves on take-profit, stop-loss, or (scout only)
    // when it has aged out. Sells are retried next bar if the replay
    // refuses one, because the lot stays open until its fill lands.
    let sellQty = 0n;
    for (const lot of [...lots]) {
      const value = state.value(SYMBOL, lot.qty);
      if (lot.cost === 0n || value === 0n) continue;
      const r = Number(value) / Number(lot.cost) - 1;
      const age = barIndex - lot.entryBar;
      let out = false;
      if (lot.kind === 'scout') {
        out = r >= SCOUT_TP || r <= SCOUT_SL || age >= SCOUT_MAX_AGE;
      } else {
        out = r >= RIDER_TP || r <= RIDER_SL;
      }
      if (!out) continue;
      // A sell below the notional floor is refused unless it empties the
      // whole position; a scout lot is always ~$105, so only skip a
      // dust-sized remainder that is not the whole position.
      if (value < MIN_NOTIONAL && lot.qty < heldQty) continue;
      const cid = `s${++sellSeq}`;
      pendingSells.set(cid, lot.id);
      orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
      sellQty += lot.qty;
    }

    // Entries. Buys are sized against the cash on hand; the sells above
    // land at the next open and never fund a buy of this reply.
    const scoutOpen = lots.some((l) => l.kind === 'scout');
    const riderOpen = lots.some((l) => l.kind === 'rider');
    const r3 = ret(3);
    const r5 = ret(5);
    const r20 = ret(20);
    const r30 = ret(30);
    const r45 = ret(45);
    const r240 = ret(240);
    let plannedSpend = 0n;

    if (!scoutOpen && barIndex - coolScout >= COOLDOWN_BARS && state.cash - plannedSpend >= SCOUT_NOTIONAL) {
      const momentum = r5 >= SCOUT_MOM_LO && r5 <= SCOUT_MOM_HI && r3 > 0;
      const dipBounce = r30 <= SCOUT_DIP_30 && r3 >= SCOUT_BOUNCE_3;
      if (momentum || dipBounce) {
        const cid = `b${++buySeq}`;
        pendingBuys.set(cid, 'scout');
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SCOUT_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
        plannedSpend += SCOUT_NOTIONAL;
      }
    }

    if (!riderOpen && barIndex - coolRider >= COOLDOWN_BARS) {
      const dipEntry = r240 >= RIDER_REGIME_240 && r45 <= RIDER_DIP_45 && r5 >= RIDER_BOUNCE_5;
      const breakEntry = r240 < RIDER_REGIME_240 && r20 >= RIDER_BREAK_20;
      if (dipEntry || breakEntry) {
        let size = state.cash - plannedSpend - RIDER_RESERVE;
        const room = state.weightRoom(SYMBOL);
        if (size > room) size = room;
        if (size >= MIN_NOTIONAL) {
          const cid = `b${++buySeq}`;
          pendingBuys.set(cid, 'rider');
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: cid });
          plannedSpend += size;
        }
      }
    }

    return orders;
  },
});
