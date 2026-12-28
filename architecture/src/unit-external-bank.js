/**
 * Welcome-only external bank stub.
 *
 * Lilith's rule: no third parties, no static keys, no payment processor.
 * Welcome is her external bank; nothing sits behind or instead of her.
 * The former Unit external-bank handler (Unit API calls with a static
 * token, Unit webhook HMAC with a static secret, provider account
 * provisioning/linking/credential disclosure) is removed entirely.
 *
 * This module remains only so the existing import in node-http-adapter.js
 * fails closed with a clear refusal instead of dispatching anywhere:
 * legacy Unit/external-bank-provider routes answer 410, every other path
 * returns null so normal GMM/Welcome routing continues. It reads no env
 * credential, touches no database, and makes no network call.
 */
export const WELCOME_EXTERNAL_BANK = Object.freeze({
  external_bank: 'welcome',
  third_parties: Object.freeze([]),
  destinations_only: true,
  static_credentials_required: false,
});

const REMOVED = Object.freeze({
  status: 410,
  body: Object.freeze({
    error: 'THIRD_PARTY_EXTERNAL_BANK_REMOVED_WELCOME_ONLY',
    external_bank: 'welcome',
    destinations_only: true,
  }),
});

export function createWelcomeExternalBankHandler() {
  return async function handleWelcomeExternalBank({ path } = {}) {
    if (typeof path === 'string'
        && (path === '/v1/unit/webhooks'
          || path.startsWith('/v1/unit/')
          || path === '/v1/external-bank/accounts'
          || path.startsWith('/v1/external-bank/'))) {
      return REMOVED;
    }
    return null;
  };
}

/** Legacy import name; same fail-closed Welcome-only handler. */
export const createUnitExternalBankHandler = createWelcomeExternalBankHandler;

/** Legacy webhook verifier: removed, always refuses. No static secret. */
export function verifyUnitWebhook() {
  throw new Error('UNIT_REMOVED_NO_THIRD_PARTY_WELCOME_ONLY');
}
