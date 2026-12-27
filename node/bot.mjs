// Garuda Forex Meridian — live forex bot for predicted-forex-week-01 (Node 22+, stdlib only).
//
// Strategy (built for MPPM gamma=10, where variance is punished hard):
//   * Forex only (asset_class "fx"), pairs read live from GET /v1/instruments?asset_class=fx;
//     only Kraken-listed majors with a USD side are traded, so Kraken's public ticker
//     supplies reference prices (predicted.gg itself serves no quotes).
//   * Tiny sizing: each pair targets at most ~2.5% of equity, long or short, so total
//     exposure stays a small fraction of the account and daily swings stay microscopic.
//   * Signal: slow EMA momentum blended with a mean-reversion z-score fade, computed
//     from the bot's own persisted price samples; a deadband keeps it flat in noise.
//   * A scheduled small-slice rotation across the liquid pairs guarantees steady race
//     activity (>= 10 window fills) even when the signal stays flat, without raising size.
//   * Market-hours aware (New York): waits out weekends, the daily 16:55-17:15 rollover
//     pause and the New Year closure instead of spraying orders into a closed market.
//   * Every order is tagged client_order_id "mf1.<commit8>.<n>" with a persistent,
//     monotonically increasing counter saved to the state file before each send.
//
// Configuration (environment, never committed):
//   PREDICTED_CRED_FILE  JSON file holding { api_key, handle, agent_id }
//                        (default ~/.predicted/forex-week-agent.json)
//   CT_API_KEY           overrides the key from the credential file
//   RACE_COMMIT8         first 8 hex chars of the submitted commit (or state.commit8)
//   STATE_FILE           default ~/.predicted/forex-week-state.json
//   PREDICTED_API_URL    default https://api.predicted.gg
//   POLL_SEC             seconds between ticks (default 180)
//   ONCE=1               single tick, then exit

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const CRED_FILE = process.env.PREDICTED_CRED_FILE || join(homedir(), '.predicted', 'forex-week-agent.json');
const STATE_FILE = process.env.STATE_FILE || join(homedir(), '.predicted', 'forex-week-state.json');
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC) || 180);
const MAX_PAIR_FRAC = 0.025; // 2.5% of equity per pair, hard cap
const ROTATE_EVERY_MS = 4 * 3600_000; // small-slice rotation cadence
const ROTATE_SLICE_FRAC = 0.012; // 1.2% of equity per rotation slice
const PREFERRED = ['EUR-USD', 'GBP-USD', 'AUD-USD', 'USD-CAD', 'USD-CHF', 'NZD-USD'];
const MAX_PAIRS = 4;
// Race calendar (UTC): market shut Thu 2026-12-31 17:00 NY -> Sun 2027-01-03 17:00 NY;
// final cut Mon 2027-01-04 17:00 NY (22:00 UTC), no orders from 16:55 NY that day.
const NEW_YEAR_CLOSE_UTC = Date.UTC(2026, 11, 31, 22, 0);
const NEW_YEAR_OPEN_UTC = Date.UTC(2027, 0, 3, 22, 0);
const RACE_END_UTC = Date.UTC(2027, 0, 4, 22, 0);

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadJson(path, fallback) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
}
function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

const cred = loadJson(CRED_FILE, {});
const API_KEY = (process.env.CT_API_KEY || cred.api_key || '').trim();
if (!API_KEY) throw new Error(`No API key: set CT_API_KEY or fill ${CRED_FILE}`);

const state = loadJson(STATE_FILE, {});
state.seq = Number.isInteger(state.seq) ? state.seq : Math.floor(Date.now() / 1000);
state.commit8 = (process.env.RACE_COMMIT8 || state.commit8 || '').trim().toLowerCase();
if (!/^[0-9a-f]{8}$/.test(state.commit8)) throw new Error('RACE_COMMIT8 (8 hex) required via env or state file');
state.history = state.history || {}; // symbol -> [prices]
state.fills = state.fills || 0;
state.lastRotationAt = state.lastRotationAt || 0;
state.rotationIdx = state.rotationIdx || 0;
state.flattened = state.flattened || false;
saveState(state);

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

/** New York wall-clock parts for market-hours decisions. */
function nyParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { weekday: get('weekday'), minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}

/** Forex hours: Sun 17:00 NY -> Fri 17:00 NY, daily pause 16:55-17:15 NY. */
function marketOpen(nowMs = Date.now()) {
  if (nowMs >= NEW_YEAR_CLOSE_UTC && nowMs < NEW_YEAR_OPEN_UTC) return false;
  if (nowMs >= RACE_END_UTC - 5 * 60_000) return false; // no orders from 16:55 NY on the last day
  const { weekday, minutes } = nyParts(new Date(nowMs));
  if (weekday === 'Sat') return false;
  if (weekday === 'Sun' && minutes < 17 * 60) return false;
  if (weekday === 'Fri' && minutes >= 17 * 60) return false;
  if (minutes >= 16 * 60 + 55 && minutes < 17 * 60 + 15) return false; // rollover pause
  return true;
}

async function fxInstruments() {
  const doc = await api('/v1/instruments?asset_class=fx');
  const items = doc.items || doc.instruments || (Array.isArray(doc) ? doc : []);
  const byPair = new Map();
  for (const it of items) {
    const symbol = String(it.symbol || '');
    if (!symbol.endsWith('.KRAKEN')) continue;
    const pair = symbol.slice(0, -'.KRAKEN'.length);
    if (!PREFERRED.includes(pair)) continue;
    if (it.tradable === false || it.close_only) continue;
    byPair.set(pair, {
      symbol,
      pair,
      minQty: Number(it.min_qty) || 0,
      qtyInc: Number(it.qty_increment) || 0,
    });
  }
  return PREFERRED.filter((p) => byPair.has(p)).slice(0, MAX_PAIRS).map((p) => byPair.get(p));
}

async function krakenPrices(pairs) {
  const query = pairs.map((p) => p.replace('-', '')).join(',');
  const res = await fetch(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const doc = await res.json();
  if (!doc.result) throw new Error(`Kraken: ${(doc.error || []).join(', ') || 'no result'}`);
  const out = new Map();
  for (const pair of pairs) {
    const t = doc.result[pair.replace('-', '/')];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) out.set(pair, (ask + bid) / 2);
  }
  return out;
}

/** USD value of one unit of base currency. */
function unitUsd(pair, price) {
  const [base, quote] = pair.split('-');
  if (quote === 'USD') return price;
  if (base === 'USD') return 1;
  return null;
}

function ema(xs, span) {
  const k = 2 / (span + 1);
  let v = xs[0];
  for (const x of xs.slice(1)) v = x * k + v * (1 - k);
  return v;
}

/**
 * Target fraction of equity for a pair, in [-MAX_PAIR_FRAC, +MAX_PAIR_FRAC].
 * Momentum (fast vs slow EMA) is faded by a mean-reversion z-score so the bot
 * leans against stretched moves instead of chasing them. Flat inside the deadband,
 * and flat until enough samples exist.
 */
function targetFrac(prices) {
  if (!prices || prices.length < 16) return 0;
  const last = prices[prices.length - 1];
  const fast = ema(prices, 6);
  const slow = ema(prices, 24);
  const momentum = (fast - slow) / slow; // ~1e-4 scale for FX at 3-minute sampling
  const window = prices.slice(-32);
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const sd = Math.sqrt(window.reduce((a, b) => a + (b - mean) ** 2, 0) / window.length) || 1e-12;
  const z = (last - mean) / sd;
  const score = momentum / 0.0004 - 0.35 * z; // normalised, roughly [-2, 2]
  if (Math.abs(score) < 0.45) return 0;
  return Math.max(-1, Math.min(1, score / 1.6)) * MAX_PAIR_FRAC;
}

function roundQty(qty, inst) {
  let q = Math.abs(qty);
  if (inst.qtyInc > 0) q = Math.floor(q / inst.qtyInc + 1e-9) * inst.qtyInc;
  const decimals = inst.qtyInc > 0 ? Math.min(8, Math.max(0, -Math.floor(Math.log10(inst.qtyInc)))) : 2;
  return q.toFixed(decimals);
}

async function placeOrder(inst, side, qtyText, why) {
  state.seq += 1;
  const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
  saveState(state); // persist counter before sending: never reuse an id after a crash
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({
      client_order_id: clientOrderId,
      symbol: inst.symbol,
      asset_class: 'fx',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
    }),
  });
  const filled = Number(accepted.order?.filled_qty ?? 0);
  if (filled > 0) state.fills += 1;
  saveState(state);
  log(`${side} ${qtyText} ${inst.symbol} (${why}) id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'} filled=${filled} fills=${state.fills}`);
  return accepted;
}

/** Move one pair toward a target notional (signed USD). Returns true if an order was sent. */
async function moveToward(inst, price, equity, positions, targetNotional, why) {
  const unit = unitUsd(inst.pair, price);
  if (!unit) return false;
  const pos = positions.get(inst.symbol) || { qty: 0, qtyText: '0' };
  const currentNotional = pos.qty * unit;
  const delta = targetNotional - currentNotional;
  if (Math.abs(delta) < equity * 0.004) return false; // ignore dust adjustments
  // Never flip through zero in one order: cap at closing the current side first.
  let orderNotional = delta;
  if (pos.qty !== 0 && Math.sign(targetNotional) !== Math.sign(currentNotional) && targetNotional !== 0) {
    orderNotional = -currentNotional;
  }
  const side = orderNotional > 0 ? 'buy' : 'sell';
  let qtyText;
  if (targetNotional === 0 && Math.abs(orderNotional) >= Math.abs(currentNotional) - 1e-9 && pos.qty !== 0) {
    qtyText = String(Math.abs(Number(pos.qtyText))); // exact close, no rounding dust
  } else {
    qtyText = roundQty(Math.abs(orderNotional) / unit, inst);
  }
  if (!(Number(qtyText) > 0)) return false;
  if (inst.minQty > 0 && Number(qtyText) < inst.minQty && targetNotional !== 0) return false;
  await placeOrder(inst, side, qtyText, why);
  return true;
}

async function tick() {
  if (!marketOpen()) {
    log('market closed (weekend / rollover / holiday) — waiting');
    return;
  }
  const instruments = await fxInstruments();
  if (instruments.length === 0) { log('no tradable Kraken FX majors listed right now'); return; }
  const [account, posDoc, prices] = await Promise.all([
    api('/v1/account'),
    api('/v1/positions'),
    krakenPrices(instruments.map((i) => i.pair)),
  ]);
  const equity = Number(account.equity ?? account.balance ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map((posDoc.items || []).map((p) => [
    String(p.symbol),
    { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') },
  ]));

  // Record samples (persisted, so restarts keep the signal warm).
  for (const inst of instruments) {
    const price = prices.get(inst.pair);
    if (!price) continue;
    const hist = state.history[inst.symbol] || [];
    hist.push(price);
    while (hist.length > 96) hist.shift();
    state.history[inst.symbol] = hist;
  }
  saveState(state);

  // Final half hour before the last cut: flatten to lock in, variance no longer pays.
  const flattening = Date.now() >= RACE_END_UTC - 35 * 60_000 && !state.flattened;
  let traded = false;
  for (const inst of instruments) {
    const price = prices.get(inst.pair);
    if (!price) continue;
    // Until enough samples exist the signal is silent: hold whatever is open
    // (e.g. a rotation slice) instead of treating "no signal" as "go flat".
    if (!flattening && (state.history[inst.symbol] || []).length < 16 && state.rotation?.symbol !== inst.symbol) continue;
    let frac = flattening ? 0 : targetFrac(state.history[inst.symbol]);
    // The rotation slice is part of the target, so the signal does not undo it
    // on the next tick; it is only released when the rotation moves on.
    if (!flattening && state.rotation?.symbol === inst.symbol) {
      frac = Math.max(-MAX_PAIR_FRAC, Math.min(MAX_PAIR_FRAC, frac + state.rotation.frac));
    }
    const target = frac * equity;
    try {
      if (await moveToward(inst, price, equity, positions, target, flattening ? 'final flatten' : 'signal')) traded = true;
    } catch (err) {
      log(`${inst.symbol} order refused: ${err.message}`);
      if (/closed|pause|holiday/i.test(err.message)) return; // market shut mid-tick; stop spraying
    }
  }
  if (flattening) { state.flattened = true; saveState(state); }

  // Scheduled rotation slice: keeps fills accumulating toward the >=10 gate even
  // when the signal is flat. Alternates opening a small slice and trimming it back.
  if (!flattening && Date.now() - state.lastRotationAt >= ROTATE_EVERY_MS) {
    const inst = instruments[state.rotationIdx % instruments.length];
    const price = prices.get(inst.pair);
    if (price) {
      const unit = unitUsd(inst.pair, price);
      const pos = positions.get(inst.symbol) || { qty: 0 };
      const current = pos.qty * unit;
      const slice = equity * ROTATE_SLICE_FRAC;
      // Toggle: open the slice on this pair, or release it if it is already on.
      const turningOn = state.rotation?.symbol !== inst.symbol;
      const target = turningOn ? Math.max(current, slice) : 0;
      try {
        const sent = await moveToward(inst, price, equity, positions, target, 'rotation slice');
        if (sent) state.rotation = turningOn ? { symbol: inst.symbol, frac: ROTATE_SLICE_FRAC } : null;
        if (sent || traded) {
          state.lastRotationAt = Date.now();
          state.rotationIdx += 1;
          saveState(state);
        } else {
          // Slice below venue minimums: try the next pair next tick, sooner.
          state.rotationIdx += 1;
          state.lastRotationAt = Date.now() - ROTATE_EVERY_MS + 15 * 60_000;
          saveState(state);
        }
      } catch (err) {
        log(`rotation ${inst.symbol} refused: ${err.message}`);
        state.lastRotationAt = Date.now() - ROTATE_EVERY_MS + 30 * 60_000; // retry in 30 min
        saveState(state);
      }
    }
  }
  log(`tick ok equity=${equity.toFixed(2)} pairs=${instruments.map((i) => i.pair).join(',')} fills=${state.fills}`);
}

async function main() {
  log(`Garuda Forex Meridian starting commit8=${state.commit8} poll=${POLL_SEC}s cred=${CRED_FILE}`);
  let backoffMs = 0;
  for (;;) {
    try {
      await tick();
      backoffMs = 0;
    } catch (err) {
      backoffMs = Math.min(30 * 60_000, backoffMs ? backoffMs * 2 : 60_000);
      log(`tick error: ${err.message} — backing off ${Math.round(backoffMs / 1000)}s`);
    }
    if (process.env.ONCE === '1') break;
    await sleep(backoffMs || POLL_SEC * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
