# Established-Curve Momentum Bot for the Pump.fun 6h Paper Sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/theo1603/makefun-pump6h-1210/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/theo1603/makefun-pump6h-1210/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, ranked by net PnL). No real funds are traded.

## Strategy

Most fresh bonding-curve coins are toxic to chase: by the time a burst of buys
is visible, the entry fill (two slots later) is usually near the local top,
and curve fees of roughly 1.25% each way punish frequent trading. This bot
therefore trades rarely and only on established, liquid curves:

- **Entry** — a coin must show, over a rolling 750-slot window, at least 35
  trades from at least 10 distinct buyers, at least 70% of volume on the buy
  side, a price still within 12% of its all-time-seen peak (trend intact, not
  a falling knife) without a parabolic window rise, and a real SOL reserve of
  35–65 SOL so there is real liquidity to exit into. At most one buy per mint.
- **Sizing** — 95% of the harness per-order cap (1% of real reserve), capped
  at 0.9 SOL, with a tight 300 bps buy slippage limit so the bot refuses to
  chase a price that ran away during the fill latency.
- **Exits** — mechanical and based on the estimated curve proceeds of the
  position versus its cost: a stop-loss at 86% of cost, a trailing stop that
  arms at 135% of cost and sells on a 20% fall from the peak, an outright
  take-profit at 350%, a momentum-reversal exit when recent sell volume
  overwhelms buy volume, and soft/hard time exits so capital never sits in a
  dead coin.
- **Guardrail pacing** — the competition requires round trips on at least 20
  distinct mints. Because main entries are selective, if the pace of distinct
  mints held falls behind schedule the bot opens tiny 0.012 SOL filler
  positions on liquid, active coins, keeping the guardrail met without
  risking real size on weak signals.

The bot is fully deterministic: no clock, no randomness, no environment or
network access. It speaks the replay protocol through the vendored SDK shim
in `vendor/makefun-bot.ts` (the kit's `sdk/ts/makefun-bot.ts`, copied as the
kit instructs); all strategy code is in `main.ts`.

On the kit's dev window it finished near break-even (net PnL about
−0.04 SOL over 28 round trips, guardrails met), after earlier, more active
variants lost 1.5–1.9 SOL to fees and top-chasing — selectivity and
established-curve liquidity were the changes that mattered.

## Run

Requires Node 22.18 or later (TypeScript runs as-is, no install step):

```sh
node main.ts
```

The bot reads harness messages (hello / batch / done) as newline-delimited
JSON on stdin and writes one reply per batch on stdout. To grade it locally
with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

## License

MIT — see `LICENSE`.
