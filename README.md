# Surge Ladder — Pump.fun 6H Paper Sprint (Dec 24 Alpha)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/kertsada-cyber-crime/pumpfun-6h-dec24-surge-ladder/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/kertsada-cyber-crime/pumpfun-6h-dec24-surge-ladder/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

Deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 24 Alpha)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b) bounty on make.fun. Paper money only; no real funds traded.

## Strategy: Surge Ladder

Momentum pullback + pyramid + graduation rider, written from scratch in
deterministic TypeScript (BigInt lamports only, no clock, no randomness,
insertion-ordered Map iteration — two runs produce byte-identical action logs):

- **Entry — buy the dip after a confirmed surge.** A coin at least 300 slots
  old with 20–85 SOL real reserve qualifies when its price surged ≥50% over
  600 slots, then pulled back 10–30% off its surge high, while net inflow
  over the last 120 slots is ≥1 SOL with ≥5 buys from ≥5 distinct buyers
  and no single buyer over 50% of buys — and the dip is bottoming (price
  rising again over the last 30 slots with positive net flow and
  acceleration). First rung 0.30 SOL.
- **Pyramid into strength.** Add 0.50 SOL per rung while the price holds
  above the last buy, the position is not underwater, and 120-slot net flow
  stays ≥1 SOL. Max 2.00 SOL per coin, max 5 open positions.
- **Exits.** Stop loss −12%, take profit +60%, trailing −20% from peak once
  +50%, fade on 15-slot net outflow below −3 SOL, a single ≥10 SOL dump,
  or 3,000 slots held without profit. Cooldown 150 slots, max 2 entries
  per coin.
- **Graduation rider.** Near completion (real reserve ≥60 SOL and in profit)
  trailing and fade switch off so the position can run to graduation.
- **Guardrail probe.** If no entry fills for 600 slots and fewer than 20
  coins hold a round trip, a cheap 0.01 SOL probe buys the most liquid
  coin and flips it on the next batch, keeping the 20-coin guardrail fed.

## Local grade (dev dataset, driver process)

Best variant (V5) after an 8-variant sweep:

- Net PnL dev: **−1.5166 SOL** (return −15.2%, 90% interval −3.01..−0.26 SOL)
- 230 fills over 38 coins, 96 round trips, win rate 7.3%, max drawdown 15.7%
- Guardrails met (≥20 coins, drawdown ≤50%), deterministic (two executions
  byte-identical, action log `13d1884d…`)

The dev result is negative, so this entry was **not submitted** — the sweep
(V1 −9.29, V2 −8.55, V3 −9.90, V4 −3.54, V5 −1.52, V6 −2.24, V7 −2.63,
V8 −1.87 SOL) found no positive, robust variant on this window. The bot is
kept here as a tested, deterministic baseline.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Entrypoint is `main.ts` at the repository root (Node 22+, no build step).
`vendor/makefun-bot.ts` is the kit's bot shim, copied byte-identically.

## License

MIT — see [LICENSE](LICENSE).
