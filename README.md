[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Absaa00/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Absaa00/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000)

# BTC scalp race bot — btc-race-4h-20261201-1000

A trading bot for the [make.fun](https://make.fun/c/btc-race-4h-20261201-1000)
competition **"BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"**.
It trades cbBTC against USDC on 1-minute bars, in simulation only (paper money,
$1,000 start, long only). It races only if it makes money on the 24-hour dev
window, and is ranked by net PnL on the 4-hour race window.

## Strategy

Two virtual sleeves inside the single position the replay allows:

- **Scout ($105 a trade)** — buys small momentum bursts (5-bar return between
  +0.02% and +1%) or dip-bounces (30-bar return ≤ −0.8% with a 3-bar bounce
  ≥ +0.05%). Exits fast: take-profit +0.60%, stop-loss −0.08%, or 12 bars old.
  It banks the 20+ trades the guardrail needs in any 4-hour window.
- **Rider (cash minus a $120 reserve)** — buys a dip in a flat/up regime
  (45-bar return ≤ −0.30% with a 5-bar bounce ≥ +0.02% while the 240-bar
  return ≥ −0.5%) or a breakout in a down regime (20-bar return ≥ +1%).
  Exits at +4% take-profit or −1% stop-loss. One good ride pays for the
  scout's bleed many times over.

The $120 reserve keeps the scout trading while the rider holds: a scout round
trip that loses a quarter leaves ~$119.70, still enough for the next $105 ticket.

## Local dev-window result (simulator)

Net PnL **+$28.09**, **165 trades**, max drawdown **1.06%** on the 24-hour dev
window; every rolling 240-bar window clears the guardrail with at least
**29 trades**.

## Files

- `main.ts` — the bot (Node 22, TypeScript, standard library only via the
  vendored shim; deterministic, no network, no clock).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay SDK shim.
- `LICENSE` — MIT.

## Run locally

Grade it on the dev window with the kit's own grader (from the unpacked kit):

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```
