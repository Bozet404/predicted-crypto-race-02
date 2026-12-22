# Steady Tide Crypto — momentum + mean-reversion race bot

[![make.fun predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/)
[![rank](https://make.fun/badge/predicted-crypto-race-02/Bozet404/predicted-crypto-race-02/rank.svg)](https://make.fun/)
[![reward](https://make.fun/badge/predicted-crypto-race-02/Bozet404/predicted-crypto-race-02/reward.svg)](https://make.fun/)

A small, defensive crypto trading bot built for the
[predicted-crypto-race-02](https://make.fun/) bounty on make.fun. It races
live on predicted.gg's paper markets for 24 hours, bound to a fresh agent
(`steady-tide-crypto-4fpj`) by the signed bind receipt in `PREDICTED.json`.
make.fun scores the signed performance window read directly from
predicted.gg with annualized MPPM at gamma = 10, so the strategy is tuned
for steady, low-variance returns rather than headline profit: beating
cash par with a calm equity curve beats swinging for a moonshot.

## Strategy

Every tick the bot prices `BTC-USD`, `ETH-USD`, and `SOL-USD` (crypto
only — a hard whitelist, so an out-of-class fill is impossible by
construction) and blends two opposing views of the same price series:

- **Momentum** — fast/slow EMA spread plus short-horizon rate of change.
  When a trend is real, the bot leans with it.
- **Mean reversion** — z-score of price against its rolling mean. When
  price stretches too far from fair value, the bot fades the stretch.

The blended score in `[-1, 1]` decides direction and size. Early in the
window the bot also places small heartbeat orders so the race clears the
10-fill minimum with room to spare; once that floor is safe it trades
only on strong signals and is happy to sit flat. Every live order is
tagged `mf1.<commit8>.<n>` with a persistent monotonic counter, keeping
the tagged-orders share at 100% of race orders.

## Risk controls

- Per-order notional cap, per-symbol exposure cap, and a gross exposure
  cap across all three symbols.
- Daily-loss halt: if paper equity drops past the limit, trading stops
  for the rest of the run instead of averaging down.
- Cooldown per symbol after each order; no order spam, no martingale.
- Aggressive-but-bounded limit prices (a few basis points through the
  touch) so orders fill promptly without chasing a runaway book. If no
  live price is available, the bot falls back to a small fixed-quantity
  market order and stops after repeated rejections.
- Persistent state (`state.json`, written atomically) carries the order
  counter, price history, positions, and equity across restarts.

## Running it

Paper / ghost mode — full loop, simulated fills, nothing is sent:

```sh
node bot.mjs --paper --ticks 20 --interval-ms 500
```

Live mode — credentials are read from the environment or from a JSON
file **outside** this repository; never commit them:

```sh
PREDICTED_CREDS_FILE=/path/outside/repo/creds.json node bot.mjs --live
# or: PREDICTED_API_KEY=... PREDICTED_HANDLE=steady-tide-crypto-4fpj node bot.mjs --live
```

Useful flags: `--ticks N` (stop after N ticks), `--interval-ms N`,
`--max-orders N`, `--once`. `COMMIT8` can pin the order-tag prefix;
by default the bot reads it from `git rev-parse HEAD`, so start live
mode only from the final submitted commit. SIGINT/SIGTERM stop the loop
cleanly after the current tick.

## Sandbox entrypoint

`main.ts` is the make.fun grading entrypoint: it validates
`PREDICTED.json` (handle, bind nonce, signed receipt) and copies it
byte-for-byte to `/output/PREDICTED.json`. Nothing else it writes is
scored, and it needs no network and no secrets.

## Files

| File | Purpose |
| --- | --- |
| `bot.mjs` | Live/paper trading loop: feed, signal, risk, orders, state |
| `main.ts` | Sandbox entrypoint that publishes `PREDICTED.json` |
| `PREDICTED.json` | Bind-by-receipt proof for the racing agent |
| `AGENT.md` | Operator rules: tagging, caps, credential hygiene |
| `LICENSE` | MIT |

## License

MIT — see `LICENSE`.
