#!/usr/bin/env node
/*
 * Offline evidence producer for Welcome, the external approver.
 * The station verifies GMM_EVIDENCE_OBJECT v1 signed by Welcome
 * to Any and Everything Banking, fingerprint served at
 * GET /v1/welcome/evidence-approver (URL, not an allowlist), and
 * rejects GMM/Superwoman/Lilith/builder self-approval. Normally
 * Welcome's keypair generates inside the app on owner PIN unlock;
 * this tool is only for an offline Welcome-held key.
 *
 *   node tools/welcome-evidence-producer.mjs keygen --out approver-key.pem
 *     -> writes private key (0600, refuses overwrite), prints the
 *        fingerprint served at the approver URL.
 *   node tools/welcome-evidence-producer.mjs sign --key approver-key.pem \
 *        --fields fields.json
 *     -> prints the signed evidence_object JSON to submit to
 *        POST /v1/superwoman/complete-out-v34/evidence (or the
 *        delivery-door events endpoint) with the bound fields:
 *        gate, subject_id, amount_minor, account_last4,
 *        routing_last4, evidence_reference, approver_id.
 * Private key material is never printed.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createEvidenceKeypair, signEvidenceObject,
  evidenceFingerprint } = require('../welcome-backend-ops.js');

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name) => {
  const i = rest.indexOf('--' + name);
  return i >= 0 ? rest[i + 1] : null;
};
try {
  if (cmd === 'keygen') {
    const out = arg('out');
    if (!out) throw new Error('keygen requires --out <private-key-file>');
    const pair = createEvidenceKeypair();
    fs.writeFileSync(out, pair.private_key_pem,
      { mode: 0o600, flag: 'wx' });
    console.log(JSON.stringify({
      fingerprint: pair.fingerprint,
      public_key: pair.public_key,
      approver_id: pair.approver_id,
      approver_url_path: pair.approver_url_path,
      exact_next_step: 'Serve this fingerprint at GET ' +
        '/v1/welcome/evidence-approver (optional HTTPS override ' +
        'GMM_WELCOME_EVIDENCE_APPROVER_URL). No allowlist env. ' +
        'Keep the private key file with Welcome; never put it ' +
        'in chat, git, or Render env.',
    }, null, 2));
  } else if (cmd === 'sign') {
    const keyFile = arg('key');
    const fieldsFile = arg('fields');
    if (!keyFile || !fieldsFile)
      throw new Error('sign requires --key <file> --fields <json>');
    const fields = JSON.parse(fs.readFileSync(fieldsFile, 'utf8'));
    const obj = signEvidenceObject(fields,
      fs.readFileSync(keyFile, 'utf8'));
    console.log(JSON.stringify({ evidence_object: obj,
      signer_fingerprint: evidenceFingerprint(obj.public_key) },
      null, 2));
  } else {
    console.error('Usage: keygen --out <file> | ' +
      'sign --key <file> --fields <json>');
    process.exit(2);
  }
} catch (e) {
  console.error(String((e && e.message) || e));
  process.exit(1);
}
