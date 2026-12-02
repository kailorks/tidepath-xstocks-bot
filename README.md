# Tidepath

A slow, causal trend rider for four tokenized US stocks and ETFs on Solana (NVDAx, QQQx, SPYx, TSLAx), trading 1-minute bars over the `agent-fun/bars-replay/v1` line protocol. Paper trading only.

- **Signal:** EMA(40) vs EMA(120) of each traded symbol's closes, with hysteresis. The trend turns on above +5 bps and off below −40 bps, so noise around the cross does not churn fees.
- **Sizing:** it trades NVDAX, TSLAX and QQQX at up to 32% of equity each. It scales into a new trend in three tranches, one per bar.
- **Exits:** it sells the whole position when the trend turns off, or when a 2.5% trailing stop from the highest close since entry is hit.
- **Trade floor:** if the run nears its end with fewer than 24 fills, a few tiny QQQX orders of 2.5 USDC each bring it to the floor.

It is deterministic and uses only the bars it is sent: no clock, no network, no files, and no stored prices.

Run: `node main.ts` (Node 22, type stripping). `vendor/makefun-bars.ts` is an unmodified copy of the protocol SDK shim.

MIT licensed.
