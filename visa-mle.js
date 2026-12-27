'use strict';
/*
 * Visa Message Level Encryption (MLE) - JWE compact serialization.
 *
 * VisaNet Connect MLE wraps the JSON payload in a JWE: the content
 * encryption key is wrapped with RSA-OAEP-256 to the recipient
 * certificate and the payload is encrypted with AES-GCM
 * (A128GCM / A256GCM), with the key id in the protected header.
 *
 * Key material arrives only via environment (never in code):
 *   GMM_VISA_MLE_KEY_ID            key id Visa issued for the cert
 *   GMM_VISA_MLE_PRIVATE_KEY_PEM   our MLE private key (decrypt)
 *   GMM_VISA_MLE_CLIENT_CERT_PEM   our MLE client certificate
 *   GMM_VISA_MLE_SERVER_CERT_PEM   Visa MLE server certificate
 *                                  (encrypt responses to Visa)
 * Plain failure, never a guess: no key material configured ->
 * MLE_NOT_CONFIGURED; undecryptable payload -> MLE_DECRYPT_FAILED.
 * Nothing here logs or returns key material or plaintext payloads
 * beyond the decrypted object handed back to the caller.
 */
const crypto = require('node:crypto');

const MLE_ENV = Object.freeze([
  'GMM_VISA_MLE_KEY_ID', 'GMM_VISA_MLE_PRIVATE_KEY_PEM',
  'GMM_VISA_MLE_CLIENT_CERT_PEM', 'GMM_VISA_MLE_SERVER_CERT_PEM',
]);
const SUPPORTED_ALG = Object.freeze({
  'RSA-OAEP-256': crypto.constants.RSA_PKCS1_OAEP_PADDING,
  'RSA-OAEP': crypto.constants.RSA_PKCS1_OAEP_PADDING,
});
const OAEP_HASH = Object.freeze({
  'RSA-OAEP-256': 'sha256', 'RSA-OAEP': 'sha1',
});
const SUPPORTED_ENC = Object.freeze({
  A128GCM: { keyBytes: 16, cipher: 'aes-128-gcm' },
  A256GCM: { keyBytes: 32, cipher: 'aes-256-gcm' },
});

function has(env, name) {
  return !!(env && env[name] && String(env[name]).trim());
}
function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}
function unb64url(str) {
  return Buffer.from(String(str), 'base64url');
}

function mleConfig(env = process.env) {
  return {
    key_id_configured: has(env, 'GMM_VISA_MLE_KEY_ID'),
    private_key_configured: has(env, 'GMM_VISA_MLE_PRIVATE_KEY_PEM'),
    client_cert_configured: has(env, 'GMM_VISA_MLE_CLIENT_CERT_PEM'),
    server_cert_configured: has(env, 'GMM_VISA_MLE_SERVER_CERT_PEM'),
    decrypt_ready: has(env, 'GMM_VISA_MLE_PRIVATE_KEY_PEM'),
    encrypt_ready: has(env, 'GMM_VISA_MLE_SERVER_CERT_PEM'),
    supported_alg: Object.keys(SUPPORTED_ALG),
    supported_enc: Object.keys(SUPPORTED_ENC),
    secrets_in_code: false,
  };
}

function parsePrivateKey(pem) {
  try {
    const key = crypto.createPrivateKey(String(pem));
    return key.asymmetricKeyType === 'rsa' ? key : null;
  } catch { return null; }
}
function parsePublicKey(pemOrCert) {
  try {
    const key = crypto.createPublicKey(String(pemOrCert));
    return key.asymmetricKeyType === 'rsa' ? key : null;
  } catch { return null; }
}

/*
 * Decrypt a JWE compact string with the MLE private key from env.
 * Returns { ok:true, payload } or { ok:false, error } - plain
 * failure codes only, no key or plaintext leakage in errors.
 */
function decryptMlePayload(compact, env = process.env) {
  if (!has(env, 'GMM_VISA_MLE_PRIVATE_KEY_PEM')) {
    return { ok: false, error: 'MLE_NOT_CONFIGURED' };
  }
  const privateKey = parsePrivateKey(env.GMM_VISA_MLE_PRIVATE_KEY_PEM);
  if (!privateKey) return { ok: false, error: 'MLE_KEY_INVALID' };
  const parts = String(compact || '').trim().split('.');
  if (parts.length !== 5) {
    return { ok: false, error: 'MLE_DECRYPT_FAILED' };
  }
  const [protectedB64, encryptedKeyB64, ivB64, ciphertextB64, tagB64] =
    parts;
  let header;
  try {
    header = JSON.parse(unb64url(protectedB64).toString('utf8'));
  } catch { return { ok: false, error: 'MLE_DECRYPT_FAILED' }; }
  const enc = SUPPORTED_ENC[header.enc];
  if (!SUPPORTED_ALG[header.alg] || !enc) {
    return { ok: false, error: 'MLE_ALGORITHM_NOT_SUPPORTED' };
  }
  // If Visa issued us a key id and the header names one, they must
  // match; a payload encrypted for another key is not ours to open.
  if (has(env, 'GMM_VISA_MLE_KEY_ID') && header.kid &&
      String(header.kid) !== String(env.GMM_VISA_MLE_KEY_ID).trim()) {
    return { ok: false, error: 'MLE_KEY_ID_MISMATCH' };
  }
  let cek;
  try {
    cek = crypto.privateDecrypt({
      key: privateKey,
      padding: SUPPORTED_ALG[header.alg],
      oaepHash: OAEP_HASH[header.alg],
    }, unb64url(encryptedKeyB64));
  } catch { return { ok: false, error: 'MLE_DECRYPT_FAILED' }; }
  if (cek.length !== enc.keyBytes) {
    return { ok: false, error: 'MLE_DECRYPT_FAILED' };
  }
  try {
    const decipher = crypto.createDecipheriv(
      enc.cipher, cek, unb64url(ivB64));
    decipher.setAAD(Buffer.from(protectedB64, 'ascii'));
    decipher.setAuthTag(unb64url(tagB64));
    const plaintext = Buffer.concat([
      decipher.update(unb64url(ciphertextB64)), decipher.final(),
    ]).toString('utf8');
    return { ok: true, payload: JSON.parse(plaintext),
      key_id: header.kid || null };
  } catch { return { ok: false, error: 'MLE_DECRYPT_FAILED' }; }
}

/*
 * Encrypt a JSON payload to Visa's MLE server certificate from env
 * (RSA-OAEP-256 + A256GCM, key id in the protected header when
 * configured). Plain failure when the server cert slot is empty.
 */
function encryptMlePayload(payload, env = process.env) {
  if (!has(env, 'GMM_VISA_MLE_SERVER_CERT_PEM')) {
    return { ok: false, error: 'MLE_NOT_CONFIGURED' };
  }
  const publicKey = parsePublicKey(env.GMM_VISA_MLE_SERVER_CERT_PEM);
  if (!publicKey) return { ok: false, error: 'MLE_KEY_INVALID' };
  const header = { alg: 'RSA-OAEP-256', enc: 'A256GCM' };
  if (has(env, 'GMM_VISA_MLE_KEY_ID')) {
    header.kid = String(env.GMM_VISA_MLE_KEY_ID).trim();
  }
  const protectedB64 = b64url(Buffer.from(JSON.stringify(header)));
  const cek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', cek, iv);
  cipher.setAAD(Buffer.from(protectedB64, 'ascii'));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
    cipher.final(),
  ]);
  const encryptedKey = crypto.publicEncrypt({
    key: publicKey,
    padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256',
  }, cek);
  return { ok: true, jwe: [
    protectedB64, b64url(encryptedKey), b64url(iv),
    b64url(ciphertext), b64url(cipher.getAuthTag()),
  ].join('.') };
}

module.exports = {
  MLE_ENV, mleConfig, decryptMlePayload, encryptMlePayload,
  parsePrivateKey, parsePublicKey,
};
