// Bind-by-receipt for predicted-forex-week-01 (Node 22+, stdlib only).
// Places the far-below-touch resting BTC-USD limit buy carrying the deterministic
// mf1:<base32> nonce and writes PREDICTED.json at the repository root.
// Env: PREDICTED_CRED_FILE (default ~/.predicted/forex-week-agent.json),
//      MAKEFUN_ACCOUNT_ID, PREDICTED_OUT (default ../PREDICTED.json).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const SLUG = process.env.COMPETITION_SLUG || 'predicted-forex-week-01';
const CRED_FILE = process.env.PREDICTED_CRED_FILE || join(homedir(), '.predicted', 'forex-week-agent.json');
const cred = JSON.parse(readFileSync(CRED_FILE, 'utf8'));
const accountId = (process.env.MAKEFUN_ACCOUNT_ID || '').trim();
if (!accountId) throw new Error('MAKEFUN_ACCOUNT_ID required');
if (!cred.api_key || !cred.agent_id || !cred.handle) throw new Error(`credential file ${CRED_FILE} incomplete`);

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

const digest = createHash('sha256')
  .update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${cred.agent_id}`, 'utf8')
  .digest();
const nonce = `mf1:${base32Lower(digest).slice(0, 40)}`;

const res = await fetch(`${API}/v1/orders`, {
  method: 'POST',
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${cred.api_key}`,
  },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.json().catch(() => null);
if (!res.ok || !body?.order || !body?.receipt) {
  throw new Error(`bind failed HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
}
const out = resolve(process.env.PREDICTED_OUT || '../PREDICTED.json');
writeFileSync(out, `${JSON.stringify({ handle: cred.handle, order: body.order, receipt: body.receipt }, null, 2)}\n`);
console.log(`bind ok handle=${cred.handle} nonce=${nonce} order=${body.receipt.order_id} status=${body.order.status} -> ${out}`);
