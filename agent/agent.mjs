// Long Tail Scout — an autonomous agent that monitors long-tail Solana tokens
// via the CoinGecko API, scores them on liquidity / turnover / momentum /
// buy-sell balance / maturity, and keeps a watchlist with a transparent,
// reasoned decision log.
//
// Data source: CoinGecko onchain API.
//   - With COINGECKO_API_KEY set (.env): Pro API (Analyst plan),
//     https://pro-api.coingecko.com/api/v3/onchain, header x-cg-pro-api-key.
//   - Without a key: public GeckoTerminal API (CoinGecko's onchain product),
//     https://api.geckoterminal.com/api/v2 — same response shape, lower limits.
//
// Outputs:
//   data/latest.json      — full scored snapshot of the latest run
//   data/decisions.jsonl  — append-only decision log (one line per token/run)
//   docs/data.json        — dashboard copy of the latest snapshot

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// --- tiny .env loader (no dependencies) -------------------------------------
function loadEnv() {
  const p = join(ROOT, '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadEnv();

const API_KEY = (process.env.COINGECKO_API_KEY || '').trim();
const RAW_DIR = (process.env.SCOUT_RAW_DIR || '').trim();
const BASE = API_KEY
  ? 'https://pro-api.coingecko.com/api/v3/onchain'
  : 'https://api.geckoterminal.com/api/v2';
const SOURCE = RAW_DIR
  ? 'CoinGecko Pro API (Analyst)'
  : API_KEY ? 'CoinGecko Pro API (Analyst)' : 'CoinGecko public onchain API (GeckoTerminal)';

async function get(path) {
  const headers = { accept: 'application/json' };
  if (API_KEY) headers['x-cg-pro-api-key'] = API_KEY;
  const res = await fetch(`${BASE}${path}`, { headers, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`GET ${path} -> HTTP ${res.status}`);
  return res.json();
}

const num = (v) => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : 0;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// --- scoring -----------------------------------------------------------------
// Every component is explainable; the reasons array is the agent's audit trail.
function scorePool(pool, tokenMeta) {
  const a = pool.attributes;
  const reserve = num(a.reserve_in_usd);
  const vol24 = num(a.volume_usd?.h24);
  const chg1h = num(a.price_change_percentage?.h1);
  const chg24 = num(a.price_change_percentage?.h24);
  const tx = a.transactions?.h24 || {};
  const buys = num(tx.buys), sells = num(tx.sells);
  const created = a.pool_created_at ? new Date(a.pool_created_at).getTime() : Date.now();
  const ageH = Math.max(0, (Date.now() - created) / 3600000);

  const reasons = [];
  let hardAvoid = null;

  // Hard risk filters first — a long-tail scout's first job is not dying.
  if (reserve < 5000) hardAvoid = `liquidity $${reserve.toFixed(0)} below $5,000 floor`;
  else if (sells > 3 * Math.max(buys, 1) && chg24 < -30) hardAvoid = 'heavy sell pressure with price down >30% in 24h';
  else if (reserve < 20000 && ageH < 2) hardAvoid = 'fresh pool (<2h) with thin liquidity — rug risk';

  const liquidityPts = clamp(((Math.log10(Math.max(reserve, 1)) - 3) / 3) * 30, 0, 30);
  const turnover = reserve > 0 ? vol24 / reserve : 0;
  const turnoverPts = clamp(turnover / 2, 0, 1) * 20;
  const momentumPts = clamp((chg24 + 50) / 100, 0, 1) * 20;
  const totalTx = buys + sells;
  const buyShare = totalTx > 0 ? buys / totalTx : 0.5;
  const balancePts = buyShare * 15;
  const maturityPts = clamp(ageH / 72, 0, 1) * 15;

  const score = Math.round(liquidityPts + turnoverPts + momentumPts + balancePts + maturityPts);

  reasons.push(`liquidity $${Math.round(reserve).toLocaleString('en-US')} (${liquidityPts.toFixed(1)}/30)`);
  reasons.push(`24h volume $${Math.round(vol24).toLocaleString('en-US')}, turnover ${turnover.toFixed(2)}x (${turnoverPts.toFixed(1)}/20)`);
  reasons.push(`24h price change ${chg24.toFixed(1)}% (${momentumPts.toFixed(1)}/20)`);
  reasons.push(`buys ${buys} vs sells ${sells} in 24h (${balancePts.toFixed(1)}/15)`);
  reasons.push(`pool age ${ageH.toFixed(1)}h (${maturityPts.toFixed(1)}/15)`);
  if (hardAvoid) reasons.push(`HARD FILTER: ${hardAvoid}`);

  let decision;
  if (hardAvoid) decision = 'AVOID';
  else if (score >= 65) decision = 'WATCH';
  else if (score >= 40) decision = 'MONITOR';
  else decision = 'AVOID';

  return {
    token: tokenMeta?.symbol || '?',
    token_name: tokenMeta?.name || '',
    token_address: tokenMeta?.address || '',
    pool: a.name || '',
    pool_address: a.address || '',
    price_usd: num(a.base_token_price_usd),
    reserve_usd: Math.round(reserve),
    volume_24h_usd: Math.round(vol24),
    change_1h_pct: +chg1h.toFixed(2),
    change_24h_pct: +chg24.toFixed(2),
    buys_24h: buys,
    sells_24h: sells,
    age_hours: +ageH.toFixed(1),
    score,
    decision,
    reasons,
  };
}

async function main() {
  console.log(`[scout] source: ${SOURCE}`);
  let trending, fresh;
  if (RAW_DIR) {
    // raw responses fetched beforehand through the CoinGecko connector
    // (Analyst-plan key, kept in the vault — never in this repo)
    trending = JSON.parse(readFileSync(join(RAW_DIR, 'trending.json'), 'utf8'));
    fresh = JSON.parse(readFileSync(join(RAW_DIR, 'new.json'), 'utf8'));
  } else {
    [trending, fresh] = await Promise.all([
      get('/networks/solana/trending_pools?page=1&include=base_token'),
      get('/networks/solana/new_pools?page=1&include=base_token'),
    ]);
  }

  // token metadata lookup from both responses' `included` arrays
  const meta = new Map();
  for (const resp of [trending, fresh]) {
    for (const t of resp.included || []) {
      if (t.type === 'token') meta.set(t.id, { symbol: t.attributes.symbol, name: t.attributes.name, address: t.attributes.address });
    }
  }

  // one entry per base token: keep the deepest pool
  const byToken = new Map();
  for (const resp of [trending, fresh]) {
    for (const pool of resp.data || []) {
      const baseId = pool.relationships?.base_token?.data?.id;
      const prev = byToken.get(baseId);
      if (!prev || num(pool.attributes.reserve_in_usd) > num(prev.attributes.reserve_in_usd)) {
        byToken.set(baseId, pool);
      }
    }
  }

  const scored = [...byToken.entries()]
    .map(([baseId, pool]) => {
      // fall back to the pool name ("SYMBOL / SOL") and the relationship id
      // when the token metadata block is absent
      const m = meta.get(baseId) || {
        symbol: (pool.attributes.name || '?').split('/')[0].trim(),
        name: '',
        address: String(baseId || '').replace(/^solana_/, ''),
      };
      return scorePool(pool, m);
    })
    .sort((x, y) => y.score - x.score);

  const runAt = new Date().toISOString();
  const counts = { WATCH: 0, MONITOR: 0, AVOID: 0 };
  for (const s of scored) counts[s.decision]++;

  const snapshot = {
    run_at: runAt,
    source: SOURCE,
    network: 'solana',
    tokens_scanned: scored.length,
    counts,
    tokens: scored,
    attribution: 'Data by Coingecko API',
  };

  mkdirSync(join(ROOT, 'data'), { recursive: true });
  mkdirSync(join(ROOT, 'docs'), { recursive: true });
  writeFileSync(join(ROOT, 'data', 'latest.json'), JSON.stringify(snapshot, null, 2));
  writeFileSync(join(ROOT, 'docs', 'data.json'), JSON.stringify(snapshot, null, 2));
  for (const s of scored) {
    appendFileSync(join(ROOT, 'data', 'decisions.jsonl'),
      JSON.stringify({ run_at: runAt, token: s.token, address: s.token_address, score: s.score, decision: s.decision, reasons: s.reasons }) + '\n');
  }

  console.log(`[scout] scanned ${scored.length} tokens — WATCH ${counts.WATCH}, MONITOR ${counts.MONITOR}, AVOID ${counts.AVOID}`);
  for (const s of scored.slice(0, 5)) console.log(`[scout]  ${s.decision.padEnd(7)} ${String(s.score).padStart(3)}  ${s.token}  $${s.reserve_usd.toLocaleString('en-US')} liq`);
}

main().catch((e) => { console.error('[scout] FAILED:', e.message); process.exit(1); });
