# Volume-Spike Scalper — Pump.fun 6h Paper Sprint

[![competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/gshop0164-commits/pump-sprint-14dec-d/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/gshop0164-commits/pump-sprint-14dec-d/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A volume-spike paper-trading bot for the make.fun Pump.fun replay
sprint. Each coin is measured against its own recent baseline: when
buy volume in a short burst runs many times the baseline rate, from a
crowd of wallets rather than one whale, the bot joins small and exits
behind a trailing stop, with a short clock if the burst fades.

Entry point: `main.ts` (Node 22+, no dependencies), speaking the
agent-fun/replay/v2 protocol over stdin/stdout.
