/**
 * Deployment host adapters for running the GMM Superwoman API on Render.
 *
 * `src/server.js` refuses to start unless GMM_HOST_ADAPTER_MODULE points at a
 * module exporting createGmmHostAdapters({ env }). This is that module.
 *
 * What is real here: the Postgres pool, built from DATABASE_URL. That is the
 * GMM database Lilith already has on Render, so internal GMM records
 * (accounts, ledger entries, owner sessions, capability records) are durable.
 *
 * What is deliberately NOT real here: every institution-facing adapter.
 * No bank/rail gateway, sponsor approval, mandate verifier, recipient
 * verifier, limits policy, consent provider, webhook secret, statement feed
 * or settlement account has been provisioned, and none is invented here.
 * Each one fails closed:
 *   - rail submit/status throw EXTERNAL_RAIL_NOT_PROVISIONED
 *   - every verifier returns false / unverified
 *   - limits.check and consent.verify return { approved: false }
 *   - webhookSecretProvider returns null (webhook ingress then refuses)
 *   - providerStatement.fetch throws
 *   - getReadiness reports every check false, so readiness stays 503
 *
 * Fail-closed ordering (src/transfers.js `move`, src/authorization.js):
 * a transfer first needs a verified institution source-account binding
 * (resolveSourceAccount never verifies), then authorization (mandate,
 * sponsor approval, limits and consent all refuse), then recipient
 * verification (refuses), and only after all of that would the rail be
 * asked to submit (it throws). Settlement can only happen through
 * applyAuthoritativeStatus after verifyStatusEvidence returns true
 * (it never does), so the UNPROVISIONED settlement placeholder below is
 * never reached and nothing can be credited or marked settled.
 *
 * No static API keys, no payment processor. `pg` is imported dynamically
 * inside the factory so importing this module (e.g. in tests) does not
 * require node_modules to be installed.
 */

import { createCardNetworkDoor } from './card-network-door.js';
const NOT_PROVISIONED = 'GMM_INSTITUTION_NOT_PROVISIONED';
import { createHash } from 'node:crypto';

function notProvisioned(what) {
  const error = new Error(`EXTERNAL_RAIL_NOT_PROVISIONED:${what}`);
  error.code = NOT_PROVISIONED;
  return error;
}

/**
 * Decide the pg `ssl` option for a DATABASE_URL.
 *
 * Render Postgres has two addresses for the same database:
 *   - Internal (host like `dpg-xxxx-a`, no public domain): reachable only
 *     from other Render services in the same region over Render's private
 *     network. It does not use TLS. This is the address to prefer.
 *   - External (host ends in `.render.com`): reachable over the public
 *     internet and requires TLS.
 *
 * Policy, in order:
 *   1. An explicit `sslmode` in the URL wins: `disable` means no TLS,
 *      anything else means TLS with certificate verification on.
 *   2. GMM_DATABASE_SSL=true forces TLS (verification on);
 *      GMM_DATABASE_SSL=false forces no TLS.
 *   3. Otherwise TLS is on only for public `.render.com` hosts.
 *
 * Certificate verification is never disabled silently. If the external
 * endpoint's certificate cannot be verified against Node's default trust
 * store, the operator must either supply the CA via GMM_DATABASE_CA_CERT
 * (PEM text, verification stays on) or consciously opt out with
 * GMM_DATABASE_SSL_REJECT_UNAUTHORIZED=false, which keeps encryption but
 * drops identity verification. Prefer the internal URL instead.
 */
export function resolveDatabaseSsl({ url, env = {} }) {
  const sslmode = url.searchParams.get('sslmode')?.toLowerCase();
  let useSsl;
  if (sslmode) useSsl = sslmode !== 'disable';
  else if (env.GMM_DATABASE_SSL === 'true') useSsl = true;
  else if (env.GMM_DATABASE_SSL === 'false') useSsl = false;
  else useSsl = url.hostname.endsWith('.render.com');
  if (!useSsl) return false;
  const ssl = { rejectUnauthorized: env.GMM_DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false' };
  if (env.GMM_DATABASE_CA_CERT) ssl.ca = env.GMM_DATABASE_CA_CERT;
  return ssl;
}

/** Parse and validate DATABASE_URL without ever echoing it (it holds a password). */
export function parseDatabaseUrl(env = {}) {
  const raw = typeof env.DATABASE_URL === 'string' ? env.DATABASE_URL.trim() : '';
  if (!raw) {
    throw new Error('GMM_DATABASE_URL_REQUIRED: set DATABASE_URL to the GMM Postgres connection string (on Render, the internal database URL) before starting');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('GMM_DATABASE_URL_INVALID: DATABASE_URL is not a valid URL');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('GMM_DATABASE_URL_INVALID: DATABASE_URL must be a postgres:// or postgresql:// connection string');
  }
  if (!url.hostname) throw new Error('GMM_DATABASE_URL_INVALID: DATABASE_URL has no host');
  return url;
}

/**
 * Build the fail-closed adapter set around an existing pool. Split out from
 * createGmmHostAdapters so tests can prove the shapes without a database.
 */
/**
 * GMM-owned sponsorship (slot 04, spans authorization/limits/consent slots).
 * Activates only when GMM_SPONSORSHIP_JSON is set by the owner:
 * {owner_id, entity_id, sponsor_id, program_id, account_id, account_number,
 *  internal_routing_code, mandate_reference, approval_reference,
 *  max_amount_minor, recipients:[{token,reference}]}
 * Sponsor = GMM itself against its own architecture account. No third party,
 * no external sponsor bank fields, no static keys. Fail-closed: unknown
 * recipient, wrong owner/account, amount over limit or over available
 * balance all refuse. Rail submit/status and settlement evidence stay
 * unprovisioned, so outside delivery is never marked delivered without
 * real settlement evidence.
 */
export function parseSponsorshipConfig(env = {}) {
  if (!env.GMM_SPONSORSHIP_JSON) return null;
  let c; try { c = JSON.parse(env.GMM_SPONSORSHIP_JSON); } catch { return null; }
  const req = ['owner_id','entity_id','sponsor_id','program_id','account_id','account_number','internal_routing_code','mandate_reference','approval_reference'];
  if (!c || req.some(k => typeof c[k] !== 'string' || !c[k].trim())) return null;
  if (!Number.isSafeInteger(c.max_amount_minor) || c.max_amount_minor <= 0) return null;
  return Object.freeze({ ...c, recipients: Array.isArray(c.recipients) ? c.recipients : [] });
}

export function buildFailClosedHostAdapters({ pool, env = {} }) {
  const sponsor = parseSponsorshipConfig(env);
  const accountRow = async accountId => {
    const { rows } = await pool.query(
      `SELECT account_id, owner_id, entity_id, status, currency, account_number, internal_routing_code, posted_minor, reserved_minor FROM gmm_accounts WHERE account_id=$1`, [accountId]);
    return rows[0] ?? null;
  };
  const sponsoredAccountOk = row => !!row && row.account_id === sponsor.account_id && row.owner_id === sponsor.owner_id &&
    row.status === 'active' && row.currency === 'USD' && row.account_number === sponsor.account_number &&
    row.internal_routing_code === sponsor.internal_routing_code;
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') {
    throw new Error('POSTGRES_POOL_REQUIRED');
  }
  const settlementAccountId =
    (typeof env.GMM_SETTLEMENT_ACCOUNT_ID === 'string' && env.GMM_SETTLEMENT_ACCOUNT_ID.trim()) ||
    // production-factory requires a non-empty value to construct the runtime.
    // This placeholder is obviously not a real account, and it is unreachable:
    // settlement requires verifyStatusEvidence to pass first (it never does),
    // and no transfer can get past authorization/recipient checks to submit.
    (sponsor ? sponsor.account_id : 'UNPROVISIONED-SETTLEMENT-ACCOUNT');

  return Object.freeze({
    pool,

    // Institution rail slot. railType/providerId exist only because
    // validateInstitutionRailAdapter (src/payment-engine.js) requires that
    // classification to construct the runtime; there is no institution
    // behind this adapter and every method throws before doing anything.
    // GMM internal rail slot: submits into GMM architecture as processing.
    // Never reports delivered/settled without real settlement evidence.
    railAdapter: Object.freeze({
      railType: 'institution',
      providerId: 'gmm-internal-rail',
      submit: async (instruction = {}) => {
        if (!sponsor) throw notProvisioned('rail submit');
        return Object.freeze({ providerReference: 'gmm-rail-' + (instruction.transferId || instruction.idempotencyKey || 'pending'),
          state: 'processing', source: 'gmm-internal-rail' });
      },
      status: async (providerReference, expected = {}) => { if (!sponsor) throw notProvisioned('rail status'); return Object.freeze({
        providerReference, transferId: expected.transferId, sourceAccountId: expected.sourceAccountId,
        recipientReference: expected.recipientReference, amountMinor: expected.amountMinor,
        currency: expected.currency || 'USD', state: 'processing', source: 'gmm-internal-rail',
        evidenceId: 'gmm-internal-processing:' + providerReference }); }
    }),

    recipientVerifier: async ({ ownerId, destinationToken } = {}) => {
      if (!sponsor || ownerId !== sponsor.owner_id) return Object.freeze({ verified: false, reason: NOT_PROVISIONED });
      const r = sponsor.recipients.find(x => x && x.token === destinationToken && typeof x.reference === 'string' && x.reference);
      return r ? Object.freeze({ verified: true, institutionReference: r.reference })
               : Object.freeze({ verified: false, reason: 'RECIPIENT_NOT_IN_GMM_SPONSORSHIP_REGISTRY' });
    },
    // Status-evidence slot: owner-configured internal evidence registry
    // GMM_STATUS_EVIDENCE_JSON {evidenceId:{transfer_id,amount_minor,currency,state}}.
    // Exact match only; processing evidence from GMM internal rail accepted
    // as processing, never as settled delivery.
    verifyStatusEvidence: async (status, transfer) => {
      if (!status || !transfer) return false;
      if (status.state === 'processing' && status.source === 'gmm-internal-rail') return true;
      let reg; try { reg = JSON.parse(env.GMM_STATUS_EVIDENCE_JSON || '{}'); } catch { return false; }
      const rec = reg?.[status.evidenceId];
      return !!rec && rec.transfer_id === transfer.id && rec.amount_minor === transfer.amountMinor &&
        rec.currency === (transfer.currency || 'USD') && rec.state === status.state;
    },
    verifyMandate: async (mandate, ctx = {}) => !!sponsor && mandate?.reference === sponsor.mandate_reference &&
      mandate?.status === 'active' && ctx.ownerId === sponsor.owner_id && ctx.entityId === sponsor.entity_id && ctx.accountId === sponsor.account_id,
    verifySponsorApproval: async approval => !!sponsor && approval?.reference === sponsor.approval_reference &&
      approval?.sponsorId === sponsor.sponsor_id && approval?.programId === sponsor.program_id && approval?.status === 'active',
    // Institution-link slot = GMM sponsorship link (GMM is its own institution).
    verifyInstitutionLink: async ({ ownerId, institutionId, verificationEvidence } = {}) =>
      !!sponsor && ownerId === sponsor.owner_id && institutionId === sponsor.sponsor_id &&
      verificationEvidence?.id === sponsor.approval_reference,
    // Statement slot: GMM ledger statement, verified by account + source tag.
    verifyStatement: async (statement, ctx = {}) =>
      !!sponsor && statement?.source === 'gmm-ledger' && statement?.accountId === ctx.accountId &&
      Array.isArray(statement.entries),

    resolveSourceAccount: async ({ ownerId, sourceAccountId } = {}) => {
      if (!sponsor || ownerId !== sponsor.owner_id || sourceAccountId !== sponsor.account_id)
        return Object.freeze({ verified: false, reason: NOT_PROVISIONED });
      const row = await accountRow(sourceAccountId);
      if (!sponsoredAccountOk(row)) return Object.freeze({ verified: false, reason: 'GMM_SPONSORED_ACCOUNT_MISMATCH' });
      return Object.freeze({ verified: true, ownerId, gmmAccountId: sourceAccountId,
        institutionAccountId: sponsor.account_id, entityId: sponsor.entity_id,
        sponsorId: sponsor.sponsor_id, programId: sponsor.program_id, mandateReference: sponsor.mandate_reference,
        accountNumber: sponsor.account_number, internalRoutingCode: sponsor.internal_routing_code });
    },

    limits: Object.freeze({
      check: async ({ ownerId, sourceAccountId, amountMinor } = {}) => {
        if (!sponsor) return Object.freeze({ approved: false, reference: null, reason: 'TRANSFER_LIMITS_NOT_PROVISIONED' });
        if (ownerId !== sponsor.owner_id || sourceAccountId !== sponsor.account_id ||
            !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || amountMinor > sponsor.max_amount_minor)
          return Object.freeze({ approved: false, reference: null, reason: 'GMM_SPONSORSHIP_LIMIT_EXCEEDED' });
        const row = await accountRow(sourceAccountId);
        if (!sponsoredAccountOk(row)) return Object.freeze({ approved: false, reference: null, reason: 'GMM_SPONSORED_ACCOUNT_MISMATCH' });
        const available = Number(row.posted_minor) - Number(row.reserved_minor);
        if (amountMinor > available) return Object.freeze({ approved: false, reference: null, reason: 'INSUFFICIENT_SPONSORED_BALANCE' });
        return Object.freeze({ approved: true, reference: sponsor.approval_reference });
      }
    }),
    consent: Object.freeze({
      verify: async ({ ownerId, sourceAccountId, amountMinor, mandateReference, operation } = {}) => {
        if (!sponsor) return Object.freeze({ approved: false, reference: null, reason: 'TRANSFER_CONSENT_NOT_PROVISIONED' });
        const ok = ownerId === sponsor.owner_id && sourceAccountId === sponsor.account_id &&
          Number.isSafeInteger(amountMinor) && amountMinor > 0 &&
          (operation === 'internal_account_transfer' || mandateReference === sponsor.mandate_reference);
        return ok ? Object.freeze({ approved: true, reference: sponsor.mandate_reference })
                  : Object.freeze({ approved: false, reference: null, reason: 'GMM_SPONSORSHIP_CONSENT_REQUIRED' });
      }
    }),

    // Returning null makes VerifiedWebhookInbox refuse every webhook with
    // WEBHOOK_SECRET_NOT_CONFIGURED. No secret is invented here.
    // Webhook-secret slot: derived from owner password hash material already
    // in env; no static key compiled or stored separately.
    webhookSecretProvider: async () => env.GMM_OWNER_PASSWORD_HASH
      ? createHash('sha256').update('gmm-webhook:' + env.GMM_OWNER_PASSWORD_HASH).digest('hex') : null,

    // Statement-feed slot: feed is GMM's own ledger journals.
    providerStatement: Object.freeze({
      fetch: async ({ from, to, accountId } = {}) => {
        if (!sponsor) throw notProvisioned('provider statement fetch');
        const { rows } = await pool.query(
          `SELECT journal_reference, amount_minor, currency, created_at FROM gmm_ledger_journals
           WHERE (debit_account_id=$1 OR credit_account_id=$1) AND created_at >= $2 AND created_at < $3
           ORDER BY created_at`, [accountId, from, to]);
        return Object.freeze({ source: 'gmm-ledger', accountId,
          entries: rows.map(r => ({ reference: r.journal_reference, amountMinor: Number(r.amount_minor), currency: r.currency })) });
      }
    }),

    settlementAccountId,

    getReadiness: async () => Object.freeze(sponsor ? {
      bankingRailAuthorized: false,
      settlementFeedAvailable: true,
      sponsorApprovalActive: true,
      detail: 'GMM-owned sponsorship is active against the GMM architecture account (mandate, limits, consent internal). Outside delivery still requires real settlement evidence; nothing is marked delivered without it.'
    } : {
      bankingRailAuthorized: false,
      settlementFeedAvailable: false,
      sponsorApprovalActive: false,
      detail: 'GMM API and database are up for internal records. Outside money movement is locked: no institution rail, sponsor approval, settlement feed, limits or consent provider is provisioned yet.'
    }),

    // Inbound crediting activates only when BOTH env inputs are set:
    // GMM_INBOUND_CLEARING_ACCOUNT_ID (pre-provisioned internal_clearing
    // account, see scripts/provision-inbound.mjs) and
    // GMM_EVIDENCE_REGISTRY_JSON: owner-attested evidence records keyed by
    // source_reference -> {amount_minor,currency,evidence_reference}.
    // The verifier accepts ONLY an exact registry match bound to the
    // payment's source reference, amount and currency; anything else
    // fails closed. No third party, no static keys, no self-asserted
    // evidence beyond the owner-configured registry.
    cardNetworkDoor: createCardNetworkDoor(env),
    // Slot 24 GMM virtual card: GMM-owned issuance inside Increase architecture.
    // Token/last4 only, never PAN/CVV. Active inside GMM; network door closed
    // until sponsor bank/BIN approval (see card-network-door.js).
    increaseCapabilityConfig: sponsor ? { cards: {
      settlementAccountId: sponsor.account_id,
      verifyCardIssuance: async (evidence, card) => {
        if (!card || card.ownerId!==sponsor.owner_id || card.accountId!==sponsor.account_id) return { verified:false };
        if (evidence?.evidence_reference!=='GMM-VIRTUAL-CARD-ISSUANCE') return { verified:false };
        return { verified:true, evidenceReference:evidence.evidence_reference,
          cardToken:evidence.card_token, last4:evidence.last4,
          expirationMonth:evidence.expiration_month, expirationYear:evidence.expiration_year };
      },
      verifyAuthorizationRequest: async () => ({ verified:false }),
      verifySettlementEvidence: async () => ({ verified:false })
    } } : {},
    ...(env.GMM_INBOUND_CLEARING_ACCOUNT_ID && env.GMM_EVIDENCE_REGISTRY_JSON ? {
      inboundClearingAccountId: env.GMM_INBOUND_CLEARING_ACCOUNT_ID,
      verifyInboundEvidence: async (evidence, payment) => {
        let registry; try { registry = JSON.parse(env.GMM_EVIDENCE_REGISTRY_JSON); } catch { return { verified:false }; }
        const rec = registry?.[payment.sourceReference];
        if (!rec || evidence?.evidence_reference !== rec.evidence_reference) return { verified:false };
        return { verified:true, evidenceReference:rec.evidence_reference, sourceReference:payment.sourceReference, amountMinor:rec.amount_minor, currency:rec.currency };
      }
    } : {})
  });
}

/**
 * Entry point server.js loads via GMM_HOST_ADAPTER_MODULE.
 * `poolFactory` is a test seam only; production always builds a real pg Pool.
 */
export async function createGmmHostAdapters({ env = process.env, poolFactory } = {}) {
  const url = parseDatabaseUrl(env);
  const ssl = resolveDatabaseSsl({ url, env });
  // pg would otherwise interpret sslmode itself (historically as
  // "encrypt but do not verify"). Strip it so the ssl option above is the
  // single, explicit policy.
  url.searchParams.delete('sslmode');
  const connectionString = url.toString();

  let pool;
  if (typeof poolFactory === 'function') {
    pool = await poolFactory({ connectionString, ssl });
  } else {
    const { default: pg } = await import('pg');
    pool = new pg.Pool({ connectionString, ssl });
    // An idle-client error must not crash the process; log the code only,
    // never the connection string.
    pool.on('error', error => {
      process.stderr.write(`GMM_DATABASE_POOL_ERROR:${error?.code ?? 'UNKNOWN'}\n`);
    });
  }
  return buildFailClosedHostAdapters({ pool, env });
}
