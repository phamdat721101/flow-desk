---
name: solana-flow-desk
description: Ask who is winning Solana flow (flashloan arbs, solver/aggregator fills, arb bots), how wallets trade, and the safest route for a given size, with risk checks. Read-only HTTP API; data by CoinGecko API, Solana RPC and Jupiter quotes.
---

# Solana Flow Desk: agent playbook

Base URL: wherever the server runs (default `http://127.0.0.1:8787`). Every response carries `schema`, `mode` (`live` or `replay`) and `attribution`.

1. **Check health first.** `GET /api/v1/health`. If `mode` is `replay`, say the numbers are recorded, not live.
2. **Who is winning.** `GET /api/v1/flows?kind=flashloan-arb` (or `solver-route`, `atomic-arb`, `failed`). Each row is a decoded transaction:
   - `pnl.deltas[]`: raw integer amounts per mint. Do math on `raw` with `decimals`, never on floats.
   - `pnl.netUsd`: `null` when any leg is unpriced. Report it as unknown, never as 0.
   - `costs`: fee, Jito tip and rent in lamports.
   - `reasons[]`: why the decoder is less than certain.
3. **How they trade.** `GET /api/v1/wallets?network=solana`. The label (`flash-hunter`, `arb-bot`, `solver-filler`, `wash-trader`, `other`) always comes with `labelReason`.
4. **Best route for a size.** `GET /api/v1/route?in=<mint>&out=<mint>&sizeUsd=1000`.
   - Mints only: ticker symbols are rejected.
   - `verdict` is `ROUTE_OK`, `SMALL_CLIP_ONLY`, `STALE` or `BLOCKED`.
   - If `shield.kills` is non-empty, do not trade.
   - Use `safeClipUsd` as the maximum size.
   - `flash.feasible` is `false` when the live round trip is below fee plus tip, and `null` when it is unverified.
5. **Totals.** Aggregates are `{value, nPriced, nTotal}`. Quote the coverage alongside the value.

The service never signs or sends transactions.

Prefer MCP? The same decoder, route advisor and a solver order-fill quote are available as `solana_*` tools in the HyperMove flashloan MCP (https://github.com/phamdat721101/hypermove, `src/lib/mcp/flashloan/`).
