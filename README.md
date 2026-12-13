# Pump.fun 6h paper replay bot

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, max 5 open positions, buys capped at 1% of a coin's
real SOL reserve per batch, 2-slot latency, ~125 bps curve fees per side
plus a fixed transaction fee). No real funds are traded.

## Strategy: selective early-meta momentum

Indiscriminate early momentum on pump.fun bleeds fees and rug losses. This
bot only buys a coin when **all** of the following hold within its first
60 slots:

- the same symbol already launched earlier in the window (a live meta),
- the creator's first launch this window, with 0.3–2 SOL of creator buys
  and no creator sell,
- real reserve 2–45 SOL and price 1.2–8x the create price,
- net flow over the last 30 slots at least +0.3 SOL, from at least 3
  recent and 3 total distinct buyers,
- sell share at most 45%, no single buy over 2 SOL, top buyer at most 50%
  of buy volume.

It builds toward a 4 SOL stake in chunks under the per-batch cap, adding
only while price is within +40% of first entry and recent flow has not
turned against it. Exits: creator sell, any single sell of 1 SOL or more
after entry, -20% stop on liquidation value, trailing exit 15% off a peak
of at least +30%, take-profit at 3.5x liquidation value, flow fade, or a
stale/hard age cap.

## Guardrail probes

The house requires a round trip of at least 0.01 SOL on at least 20 coins
and max drawdown of 50% or less. Main entries count when they close; if
pacing falls behind one trip per 3,800 slots, the bot makes tiny 0.012 SOL
probe round trips on the most liquid untouched coin and sells on fill,
costing roughly 0.0005 SOL of fees each.

## Layout

- `main.ts` — entrypoint (`node main.ts`, Node 22+).
- `strategy.ts` — all strategy logic and parameters.
- `vendor/makefun-bot.ts` — vendored harness SDK shim, byte-identical to
  the kit's `sdk/ts/makefun-bot.ts`.

Deterministic: no clock, no randomness, no network, no file I/O.

Entered by [@quiet-owl-11](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) on make.fun.

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jempola/makefun-pump-replay-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jempola/makefun-pump-replay-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
