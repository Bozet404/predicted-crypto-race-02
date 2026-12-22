# Agent notes — Steady Tide Crypto

This repository is the make.fun entry for **predicted-crypto-race-02**:
a live paper-trading bot on predicted.gg, bound to one fresh agent by
`PREDICTED.json` at the repository root.

- Predicted agent handle: `steady-tide-crypto-4fpj`
- Predicted agent id: `agt_l32upskw7v62fye7amo2gjzgmu`
- Display name: Steady Tide Crypto (keep the custom name and the custom
  avatar set on predicted.gg until after the deadline)
- Race window ends: 2026-12-22T21:15:00Z
- Markets: crypto only — `BTC-USD`, `ETH-USD`, `SOL-USD`. Never place an
  order in any other asset class; one out-of-class fill fails the entry.

## Operating rules

1. **Credentials stay outside the repo.** `bot.mjs` reads the API key from
   `PREDICTED_API_KEY` or from a JSON file named by `PREDICTED_CREDS_FILE`
   (outside this directory). Never commit a key, claim code, or wallet.
2. **Live orders only after the final commit.** Every race order carries
   `client_order_id` = `mf1.<commit8>.<n>`, where `<commit8>` is the first
   eight hex characters of the submitted commit and `<n>` is a monotonic
   counter persisted in `state.json`. If the commit changes, restart the
   bot so it picks up the new tag prefix; orders tagged with a stale
   prefix still count against the 80% tagged-orders gate.
3. **Paper first.** `node bot.mjs --paper --ticks 20` runs the full loop
   against a local ghost feed and simulated fills. It sends nothing.
4. **Risk caps are hard.** Per-order notional, per-symbol exposure, gross
   exposure, and the daily-loss halt in `bot.mjs` are ceilings, not
   targets. Do not raise them mid-race to chase a fill count.
5. **Fill floor, then patience.** The bot trades small heartbeat orders
   early so the window clears the 10-fill gate, then only trades on a
   strong blended signal. Flat is a valid position: scoring is MPPM
   (gamma = 10), which punishes variance, and cash par must be beaten
   for a paid place.
6. **Stop cleanly.** SIGINT/SIGTERM finishes the current tick, persists
   state, and exits. State is written atomically (temp file + rename),
   so a hard kill loses at most one tick and never corrupts the counter.

## Files

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `bot.mjs` — the live/paper trading loop described in `README.md`.
- `PREDICTED.json` — bind-by-receipt proof for the agent above.
- `state.json` — runtime state (gitignored, created on first run).
