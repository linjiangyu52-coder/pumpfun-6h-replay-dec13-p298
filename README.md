# Second-Wave Breadth Rider — Pump.fun 6h Paper Replay

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pumpfun-6h-replay-dec13-p298/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/pumpfun-6h-replay-dec13-p298/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), entered in
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

## Strategy

Most launches die within minutes. This bot waits for proof that a coin is in
the surviving minority before risking size:

- **Breadth proof** — at least 24 distinct buyers, no single wallet over 42%
  of buy volume, creator not dumping into the crowd.
- **Reserve proof** — at least 26 SOL of real reserves and price at least 3x
  birth while holding 85% of its peak.
- **Live flow** — in the last ~2.5 minutes, buy flow at least 2.4x sell flow
  from at least 8 distinct buyers.
- **Door sleeve** — coins at 52+ SOL real reserves (near curve completion)
  get bigger clips, faster pyramiding, and a tighter trailing stop.
- **Pyramiding** — adds only into strength (+18%, or +7% at the door), sized
  by the 1%-of-reserve cap, scaled with equity.
- **Mechanical exits** — hard stop, dump-flow exit, trailing stop once in
  profit, staged take-profits at 3.2x/4x, and a quiet-position time stop.
- **Guardrail pacing** — small quick probes on liquid coins keep the
  20-coin round-trip bar on schedule even on a slow tape.
- **Tight buy slippage** — a fill that chased the price during latency is
  refused rather than overpaid for.

No clock, no randomness, no network: the same tape always produces the same
orders.

## Layout

- `main.ts` — the bot (Node 22.18+, TypeScript as-is)
- `vendor/makefun-bot.ts` — the official make.fun replay SDK shim

Paper money only; no real funds are traded.
