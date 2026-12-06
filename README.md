# Long Tail Scout

An autonomous agent that monitors the **long tail of Solana tokens** through the
CoinGecko API, scores every token it finds, and maintains a watchlist with a
transparent, fully reasoned decision log.

Built for the **Long Tail Hackathon** (Superteam × CoinGecko), **AI Agents track**.

## What it does

Every run, the agent:

1. Pulls Solana's trending pools and newest pools from the CoinGecko onchain API.
2. Keeps one entry per base token (its deepest pool).
3. Scores each token 0–100 from five explainable components:
   - **Liquidity depth** (30) — log-scaled reserve in USD
   - **Turnover** (20) — 24h volume relative to liquidity
   - **Momentum** (20) — 24h price change
   - **Buy/sell balance** (15) — share of buys in 24h transactions
   - **Maturity** (15) — pool age
4. Applies hard risk filters that override the score — sub-$5,000 liquidity,
   extreme sell pressure, or a fresh thin pool is an automatic **AVOID**.
5. Decides: score ≥ 65 → **WATCH**, 40–64 → **MONITOR**, otherwise **AVOID** —
   and appends every decision, with its reasons, to an append-only log.

The agent never trades. Its job is to watch, score, and explain — the decision
log is the product: any reader can audit *why* the agent flagged or rejected a
token, run by run.

## Run it

```bash
cp .env.example .env   # optional: add your CoinGecko Pro API key
node agent/agent.mjs   # writes data/latest.json, data/decisions.jsonl, docs/data.json
```

Open `docs/index.html` (or serve `docs/`) to see the dashboard.

## API key

- With `COINGECKO_API_KEY` set in `.env`, the agent uses the CoinGecko **Pro API**
  (`pro-api.coingecko.com`, header `x-cg-pro-api-key`) — this is where the
  hackathon Analyst plan key goes.
- Without a key, it falls back to the public GeckoTerminal API (CoinGecko's
  onchain product) with the same response shape and lower rate limits.
- **Never commit a real key.** `.env` is gitignored; a leaked key disqualifies
  the entry.

## Layout

- `agent/agent.mjs` — the agent (fetch → score → decide → log)
- `data/latest.json` — latest scored snapshot
- `data/decisions.jsonl` — append-only decision log (local, gitignored)
- `docs/` — static dashboard (`index.html` + generated `data.json`)

## Attribution

Data by Coingecko API. Prices and scores are research signals, not financial advice.

MIT License.
