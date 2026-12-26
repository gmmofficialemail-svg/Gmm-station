'use strict';
/* Free persistence for Welcome/GMM station state.
 * Render Free has no persistent disk. This syncs the station state,
 * AES-256-GCM encrypted, to an owner-configured HTTPS object/KV
 * endpoint (any free-tier store that supports GET/PUT with a bearer
 * token). Values live only in Render env; this module reports names
 * and status only. Readiness counts persistence ONLY after a real
 * write+read-back round trip verifies the stored hash - never on
 * configuration alone. */
const crypto = require('node:crypto');

const ENV_NAMES = ['GMM_STATE_SYNC_URL', 'GMM_STATE_SYNC_TOKEN',
  'GMM_STATE_ENCRYPTION_KEY'];

function syncKey(env = process.env) {
  const raw = String(env.GMM_STATE_ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  let buf = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) buf = Buffer.from(raw, 'hex');
  else { try { buf = Buffer.from(raw, 'base64'); } catch {} }
  return buf && buf.length === 32 ? buf : null;
}
function syncConfig(env = process.env) {
  const url = String(env.GMM_STATE_SYNC_URL || '').trim();
  const token = String(env.GMM_STATE_SYNC_TOKEN || '').trim();
  const key = syncKey(env);
  const missing = [];
  if (!/^https:\/\//i.test(url)) missing.push('GMM_STATE_SYNC_URL');
  if (!token) missing.push('GMM_STATE_SYNC_TOKEN');
  if (!key) missing.push('GMM_STATE_ENCRYPTION_KEY');
  return { configured: missing.length === 0, missing_env_names: missing,
    env_names: [...ENV_NAMES], url: missing.length ? null : url,
    token: missing.length ? null : token, key };
}
function encryptState(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'),
    cipher.final()]);
  return JSON.stringify({ type: 'GMM_STATE_SYNC', version: 1,
    alg: 'aes-256-gcm', iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    ciphertext: ct.toString('base64url'),
    sha256: crypto.createHash('sha256').update(plaintext).digest('hex'),
    updated_at: new Date().toISOString() });
}
function decryptState(envelopeJson, key) {
  const e = JSON.parse(envelopeJson);
  if (!e || e.type !== 'GMM_STATE_SYNC' || e.version !== 1 ||
      e.alg !== 'aes-256-gcm') throw new Error('STATE_SYNC_BAD_ENVELOPE');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key,
    Buffer.from(e.iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(e.tag, 'base64url'));
  const pt = Buffer.concat([
    decipher.update(Buffer.from(e.ciphertext, 'base64url')),
    decipher.final()]).toString('utf8');
  const hash = crypto.createHash('sha256').update(pt).digest('hex');
  if (hash !== e.sha256) throw new Error('STATE_SYNC_HASH_MISMATCH');
  return { plaintext: pt, sha256: hash, updated_at: e.updated_at || null };
}
async function syncPush(plaintext, env = process.env, fetchFn = fetch) {
  const c = syncConfig(env);
  if (!c.configured) return { ok: false, configured: false,
    missing_env_names: c.missing_env_names };
  const body = encryptState(plaintext, c.key);
  const put = await fetchFn(c.url, { method: 'PUT',
    headers: { Authorization: 'Bearer ' + c.token,
      'Content-Type': 'application/json' }, body });
  if (!put.ok) return { ok: false, configured: true,
    error: 'STATE_SYNC_PUT_' + put.status };
  const got = await fetchFn(c.url, { method: 'GET',
    headers: { Authorization: 'Bearer ' + c.token } });
  if (!got.ok) return { ok: false, configured: true,
    error: 'STATE_SYNC_GET_' + got.status };
  const back = decryptState(await got.text(), c.key);
  const want = crypto.createHash('sha256').update(plaintext).digest('hex');
  return { ok: back.sha256 === want, configured: true,
    verified_round_trip: back.sha256 === want, sha256: want };
}
async function syncPull(env = process.env, fetchFn = fetch) {
  const c = syncConfig(env);
  if (!c.configured) return { ok: false, configured: false,
    missing_env_names: c.missing_env_names };
  const got = await fetchFn(c.url, { method: 'GET',
    headers: { Authorization: 'Bearer ' + c.token } });
  if (got.status === 404) return { ok: false, configured: true,
    empty: true };
  if (!got.ok) return { ok: false, configured: true,
    error: 'STATE_SYNC_GET_' + got.status };
  const back = decryptState(await got.text(), c.key);
  return { ok: true, configured: true, plaintext: back.plaintext,
    sha256: back.sha256, updated_at: back.updated_at };
}
function syncView(env = process.env, verified = false) {
  const c = syncConfig(env);
  return { free_persistence_sync: true, configured: c.configured,
    missing_env_names: c.missing_env_names, env_names: [...ENV_NAMES],
    verified_round_trip: !!verified,
    survives_deploy_restart: !!(c.configured && verified),
    encryption: 'aes-256-gcm', paid_disk_required: false,
    exact_next_step: c.configured
      ? (verified ? null
        : 'State sync configured; readiness flips only after a verified write+read-back round trip.')
      : 'Set ' + c.missing_env_names.join(' + ') +
        ' in Render env (free HTTPS object/KV store, GET/PUT + bearer; 32-byte hex/base64 encryption key). Names only here; values never in chat or code.' };
}
module.exports = { ENV_NAMES, syncConfig, syncKey, encryptState,
  decryptState, syncPush, syncPull, syncView };
