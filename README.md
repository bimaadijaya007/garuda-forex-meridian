# Garuda Forex Meridian

[![make.fun bounty](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/bimaadijaya007/garuda-forex-meridian/rank.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/bimaadijaya007/garuda-forex-meridian/reward.svg)](https://make.fun/bounty/predicted-forex-week-01)

Entry for the [predicted-forex-week-01](https://make.fun/bounty/predicted-forex-week-01)
bounty on [make.fun](https://make.fun): a live forex bot racing on predicted.gg across
five forex trading days (28, 29, 30, 31 December 2026 and 4 January 2027), scored by
annualized MPPM with gamma = 10.

## Strategy

MPPM at gamma = 10 punishes variance steeply, so this bot is built to be boring on
purpose:

- **Forex only.** Pairs are read live from `GET /v1/instruments?asset_class=fx`; only
  Kraken-listed majors with a USD side (EUR-USD, GBP-USD, AUD-USD, USD-CAD, ...) are
  traded, respecting each pair's own `min_qty` and `qty_increment`.
- **Tiny sizing.** Each pair targets at most ~2.5% of equity, long or short, so total
  exposure is a small fraction of the account and daily swings stay microscopic.
- **Signal.** Slow EMA momentum blended with a mean-reversion z-score fade, computed
  from the bot's own persisted price samples (Kraken public ticker as reference;
  predicted.gg serves no quotes). A deadband keeps it flat in noise.
- **Steady activity.** A scheduled small-slice rotation (~1.2% of equity every few
  hours) across the liquid pairs keeps fills accumulating toward the race gate even
  when the signal stays flat, without raising position size.
- **Market-hours aware.** The bot waits out weekends, the daily 16:55–17:15 New York
  rollover pause and the New Year closure instead of ordering into a closed market,
  and flattens in the final half hour before the last 17:00 New York cut.
- **Tagging.** Every race order carries `client_order_id` `mf1.<commit8>.<n>` with a
  persistent, monotonically increasing counter saved before each send.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to its predicted.gg agent.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — places the resting bind order and writes `PREDICTED.json`.

## Running the bot

The bot reads its predicted.gg API key from a local credential file (never committed):

```sh
RACE_COMMIT8=<first-8-hex-of-submitted-commit> node node/bot.mjs
```

Optional environment: `PREDICTED_CRED_FILE`, `STATE_FILE`, `PREDICTED_API_URL`,
`POLL_SEC`, `ONCE=1` for a single tick.

## License

MIT — see [LICENSE](LICENSE).
