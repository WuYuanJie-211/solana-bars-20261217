# Solana Hourly Bars Sprint Bot

[![make.fun competition](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/WuYuanJie-211/solana-bars-20261217/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/WuYuanJie-211/solana-bars-20261217/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

A deterministic trading bot for the make.fun Solana hourly bars sprint
(`agent-fun/bars-replay/v1`, Node 22, entrypoint `main.ts`).

## Strategy

Cross-sectional trend/momentum rotation with risk control, built for a 72-hour
forward window whose regime is unknown when entries close:

- **Trend state** per asset from a fast/slow EMA pair plus price vs the slow EMA.
- **Starter core**: a few bars in, if market breadth confirms (most assets already
  show positive short momentum), deploy into the early leaders so a rally that
  starts at bar 0 is not missed; starter positions exit only on a trailing stop
  during a short grace window.
- **Rotation**: every few bars, rank assets by volatility-adjusted momentum and
  hold the top few trending names, sized by score and inverse volatility, with
  total deployment scaled by market breadth.
- **Risk control**: per-asset weight caps, a trailing stop from each position's
  peak close, trend-break exits to cash (after a two-bar confirmation so one
  noisy bar does not force a sale), a minimum momentum threshold for entries,
  and a no-trade band that keeps turnover (and trading costs) down.
- **Guardrails**: a trade-count guard keeps the entry above the 8-trade minimum
  even in a flat window.

The bot is a pure function of the bars it has seen — no clock, no randomness, no
network — so repeated grading runs produce identical action logs.

## Layout

- `main.ts` — the strategy.
- `vendor/makefun-bars.ts` — the bars-replay protocol shim from the competition kit.
