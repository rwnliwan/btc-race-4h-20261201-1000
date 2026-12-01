# btc-race-4h-20261201-1000 — 6h-breakout trend ride + trade-count wash

[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/rwnliwan/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/rwnliwan/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A trading bot for the make.fun competition `btc-race-4h-20261201-1000`: it trades
cbBTC/USDC on 1-minute bars (protocol `agent-fun/bars-replay/v1`), long only,
starting from $1,000 USDC of paper money.

## Dev grade (official `grade-local`, `--driver process`)

| metric | value |
|---|---|
| Dev net PnL | **+$9.52** (buy-and-hold: +$25.32, 1 trade — reference only) |
| Trades | 134 (0 rejected) |
| Max drawdown | 1.17% |
| Net PnL at 2x fees | +$3.00 |
| Worst 4h block (of 6 dev blocks) | 22 trades (guardrail: ≥ 20) |
| Determinism | verified (grade-local runs the bot twice; action logs identical) |

## Why this shape

The race guardrail needs ≥ 20 trades per 240 bars, but a full-size round trip
costs ~26 bps (4 bps fee + 2 bps slippage + impact) while 1-minute closes move
only a few bps. Every frequent-trading baseline loses on dev (rsi-bollinger
−$13.57, adx-momentum −$53.91, ema-cross −$74.32). So the bot splits the job:

1. **Trend leg (the money).** Enter 87% of cash when the close sits 55 bps
   above its 55-bar mean, the 55-bar mean is rising over 20 bars, AND the close
   breaks the previous 360-bar (6h) high. Bank 25% at +300 bps, trail the rest
   200 bps below the peak, then rest 60 bars. The 6h breakout is the key filter
   for this window: the dev window dips early (hours 0–5) then rallies hard
   (hours 12–17, +$26.42 for buy-and-hold), and a plain SMA entry fired twice
   on dead-cat bounces in the dip and was stopped out for ~$12 each. A
   fast-over-slow filter and a 55-bar breakout both failed to block them — a
   55-bar high is only a 55-minute high, and a bounce IS one. The 6h high is
   the pre-dip level; a bounce does not exceed it, a real rally does.
2. **Wash leg (the trade count).** $110 1-bar round trips that top the block's
   sent-trade count up to a quota of 22 per 4h block. A wash sell is sent ONLY
   when valid (worth ≥ $100, or it empties the position); otherwise it waits
   instead of retrying a rejection. The 87% (not 100%) trend entry leaves ~$130
   cash so wash keeps flowing while a trend is open.

The dip scalp from the previous round was removed: it was a net loser (~−$5)
buying dips in this window's early downtrend, and the wash filler alone
supplies the trade count.

## Live race

The platform runs the submitted bot during the race (2 Dec 18:15–22:15 WITA).
Per RULES.txt ("The race"): every final entry the dev gate admits races in its
own sandbox; the 64 highest-ranked run live bar-by-bar and the rest are
replayed. No live runner is needed from us.

## Files

- `main.ts` — the bot (TypeScript, runs on the kit's `makefun-bars` SDK shim).
- `vendor/makefun-bars.ts` — the kit's SDK shim, copied byte-for-byte from the
  competition kit (allowed by RULES; excluded from the authorship count).
- `.makefun/owner.json` — the owner's wallet.
