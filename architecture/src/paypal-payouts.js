import { createHash, createVerify } from 'node:crypto';

const SANDBOX_URL = 'https://api-m.sandbox.paypal.com';
const LIVE_URL = 'https://api-m.paypal.com';
const PAYPAL_PROVIDER_ID = 'paypal-payouts';
export const PAYPAL_PAYOUT_PURPOSES = Object.freeze(['AWARDS','PRIZES','DONATIONS','GOODS','SERVICES','REBATES','CASHBACK','DISCOUNTS','NON_GOODS_OR_SERVICES']);
const certificateCache = new Map();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(buffer)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function minorToDecimal(amountMinor) {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) throw new Error('PAYPAL_AMOUNT_INVALID');
  return (amountMinor / 100).toFixed(2);
}
function decimalToMinor(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match) return null;
  const minor = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}
function header(headers, name) {
  const key = Object.keys(headers ?? {}).find(k => k.toLowerCase() === name);
  return key ? String(headers[key]) : '';
}
function safeErrorCode(body, status) {
  const code = String(body?.name ?? body?.details?.[0]?.issue ?? body?.error ?? 'REQUEST_FAILED').replace(/[^A-Z0-9_]/gi, '_').slice(0, 80);
  return `PAYPAL_HTTP_${status}_${code}`;
}

/**
 * PayPal Payouts API adapter. This is a payout destination provider, not an
 * institution/bank rail and not a card/payment processor. It is injected into
 * the existing Superwoman delivery lifecycle.
 */
export class PayPalPayoutAdapter {
  constructor({ clientId, clientSecret, environment = 'sandbox', webhookId, fetchImpl = globalThis.fetch, clock = () => Date.now() } = {}) {
    if (!clientId || !clientSecret) throw new Error('PAYPAL_API_CREDENTIALS_REQUIRED');
    if (!['sandbox', 'live'].includes(environment)) throw new Error('PAYPAL_ENVIRONMENT_INVALID');
    if (typeof fetchImpl !== 'function') throw new Error('PAYPAL_FETCH_REQUIRED');
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.environment = environment;
    this.webhookId = webhookId ?? null;
    this.fetch = fetchImpl;
    this.clock = clock;
    this.baseUrl = environment === 'live' ? LIVE_URL : SANDBOX_URL;
    this.token = null;
    this.tokenExpiresAt = 0;
    this.providerId = PAYPAL_PROVIDER_ID;
    this.providerType = 'payout';
  }

  async accessToken() {
    if (this.token && this.tokenExpiresAt - this.clock() > 60_000) return this.token;
    const auth = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const response = await this.fetch(`${this.baseUrl}/v1/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${auth}`, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials'
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || typeof body.access_token !== 'string' || !Number.isFinite(Number(body.expires_in))) {
      throw new Error(safeErrorCode(body, response.status));
    }
    this.token = body.access_token;
    this.tokenExpiresAt = this.clock() + Number(body.expires_in) * 1000;
    return this.token;
  }

  async request(path, { method = 'GET', body, headers = {} } = {}) {
    const token = await this.accessToken();
    const response = await this.fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(safeErrorCode(payload, response.status));
      error.status = response.status;
      error.providerBody = payload;
      throw error;
    }
    return payload;
  }

  async submit({ transferId, amountMinor, currency, recipientReference, idempotencyKey, destination } = {}) {
    if (!transferId || !recipientReference || !destination || destination.receiver !== recipientReference ||
        !PAYPAL_PAYOUT_PURPOSES.includes(destination.purpose) ||
        typeof destination.recipientConsentReference !== 'string' || !destination.recipientConsentReference.trim()) {
      return { accepted: false, state: 'failed', reason: 'PAYPAL_RECIPIENT_BINDING_INVALID' };
    }
    if (currency !== 'USD') return { accepted: false, state: 'failed', reason: 'PAYPAL_CURRENCY_NOT_ENABLED' };
    const senderBatchId = `gmm${createHash('sha256').update(transferId).digest('hex').slice(0, 24)}`;
    const requestId = `gmm-${createHash('sha256').update(String(idempotencyKey ?? transferId)).digest('hex').slice(0, 32)}`;
    const body = {
      sender_batch_header: { sender_batch_id: senderBatchId, email_subject: 'You have a GMM payout' },
      items: [{
        recipient_type: destination.recipientType,
        amount: { value: minorToDecimal(amountMinor), currency: 'USD' },
        receiver: recipientReference,
        sender_item_id: transferId,
        purpose: destination.purpose,
        note: 'GMM payout'
      }]
    };
    let result;
    try {
      result = await this.request('/v1/payments/payouts', {
        method: 'POST', body, headers: { 'PayPal-Request-Id': requestId }
      });
    } catch (error) {
      // PayPal returns a link to the original batch when the stable sender
      // batch ID has already been used. Resolve that batch instead of releasing.
      result = await this.#resolveDuplicate(error);
      if (!result) {
        if (error.status && error.status < 500 && error.status !== 429) {
          return { accepted: false, state: 'failed', reason: error.message };
        }
        try {
          result = await this.request('/v1/payments/payouts', {
            method: 'POST', body, headers: { 'PayPal-Request-Id': requestId }
          });
        } catch (retryError) {
          result = await this.#resolveDuplicate(retryError);
          if (!result) {
            const duplicate = /DUPLICATE|ALREADY_EXISTS/i.test(JSON.stringify(retryError.providerBody ?? {}));
            if (retryError.status && retryError.status < 500 && retryError.status !== 429 && !duplicate) {
              return { accepted: false, state: 'failed', reason: retryError.message };
            }
            throw new Error('PAYPAL_PAYOUT_OUTCOME_AMBIGUOUS');
          }
        }
      }
    }
    const batch = result?.batch_header ?? {};
    if (!batch.payout_batch_id || batch.sender_batch_header?.sender_batch_id !== senderBatchId) {
      throw new Error('PAYPAL_PAYOUT_RESPONSE_BINDING_INVALID');
    }
    if (['DENIED', 'CANCELED'].includes(batch.batch_status)) {
      return { accepted: false, state: 'failed', reason: `PAYPAL_BATCH_${batch.batch_status}` };
    }
    return { accepted: true, providerReference: batch.payout_batch_id, state: batch.batch_status ?? 'PENDING' };
  }

  async #resolveDuplicate(error) {
    const duplicateLink = (error?.providerBody?.links ?? []).find(link =>
      link.method === 'GET' && typeof link.href === 'string' && link.href.includes('/v1/payments/payouts/'));
    if (!duplicateLink) return null;
    const originalUrl = new URL(duplicateLink.href);
    if (originalUrl.origin !== this.baseUrl) throw new Error('PAYPAL_DUPLICATE_LINK_ORIGIN_INVALID');
    return this.request(originalUrl.pathname + originalUrl.search);
  }

  recoverAmbiguous(transfer) {
    const createdAt=Date.parse(transfer?.createdAt ?? '');
    if (!Number.isFinite(createdAt) || this.clock()-createdAt > 29*24*60*60*1000) {
      throw new Error('PAYPAL_AMBIGUOUS_RECOVERY_WINDOW_EXPIRED');
    }
    return this.submit({
      transferId:transfer.id, amountMinor:transfer.amountMinor, currency:transfer.currency,
      recipientReference:transfer.providerRecipientReference ?? transfer.destination?.receiver ?? transfer.recipientVerificationReference,
      idempotencyKey:transfer.idempotencyHash, destination:transfer.destination
    });
  }

  async status(providerReference, expected) {
    if (!providerReference || !expected?.transferId || !expected?.destination) throw new Error('PAYPAL_STATUS_BINDING_REQUIRED');
    const batch = await this.request(`/v1/payments/payouts/${encodeURIComponent(providerReference)}?page=1&page_size=100`);
    const header = batch.batch_header ?? {};
    const expectedBatchId = `gmm${createHash('sha256').update(expected.transferId).digest('hex').slice(0, 24)}`;
    if (header.payout_batch_id !== providerReference || header.sender_batch_header?.sender_batch_id !== expectedBatchId) {
      throw new Error('PAYPAL_BATCH_BINDING_MISMATCH');
    }
    const rows = Array.isArray(batch.items) ? batch.items : [];
    const row = rows.find(item => {
      const payout = item.payout_item ?? item;
      return payout.sender_item_id === expected.transferId;
    });
    if (!row) {
      if (['DENIED', 'CANCELED'].includes(header.batch_status)) {
        return this.#evidence('failed', providerReference, expected, `${providerReference}:${header.batch_status}`);
      }
      return this.#evidence('processing', providerReference, expected, `${providerReference}:${header.batch_status ?? 'PENDING'}`);
    }
    let item = row.payout_item ?? row;
    let detailStatus = null;
    const itemId = item.payout_item_id ?? row.payout_item_id;
    if (itemId) {
      const details = await this.request(`/v1/payments/payouts-item/${encodeURIComponent(itemId)}`);
      item = details.payout_item ?? details;
      detailStatus = details.transaction_status ?? null;
    }
    const amount = item.amount ?? {};
    const itemCurrency = amount.currency ?? amount.currency_code;
    const itemMinor = decimalToMinor(amount.value);
    if (item.sender_item_id !== expected.transferId ||
        (item.recipient_type && item.recipient_type !== expected.destination.recipientType) ||
        item.receiver !== expected.recipientReference ||
        itemMinor !== expected.amountMinor ||
        itemCurrency !== expected.currency) {
      throw new Error('PAYPAL_ITEM_BINDING_MISMATCH');
    }
    const itemStatus = String(item.transaction_status ?? detailStatus ?? row.transaction_status ?? '').toUpperCase();
    const batchStatus = String(header.batch_status ?? '').toUpperCase();
    const payoutFee = row.payout_item_fee ?? item.payout_item_fee ?? null;
    const feeMinor = payoutFee?.currency === 'USD' ? decimalToMinor(payoutFee.value) : null;
    if (['SUCCESS', 'SUCCEEDED'].includes(itemStatus)) {
      return this.#evidence('settled', providerReference, expected, itemId ?? `${providerReference}:SUCCESS`, feeMinor, payoutFee?.currency ?? null);
    }
    if (['FAILED', 'BLOCKED', 'CANCELED', 'RETURNED', 'REFUNDED', 'REVERSED'].includes(itemStatus) || ['DENIED', 'CANCELED'].includes(batchStatus)) {
      return this.#evidence('failed', providerReference, expected, itemId ?? `${providerReference}:${itemStatus || batchStatus}`, feeMinor, payoutFee?.currency ?? null);
    }
    // HELD and UNCLAIMED are not successful or terminal failures. Keep the
    // ledger reservation in place until PayPal reports a definitive outcome.
    return this.#evidence('processing', providerReference, expected, itemId ?? `${providerReference}:${itemStatus || batchStatus || 'PROCESSING'}`, feeMinor, payoutFee?.currency ?? null);
  }

  #evidence(state, providerReference, expected, evidenceId, feeMinor = null, feeCurrency = null) {
    return Object.freeze({
      source: PAYPAL_PROVIDER_ID, providerVerified: true, evidenceId,
      providerReference, transferId: expected.transferId,
      sourceAccountId: expected.sourceAccountId,
      recipientReference: expected.recipientReference,
      amountMinor: expected.amountMinor, currency: expected.currency, state,
      ...(Number.isSafeInteger(feeMinor) ? { feeMinor, feeCurrency } : {})
    });
  }

  async verifyWebhook({ headers = {}, event, rawBody } = {}) {
    if (!this.webhookId) throw new Error('PAYPAL_WEBHOOK_ID_REQUIRED');
    if (!event || typeof event.id !== 'string' || typeof event.event_type !== 'string' || typeof rawBody !== 'string') {
      throw new Error('PAYPAL_WEBHOOK_EVENT_INVALID');
    }
    const transmissionId = header(headers, 'paypal-transmission-id');
    const transmissionTime = header(headers, 'paypal-transmission-time');
    const certUrl = header(headers, 'paypal-cert-url');
    const authAlgo = header(headers, 'paypal-auth-algo');
    const transmissionSig = header(headers, 'paypal-transmission-sig');
    if (![transmissionId, transmissionTime, certUrl, authAlgo, transmissionSig].every(Boolean)) throw new Error('PAYPAL_WEBHOOK_HEADERS_MISSING');
    let parsedCert;
    try { parsedCert = new URL(certUrl); } catch { throw new Error('PAYPAL_WEBHOOK_CERT_URL_INVALID'); }
    if (parsedCert.protocol !== 'https:' || !/(^|\.)paypal\.com$/i.test(parsedCert.hostname) || authAlgo !== 'SHA256withRSA') {
      throw new Error('PAYPAL_WEBHOOK_CERT_URL_INVALID');
    }
    let certificate = certificateCache.get(certUrl);
    if (!certificate) {
      const response = await this.fetch(certUrl, { method: 'GET', headers: { accept: 'application/x-pem-file, application/octet-stream' } });
      if (!response.ok) throw new Error('PAYPAL_WEBHOOK_CERT_FETCH_FAILED');
      certificate = await response.text();
      if (!certificate.includes('BEGIN CERTIFICATE') && !certificate.includes('BEGIN PUBLIC KEY')) throw new Error('PAYPAL_WEBHOOK_CERT_INVALID');
      certificateCache.set(certUrl, certificate);
    }
    const checksum = crc32(Buffer.from(rawBody, 'utf8'));
    const signedMessage = `${transmissionId}|${transmissionTime}|${this.webhookId}|${checksum}`;
    const verifier = createVerify('SHA256');
    verifier.update(signedMessage);
    verifier.end();
    const signature = Buffer.from(transmissionSig, 'base64');
    if (!verifier.verify(certificate, signature)) throw new Error('PAYPAL_WEBHOOK_SIGNATURE_INVALID');
    return true;
  }

  static recipientVerifier({ destinationToken, destination } = {}) {
    const recipientType = destination?.recipientType;
    const receiver = destination?.receiver;
    const consentReference=destination?.recipientConsentReference;
    if (!destinationToken || typeof receiver !== 'string' || !receiver.trim() || receiver.length > 127 ||
        !/^[\x21-\x7E]+$/.test(receiver) || destinationToken !== receiver ||
        !PAYPAL_PAYOUT_PURPOSES.includes(destination?.purpose) ||
        typeof consentReference !== 'string' || !consentReference.trim() || consentReference.length > 256 || /[\r\n\0]/.test(consentReference)) {
      return { verified: false };
    }
    if (recipientType === 'EMAIL' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(receiver)) {
      return { accepted: true, recipientReference: receiver, consentReference };
    }
    if (recipientType === 'PHONE' && /^\+[1-9]\d{7,14}$/.test(receiver)) {
      return { accepted: true, recipientReference: receiver, consentReference };
    }
    return { verified: false };
  }
}
