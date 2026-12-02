# Dip Hunter — a tokenized-stock trading bot

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/maelaozera/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/maelaozera/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

An entry for [stocks-race-24h-20261202-0400](https://make.fun/c/stocks-race-24h-20261202-0400)
on [make.fun](https://make.fun): a bot that trades four tokenized US stocks and
ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain prices with $1,000 of paper
money, long only, no leverage, for the highest net PnL over 24 hours.

## Strategy

These names drift sideways most of the day with sharp intraday air pockets, and a
round trip costs roughly 40 bps in fees, slippage and price impact, so frequent
scalping cannot pay. Dip Hunter therefore waits for a real dip and then waits
again for the bounce:

- **Entry:** the close at least **70 bps below the highest close of the last
  60 bars** buys a quarter of equity.
- **Scale-in:** if the dip deepens to **150 bps** below that high while the first
  tranche is held, a second quarter is bought (never more than half the equity
  in one name).
- **Scale-out in thirds:** a third of the position is sold at **+90 bps** over its
  fee-inclusive cost, a third at **+140 bps**, the rest at **+200 bps**.
- **Stops:** everything is sold at **-200 bps** against cost, or **360 bars**
  (six hours) after the position opened, whichever comes first.

Every rule is the same on all four symbols. In practice the quiet index names
(QQQX, SPYX) almost never dip far enough to trigger, so the action concentrates
where the volatility is (NVDAX, TSLAX).

## How it runs

The harness sends `hello` once (universe, capital, caps, fees, seed), then one
batch per minute with the bars that closed, the fills of the previous reply's
orders, and the account. The bot answers every batch with exactly one reply
echoing its `seq`. Orders decided on a batch fill at the next bar's open; a
position still held when the window ends is flattened by the harness at the
last close.

## Results on the dev window

Graded locally with the kit (`grade-local`, process driver):

| Metric | Value |
| --- | --- |
| Net PnL | **+$8.41** |
| Trades | 24 |
| Max drawdown | 0.94% |
| Fees paid | $4.54 |
| Rejected orders | 0 |

For comparison on the same window: buy-and-hold +$1.96 (4 trades), momentum
-$36.40, ema-cross -$64.77, rsi-bollinger -$31.87, adx-momentum -$54.51.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only plus
  the vendored shim). It speaks `agent-fun/bars-replay/v1`: one JSON line per
  minute in, one reply with up to 16 orders out.
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`.
- `LICENSE` — MIT.

## Determinism

All decisions use integer arithmetic on the closes the harness sent. No wall
clock, no network, no environment, no files outside the repository: two runs on
the same bars produce the same orders.
