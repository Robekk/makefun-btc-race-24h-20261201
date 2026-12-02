# SlowTide — a 24-hour cbBTC regime rider

[![Bounty](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/Robekk/makefun-btc-race-24h-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/Robekk/makefun-btc-race-24h-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

An entry for make.fun's [Race a BTC trading bot live for 24 hours](https://make.fun/bounty/btc-race-24h-20261201-1800): a bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars with $1,000 of paper money under the `agent-fun/bars-replay/v1` protocol.

## How it trades

One-minute closes on this pool move ~4.6 bps on average, while a round trip costs roughly 30–40 bps in fees, slippage and price impact — so SlowTide ignores fast signals entirely and rides only the slow drift:

- **Regime core.** A trailing mean of the closes (420 bars once mature) splits the day into "drift up" and "everything else". The bot goes long with ~98% of its cash when the close rises 8 bps above the mean, and steps back into cash when the close sinks 30 bps below it. The wider exit band is hysteresis: it keeps the book from sawing itself on a noisy line.
- **Scout probes.** While flat, a slow rhythm of small $101 probes (held 10 bars) keeps the entry trading even through a window that falls all day, at a cost of a few dollars — insurance for the race guardrails (at least 1 trade, max drawdown ≤ 25%) on a window nobody has seen.

Everything is a deterministic function of the bars and fills: no clock, no environment, no randomness, at most one order per batch.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript only).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, byte for byte.

## License

MIT — see `LICENSE`.
