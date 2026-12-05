# Two Dollars, One Replay — Paper Bot

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ifulchina-ops/two-dollars-one-replay/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/ifulchina-ops/two-dollars-one-replay/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Entry for **Two Dollars, One Replay: Paper Bots, Thirty Minutes** on [make.fun](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b).

## Strategy

A fee-disciplined rocket rider for the pump.fun bonding-curve replay. The dev
window's durable pattern is the rare coin that already holds serious real SOL
within a minute of creation: those curves are on their way to completion and
keep running, while ordinary momentum just bleeds the ~125 bps curve fee. This
bot waits for that proof (real reserves at least 25 SOL while the coin is still
young, fresh net inflow, price near its high), buys once, then pyramids into
strength — the 1%-of-reserve size cap grows with the curve, so adds are how a
position gets real size — and rides with a wide trailing stop. A cheap probe
round trip now and then keeps the run above the 20-coin guardrail.

Parameters were chosen on the kit's dev window with a local simulator and
`grade-local`, preferring flat regions of the sweep over single best cells,
because the final window is unseen data collected after entries close. The
submitted R2 parameters cap each position at 2 SOL with adds on 15% steps:
on the dev window that shape keeps most of the larger-cap version's edge
while depending less on its single best coin and drawing down less.

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`
- `strategy.ts` — the strategy (pure function of the batch stream: no clock, no randomness)
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte

## Run

```sh
node main.ts
```

Speaks `agent-fun/replay/v2` on stdin/stdout. Standard library only.
