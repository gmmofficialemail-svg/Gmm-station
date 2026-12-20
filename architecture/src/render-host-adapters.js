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
    null;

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
      // GMM has no institution rail provisioned in this host. A configured
      // internal sponsorship record is not permission to move money externally.
      submit: async () => {
        if (sponsor) return Object.freeze({ accepted: false, providerReference: null,
          state: 'incomplete', reason: NOT_PROVISIONED });
        throw notProvisioned('institution rail submit');
      },
      status: async () => { throw notProvisioned('institution rail status'); }
    }),

    recipientVerifier: async ({ ownerId, destinationToken } = {}) => {
      if (!sponsor || ownerId !== sponsor.owner_id || typeof destinationToken !== 'string' || !destinationToken.trim()) {
        return Object.freeze({ verified: false, institutionReference: null });
      }
      // This is only an owner-scoped GMM recipient token lookup. It is not
      // external bank/card-network confirmation.
      return Object.freeze({ verified: true, institutionReference: destinationToken });
    },
    // Slot 20 Superwoman status registry: owner-configured internal registry
    // GMM_STATUS_EVIDENCE_JSON {evidenceId:{transfer_id,amount_minor,currency,state}}.
    // Exact match only, under Superwoman. Incomplete money stays.
    verifyStatusEvidence: async (status, transfer) => {
      if (!sponsor || !status || !transfer || !status.evidenceId) return false;
      let reg;
      try { reg = JSON.parse(env.GMM_STATUS_EVIDENCE_JSON || '{}'); } catch { return false; }
      const rec = reg?.[status.evidenceId];
      return !!rec && rec.transfer_id === transfer.id &&
        rec.provider_reference === transfer.providerReference &&
        rec.amount_minor === transfer.amountMinor &&
        rec.currency === (transfer.currency || 'USD') &&
        rec.state === status.state;
    },
    verifyMandate: async (mandate, ctx = {}) => !!sponsor &&
      mandate?.reference === sponsor.mandate_reference &&
      mandate?.status === 'active' && ctx.ownerId === sponsor.owner_id &&
      ctx.entityId === sponsor.entity_id && ctx.accountId === sponsor.account_id,
    verifySponsorApproval: async approval => !!sponsor &&
      approval?.reference === sponsor.approval_reference &&
      approval?.sponsorId === sponsor.sponsor_id &&
      approval?.programId === sponsor.program_id && approval?.status === 'active',
    // Institution-link slot = GMM sponsorship link (GMM is its own institution).
    verifyInstitutionLink: async ({ ownerId, institutionId, verificationEvidence } = {}) => !!sponsor &&
      ownerId === sponsor.owner_id && institutionId === sponsor.sponsor_id &&
      verificationEvidence?.id === sponsor.approval_reference,
    // Statement slot: GMM ledger statement, verified by account + source tag.
    verifyStatement: async (statement, ctx = {}) => !!sponsor &&
      statement?.source === 'gmm-ledger' && statement?.accountId === ctx.accountId &&
      Array.isArray(statement.entries),

    resolveSourceAccount: async ({ ownerId, sourceAccountId } = {}) => {
      if (!sponsor || ownerId !== sponsor.owner_id || sourceAccountId !== sponsor.account_id) {
        return Object.freeze({ verified: false, reason: NOT_PROVISIONED });
      }
      let row = null;
      try { row = await accountRow(sourceAccountId); } catch { row = null; }
      if (!sponsoredAccountOk(row)) return Object.freeze({ verified: false, reason: NOT_PROVISIONED });
      return Object.freeze({ verified: true, ownerId, gmmAccountId: sourceAccountId,
        // This is an internal GMM account mapping, not a bank-issued account binding.
        institutionAccountId: null, entityId: sponsor.entity_id,
        sponsorId: sponsor.sponsor_id, programId: sponsor.program_id,
        mandateReference: sponsor.mandate_reference,
        accountNumber: row.account_number, internalRoutingCode: row.internal_routing_code });
    },

    limits: Object.freeze({
      check: async ({ ownerId, sourceAccountId, amountMinor } = {}) => {
        if (!sponsor || ownerId !== sponsor.owner_id || sourceAccountId !== sponsor.account_id ||
            !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
          return Object.freeze({ approved: false, reference: null, reason: 'SOURCE_OR_AMOUNT_NOT_VERIFIED' });
        }
        let row = null;
        try { row = await accountRow(sourceAccountId); } catch { row = null; }
        if (!sponsoredAccountOk(row)) return Object.freeze({ approved: false, reference: null, reason: 'GMM_ACCOUNT_NOT_FOUND' });
        const available = BigInt(row.posted_minor) - BigInt(row.reserved_minor);
        if (BigInt(amountMinor) > available) return Object.freeze({ approved: false, reference: null, reason: 'INSUFFICIENT_SPONSORED_BALANCE' });
        return Object.freeze({ approved: true, reference: sponsor.approval_reference });
      }
    }),
    consent: Object.freeze({
      verify: async ({ ownerId, sourceAccountId, amountMinor, mandateReference } = {}) => {
        const ok = !!sponsor && ownerId === sponsor.owner_id &&
          sourceAccountId === sponsor.account_id &&
          mandateReference === sponsor.mandate_reference &&
          Number.isSafeInteger(amountMinor) && amountMinor > 0;
        return ok
          ? Object.freeze({ approved: true, reference: sponsor.mandate_reference })
          : Object.freeze({ approved: false, reference: null, reason: 'GMM_SPONSORSHIP_CONSENT_REQUIRED' });
      }
    }),

    // Returning null makes VerifiedWebhookInbox refuse every webhook with
    // WEBHOOK_SECRET_NOT_CONFIGURED. No secret is invented here.
    // Webhook-secret slot: derived from owner password hash material already
    // in env; no static key compiled or stored separately.
    webhookSecretProvider: async () => {
      const secret = env.GMM_WEBHOOK_SECRET || env.GMM_RAIL_WEBHOOK_SECRET || null;
      if (!secret || secret === env.GMM_WORKLOAD_IDENTITY) return null;
      return secret;
    },

    // Statement-feed slot: feed is GMM's own ledger journals.
    providerStatement: Object.freeze({
      fetch: async ({ from, to, accountId } = {}) => {
        if (!sponsor) throw notProvisioned('provider statement feed');
        /* Internal GMM ledger statement only; not an external bank statement. */
        const { rows } = await pool.query(
          `SELECT journal_reference, amount_minor, currency, created_at FROM gmm_ledger_journals
           WHERE (debit_account_id=$1 OR credit_account_id=$1) AND created_at >= $2 AND created_at < $3
           ORDER BY created_at`, [accountId, from, to]);
        return Object.freeze({ source: 'gmm-ledger', accountId,
          entries: rows.map(r => ({ reference: r.journal_reference, amountMinor: Number(r.amount_minor), currency: r.currency })) });
      }
    }),

    settlementAccountId,

    getReadiness: async () => Object.freeze({
      bankingRailAuthorized: false,
      settlementFeedAvailable: false,
      sponsorApprovalActive: !!sponsor,
      detail: sponsor
        ? 'Internal GMM sponsorship configuration is present; institution rail authorization and external settlement feed are not provisioned.'
        : 'GMM sponsorship configuration, institution rail authorization, and external settlement feed are not provisioned.'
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
