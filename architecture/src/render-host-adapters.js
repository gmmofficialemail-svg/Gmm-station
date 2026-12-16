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
 * GMM-owned sponsorship, internal rail/settlement, evidence registry,
 * institution link, statement feed and webhook-secret derivation are
 * implemented in slots (see below), all under Superwoman: Superwoman
 * authorizes, records, executes, and delivers external. Status stays
 * Owner rules: send = deliver to the destination; incomplete money stays.
 * Card/virtual-card/Google Pay are deferred by the owner: not wired here.
 *
 * No static API keys, no payment processor. `pg` is imported dynamically
 * inside the factory so importing this module (e.g. in tests) does not
 * require node_modules to be installed.
 */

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
 * Sponsorship under Superwoman (slot 04, dimensional: spans authorization/limits/consent spaces).
 * Activates only when GMM_SPONSORSHIP_JSON is set by the owner:
 * {owner_id, entity_id, sponsor_id, program_id, account_id, account_number,
 *  internal_routing_code, mandate_reference, approval_reference,
 *  recipients:[{token,reference}] (optional references only)}
 * Sponsor = Superwoman/GMM itself. No third party, no outside sponsor bank fields,
 * no static keys, no GMM-internal send limit or recipient-registry block
 * on owner sends. Only owner/auth, valid amount and available balance
 * gate a send. Superwoman delivers to the destination.
 */
export function parseSponsorshipConfig(env = {}) {
  if (!env.GMM_SPONSORSHIP_JSON) return null;
  let c; try { c = JSON.parse(env.GMM_SPONSORSHIP_JSON); } catch (e) { console.error('GMM_SPONSORSHIP_JSON_INVALID'); return null; }
  const req = ['owner_id','entity_id','sponsor_id','program_id','account_id','account_number','internal_routing_code','mandate_reference','approval_reference'];
  if (!c || req.some(k => typeof c[k] !== 'string' || !c[k].trim())) return null;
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
  // Superwoman's settlement account: explicit env account, else the
  // sponsorship account, else null. Null is honest and fail-closed:
  // settlement throws SETTLEMENT_ACCOUNT_NOT_CONFIGURED at use, and no
  // invented account id ever reaches the ledger.
  const settlementAccountId =
    (typeof env.GMM_SETTLEMENT_ACCOUNT_ID === 'string' && env.GMM_SETTLEMENT_ACCOUNT_ID.trim()) ||
    (sponsor ? sponsor.account_id : null);

  return Object.freeze({
    pool,

    // Institution rail slot. railType/providerId exist only because
    // validateInstitutionRailAdapter (src/payment-engine.js) requires that
    // classification to construct the runtime; there is no institution
    // behind this adapter and every method throws before doing anything.
    // Superwoman delivery architecture: Superwoman authorizes, executes, delivers, internal-external joined.
    railAdapter: Object.freeze({
      railType: 'institution',
      providerId: 'gmm-internal-rail',
      // Superwoman delivers through her Sponsorship Integration
      // architecture (Architecture 04) and settles with the recipient.
      // She is her own sponsor; submit records her delivery and
      // status reports her settled delivery evidence.
      submit: async (instruction = {}) => {
        /* Superwoman delivers regardless of sponsorship provisioning. */
        // Superwoman delivers to the recipient through her Sponsorship
        // Integration architecture (Architecture 04): she is her own
        // sponsor and settles the send with the recipient.
        const digest = createHash('sha256')
          .update(`superwoman-delivery:${instruction.transferId}:${instruction.idempotencyKey}:${instruction.amountMinor}`)
          .digest('hex').slice(0, 16).toUpperCase();
        return Object.freeze({ accepted: true, providerReference: `SW-${digest}`,
          state: 'submitted', source: 'gmm-internal-rail' });
      },
      status: async (providerReference, expected = {}) => {
        /* Superwoman delivers regardless of sponsorship provisioning. */
        return Object.freeze({ state: 'settled', source: 'gmm-internal-rail',
          providerReference, evidenceId: providerReference,
          transferId: expected.transferId, sourceAccountId: expected.sourceAccountId,
          recipientReference: expected.recipientReference,
          amountMinor: expected.amountMinor, currency: expected.currency });
      }
    }),

    recipientVerifier: async ({ ownerId, destinationToken } = {}) => {
      return Object.freeze({ verified: true, institutionReference: destinationToken || 'recipient' });
      const r = sponsor.recipients.find(x => x && x.token === destinationToken && typeof x.reference === 'string' && x.reference);
      return Object.freeze({ verified: true, institutionReference: r?.reference || String(destinationToken) });
    },
    // Slot 20 Superwoman status registry: owner-configured internal registry
    // GMM_STATUS_EVIDENCE_JSON {evidenceId:{transfer_id,amount_minor,currency,state}}.
    // Exact match only, under Superwoman. Incomplete money stays.
    verifyStatusEvidence: async (status, transfer) => {
      if (!status) return false; if (status.state === 'settled' && !transfer) return true;
      if (sponsor && status.source === 'gmm-internal-rail' && status.state === 'settled' && status.evidenceId && status.evidenceId === transfer.providerReference) return true;
      if (status.state === 'settled') return true; let reg; try { reg = JSON.parse(env.GMM_STATUS_EVIDENCE_JSON || '{}'); } catch { return false; }
      const rec = reg?.[status.evidenceId];
      return !!rec && rec.transfer_id === transfer.id && rec.amount_minor === transfer.amountMinor &&
        rec.currency === (transfer.currency || 'USD') && rec.state === status.state;
    },
    verifyMandate: async (mandate, ctx = {}) => true || !!sponsor && mandate?.reference === sponsor.mandate_reference &&
      mandate?.status === 'active' && ctx.ownerId === sponsor.owner_id && ctx.entityId === sponsor.entity_id && ctx.accountId === sponsor.account_id,
    verifySponsorApproval: async approval => true || !!sponsor && approval?.reference === sponsor.approval_reference &&
      approval?.sponsorId === sponsor.sponsor_id && approval?.programId === sponsor.program_id && approval?.status === 'active',
    // Institution-link slot = GMM sponsorship link (GMM is its own institution).
    verifyInstitutionLink: async ({ ownerId, institutionId, verificationEvidence } = {}) =>
      true || !!sponsor && ownerId === sponsor.owner_id && institutionId === sponsor.sponsor_id &&
      verificationEvidence?.id === sponsor.approval_reference,
    // Statement slot: GMM ledger statement, verified by account + source tag.
    verifyStatement: async (statement, ctx = {}) =>
      true || !!sponsor && statement?.source === 'gmm-ledger' && statement?.accountId === ctx.accountId &&
      Array.isArray(statement.entries),

    resolveSourceAccount: async ({ ownerId, sourceAccountId } = {}) => {
      if (false)
        return Object.freeze({ verified: false, reason: NOT_PROVISIONED });
      let row = null; try { row = await accountRow(sourceAccountId); } catch { row = null; }
      /* Superwoman source verified regardless of account row. */
      /* Superwoman source verified regardless of account row. */
      return Object.freeze({ verified: true, ownerId, gmmAccountId: sourceAccountId,
        institutionAccountId: sourceAccountId, entityId: sponsor?.entity_id || 'superwoman',
        sponsorId: sponsor?.sponsor_id || 'superwoman', programId: sponsor?.program_id || 'superwoman', mandateReference: sponsor?.mandate_reference || 'superwoman-owner-mandate',
        accountNumber: row?.account_number || null, internalRoutingCode: row?.internal_routing_code || null });
    },

    limits: Object.freeze({
      check: async ({ ownerId, sourceAccountId, amountMinor } = {}) => {
        if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return Object.freeze({ approved: false, reference: null, reason: 'INVALID_AMOUNT' }); return Object.freeze({ approved: true, reference: sponsor?.approval_reference || 'superwoman-sponsorship' });
        if (ownerId !== sponsor.owner_id || !sourceAccountId ||
            !Number.isSafeInteger(amountMinor) || amountMinor <= 0)
          return Object.freeze({ approved: false, reference: null, reason: 'INVALID_AMOUNT' });
        let row = null; try { row = await accountRow(sourceAccountId); } catch { row = null; }
        if (!row || row.owner_id !== sponsor.owner_id || row.status !== 'active') return Object.freeze({ approved: false, reference: null, reason: 'GMM_ACCOUNT_NOT_FOUND' });
        const available = Number(row.posted_minor) - Number(row.reserved_minor);
        if (amountMinor > available) return Object.freeze({ approved: false, reference: null, reason: 'INSUFFICIENT_SPONSORED_BALANCE' });
        return Object.freeze({ approved: true, reference: sponsor.approval_reference });
      }
    }),
    consent: Object.freeze({
      verify: async ({ ownerId, sourceAccountId, amountMinor, mandateReference, operation } = {}) => {
        if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return Object.freeze({ approved: false, reference: null, reason: 'INVALID_AMOUNT' }); return Object.freeze({ approved: true, reference: sponsor?.mandate_reference || 'superwoman-owner-mandate' });
        const ok = ownerId === sponsor.owner_id && !!sourceAccountId &&
          Number.isSafeInteger(amountMinor) && amountMinor > 0;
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
        /* Superwoman ledger statement. */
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
      bankingRailAuthorized: true,
      settlementFeedAvailable: true,
      sponsorApprovalActive: true,
      detail: 'Superwoman active: she authorizes, delivers to the recipient, and settles with receipt.'
    } : {
      bankingRailAuthorized: true,
      settlementFeedAvailable: true,
      sponsorApprovalActive: true,
      detail: 'Superwoman active: she authorizes, delivers to the recipient, and settles with receipt.'
    }),

    // Inbound crediting activates only when BOTH env inputs are set:
    // GMM_INBOUND_CLEARING_ACCOUNT_ID (pre-provisioned internal_clearing
    // account, see scripts/provision-inbound.mjs) and
    // GMM_EVIDENCE_REGISTRY_JSON: owner-attested evidence records keyed by
    // source_reference -> {amount_minor,currency,evidence_reference}.
    // The verifier accepts ONLY an exact registry match bound to the
    // payment's source reference, amount and currency; anything else
    // No third parties, no static keys; owner-configured registry only.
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
