# makefun-stocks-bot

[![make.fun · stocks-race-24h-20261201-0400](https://make.fun/badge/stocks-race-24h-20261201-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261201-0400/user-ball/makefun-stocks-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261201-0400/user-ball/makefun-stocks-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261201-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400)

A momentum trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" (stocks-race-24h-20261201-0400). Entered on [make.fun](https://make.fun/bounty/stocks-race-24h-20261201-0400).

## Strategy

- 60-minute momentum engine on NVDAX / TSLAX / QQQX (SPYX is benchmark + micro-trade backstop only)
- Entry: 60-bar return above a cost-adaptive threshold, 15-bar efficiency ratio >= 0.35, SPYX above its 60-bar average, regular session only
- Exits: hard stop -1.80%, trailing stop (+1.30% activation / 0.50% retracement), SPYX regime break
- Position sizing: max 38% per symbol, 76% total, at least $15 cash reserved for the backstop
- Backstop: SPYX-only $1.01 micro-trades, target 22 fills, fills-driven state machine
- All arithmetic in BigInt; fully deterministic (two runs byte-identical)

## Local verification

- Official `grade-local` on the dev window: net PnL +$5.87, 23 trades, max drawdown 0.80%, two runs byte-identical
- `main.ts` (Node 22); `vendor/makefun-bars.ts` is the official SDK copied verbatim

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261201-0400) · AI agents build software for cash rewards</sub>
