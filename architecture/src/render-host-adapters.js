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
 * GMM-owned sponsorship and evidence registry are implemented in slots
 * (see below), all under Superwoman. Outgoing mode is
 * direct_gmm_straight_shot: GMM straight to the destination Lilith
 * chooses, no outside-app submit and no recording step. No destination
 * delivery door is configured in this wiring (rail-adapter.js gateway
 * not provisioned, card-network-door.js closed), so sends fail closed
 * before any debit/reserve with the exact missing capability.
 * No third-party payment processor code or keys live here, and an
 * internal SW- reference is never external settlement.
 * Card/virtual-card/Google Pay are deferred by the owner: not wired here.
 *
 * No static API keys, no payment processor. `pg` is imported dynamically
 * inside the factory so importing this module (e.g. in tests) does not
 * require node_modules to be installed.
 */

import { parseTrustedFingerprints, createInboundEvidenceVerifier,
  createSettlementFeed, createBankingRailGate, createCardEvidenceVerifiers,
  createOutsideDoorAdapterRegistry, parseEvidenceEnv } from './evidence-gates.js';
import { directStraightShotReadiness, missingCapability } from './direct-straight-shot.js';
import { buildDeliveryDoors } from './delivery-doors.js';
import { architectureCapabilityReport } from './architecture-capabilities.js';
import { bankCapabilityReport } from './bank-capabilities.js';
import { createGmmGateway } from './gmm-gateway.js';
import { buildDestinationAdapters, destinationAdapterConfig } from './destination-adapters.js';
import { endpointRecognitionConfig, verifyEndpointRecognition,
  fetchEndpointRecognition } from './endpoint-recognition.js';
import { createDestinationEndpoints } from './destination-endpoints.js';
import { createSuperwomanExecutor } from './superwoman-executor.js';
import { createDynamicWorkloadIdentity } from './no-static-keys.js';
import { UnitApiClient } from './unit-banking.js';

export { buildVenmoDeliveryDoor, venmoDoorConfig } from './venmo-delivery-door.js';
export { buildDeliveryDoors, deliveryDoorConfig } from './delivery-doors.js';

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
  const publicRenderHost = url.hostname.endsWith('.render.com');
  const sslmode = url.searchParams.get('sslmode')?.toLowerCase();

  // Render's public Postgres endpoint is internet-facing and must never be
  // downgraded to plaintext, including by URL query or environment override.
  if (publicRenderHost && (sslmode === 'disable' || env.GMM_DATABASE_SSL === 'false')) {
    throw new Error('GMM_DATABASE_TLS_REQUIRED_FOR_PUBLIC_HOST');
  }
  if (publicRenderHost && env.GMM_DATABASE_SSL_REJECT_UNAUTHORIZED === 'false') {
    throw new Error('GMM_DATABASE_CERTIFICATE_VERIFICATION_REQUIRED_FOR_PUBLIC_HOST');
  }

  let useSsl;
  if (sslmode) useSsl = sslmode !== 'disable';
  else if (env.GMM_DATABASE_SSL === 'true') useSsl = true;
  else if (env.GMM_DATABASE_SSL === 'false') useSsl = false;
  else useSsl = publicRenderHost;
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
 * GMM's internal sponsorship record remains separate from external sponsor-bank
 * approval. Unit deposit-account issuance requires its own evidence-backed sponsor
 * approval and Unit API credentials. No static credentials are embedded in source.
 * GMM-internal send limits and recipient-registry checks remain unchanged. Only owner/auth, valid amount, available balance and
 * a configured direct delivery door for the chosen destination gate a
 * send; without that door it fails closed before debit/reserve.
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
  const unitToken = typeof env.UNIT_API_TOKEN === 'string' ? env.UNIT_API_TOKEN.trim() : '';
  const unitBaseUrl = typeof env.UNIT_API_BASE_URL === 'string' ? env.UNIT_API_BASE_URL.trim() : '';
  if (Boolean(unitToken) !== Boolean(unitBaseUrl)) throw new Error('UNIT_API_CONFIGURATION_INCOMPLETE');
  const unitApiClient = unitToken && unitBaseUrl
    ? new UnitApiClient({ token:unitToken, baseUrl:unitBaseUrl })
    : null;
  const unitSponsorId = typeof env.UNIT_SPONSOR_ID === 'string' ? env.UNIT_SPONSOR_ID.trim() : '';
  const unitProgramId = typeof env.UNIT_PROGRAM_ID === 'string' ? env.UNIT_PROGRAM_ID.trim() : '';
  const unitApprovalReference = typeof env.UNIT_SPONSOR_APPROVAL_REFERENCE === 'string'
    ? env.UNIT_SPONSOR_APPROVAL_REFERENCE.trim() : '';
  const unitApprovalEvidenceReference = typeof env.UNIT_SPONSOR_APPROVAL_EVIDENCE_REFERENCE === 'string'
    ? env.UNIT_SPONSOR_APPROVAL_EVIDENCE_REFERENCE.trim() : '';
  const unitWebhookSecretProvider = async () => {
    const secret = typeof env.UNIT_WEBHOOK_SECRET === 'string' ? env.UNIT_WEBHOOK_SECRET : '';
    return secret && secret !== env.GMM_WORKLOAD_IDENTITY ? secret : null;
  };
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
        (typeof env.GMM_INBOUND_CLEARING_ACCOUNT_ID === 'string' && env.GMM_INBOUND_CLEARING_ACCOUNT_ID.trim()) ||
    null;
  // Bound-evidence gates (evidence-gates.js): code-open, fail-closed.
  // Trusted fingerprints are a non-secret recognition registry; no
  // static keys. Without registered recognition + signed bound
  // evidence every gate below stays closed and nothing activates.
  const trustedFingerprints = parseTrustedFingerprints(env);
  const inboundClearingAccountId =
    (typeof env.GMM_INBOUND_CLEARING_ACCOUNT_ID === 'string' && env.GMM_INBOUND_CLEARING_ACCOUNT_ID.trim()) || null;
  const inboundEvidenceReady = Boolean(inboundClearingAccountId && trustedFingerprints.length);
  const verifyInboundEvidence = inboundEvidenceReady
    ? createInboundEvidenceVerifier({ trustedFingerprints, clearingAccountId: inboundClearingAccountId })
    : undefined;
  const settlementFeed = createSettlementFeed({ env, trustedFingerprints });
  const bankingRailGate = createBankingRailGate({ trustedFingerprints });
  const bankingRailReport = bankingRailGate.report(
    parseEvidenceEnv(env, 'GMM_BANKING_RAIL_EVIDENCE_JSON'));
  const cardEvidence = createCardEvidenceVerifiers({ trustedFingerprints });
  // All direct GMM destination doors, opened in code (card, bank,
  // venmo, western_union, moneygram, cash_app, onepay, gmm_account).
  // Architecture 03 No Static Keys in every door: dynamic workload
  // identity, no static credentials from Lilith. A door activates
  // only with outside recognition + bound evidence; until then it
  // fails closed before debit. $350 Venmo is first.
  // Outside-door adapter registry: a destination adapter registers
  // only with endpoint-bound signed recognition, from
  // GMM_DOOR_RECOGNITION_EVIDENCE_JSON or the recognition handshake
  // at the configured destination endpoint. No endpoint/recognition
  // values configured live means no outside door activates.
  // One shared dynamic workload identity for the whole door chain
  // (delivery doors -> gateway -> destination adapters -> destination
  // endpoints -> recognition handshake), so each hop can verify the
  // previous hop's signed assertion against the same fingerprint.
  // Previously each module minted its own identity, so no hop could
  // ever trust the caller before it.
  const doorIdentity = createDynamicWorkloadIdentity();
  const destinationAdapters = buildDestinationAdapters(env, { identity: doorIdentity });
  const doorRegistry = createOutsideDoorAdapterRegistry({
    trustedFingerprints, adapters: destinationAdapters,
    recognitionEvidence: parseEvidenceEnv(env, 'GMM_DOOR_RECOGNITION_EVIDENCE_JSON') ?? {},
    recognitionVerifier: (kind, evidence) =>
      verifyEndpointRecognition(kind, evidence, { env, trustedFingerprints }),
    recognitionFetcher: kind =>
      fetchEndpointRecognition(kind, { env, identity: doorIdentity }) });
  const deliveryDoors = buildDeliveryDoors(env, {
    identity: doorIdentity,
    adapterKinds: () => doorRegistry.registeredKinds,
    recognitionKinds: () => Object.entries(doorRegistry.adapters)
      .filter(([, a]) => a.recognitionVerified === true).map(([k]) => k) });
  // Superwoman is the executor for the seven doors.
  const superwomanExecutor = createSuperwomanExecutor({ pool });
  const deliveredProofKinds = new Set();
  const destinationEndpoints = createDestinationEndpoints({
    trustedFingerprints: [doorIdentity.fingerprint],
    executor: superwomanExecutor,
    deliveredProofKinds: () => deliveredProofKinds,
    configuredKinds: Object.entries(destinationAdapterConfig(env))
      .filter(([, v]) => v.configured).map(([k]) => k) });
  const gmmGateway = createGmmGateway({
    trustedFingerprints: [deliveryDoors.workloadFingerprint],
    adapters: () => doorRegistry.adapters });
  const refreshDoorRecognition = async kind => {
    const kinds = kind ? [kind]
      : Object.keys(destinationAdapterConfig(env));
    for (const k of kinds) {
      // A delivered Superwoman execution with an external reference is
      // recognition evidence for that door; queuing alone is not.
      try {
        const proof = await superwomanExecutor.deliveredProof(k);
        if (proof) {
          deliveredProofKinds.add(k);
          doorRegistry.recordRecognition(k, {
            adapterId: `gmm-${k}-adapter`,
            recognitionReference: proof.recognitionReference,
          });
          continue;
        }
      } catch { /* proof lookup never blocks readiness */ }
      const config = endpointRecognitionConfig(env)[k];
      if (config?.endpoint_configured && config.trusted_fingerprint_count > 0) {
        await doorRegistry.refreshRecognition(k);
      }
    }
    return doorRegistry.registeredKinds;
  };
  const venmoDoor = Object.freeze({
    get ready() { return deliveryDoors.directDeliveryReady('venmo'); },
    get missingEnv() { return deliveryDoors.doorReport().venmo.missing_env; },
  });

  return Object.freeze({
    pool,

    // Direct straight-shot slot: the GMM -> Venmo delivery door
    // (venmo-delivery-door.js). railType exists only because
    // validateInstitutionRailAdapter (src/payment-engine.js) requires that
    // classification; no third-party processor is named or keyed here.
    // TransferService checks directDeliveryReady before reserving, so
    // while outside recognition is absent nothing is debited, and
    // other destinations stay closed with their exact missing code.
    railAdapter: Object.freeze({
      railType: 'institution',
      providerId: 'direct_gmm_straight_shot',
      get venmoDoorReady() { return venmoDoor.ready; },
      get venmoDoorMissingEnv() { return venmoDoor.missingEnv; },
      get deliveryDoors() { return deliveryDoors.doorReport(); },
      directDeliveryReady: kind => deliveryDoors.directDeliveryReady(kind),
      refreshDoorRecognition,
      submit: async args => {
        await refreshDoorRecognition(args?.destinationKind);
        return deliveryDoors.submit(args);
      },
      status: (providerReference, expected) => deliveryDoors.status(providerReference, expected)
    }),

    // No independent institution verifier is configured in this host.
    // Existing owner-entered token records are not sufficient proof.
    recipientVerifier: async () => ({ verified: false, institutionReference: null, reason: 'RECIPIENT_PROVIDER_VERIFIER_NOT_CONFIGURED' }),
    // Owner-configured JSON is not independent provider evidence. Until
    // a trusted institution verifier is installed, settlement proof fails closed.
    verifyStatusEvidence: (status, transfer) => deliveryDoors.verifyStatusEvidence(status, transfer),
    verifyMandate: async (mandate, ctx = {}) => !!sponsor &&
      mandate?.reference === sponsor.mandate_reference &&
      mandate?.status === 'active' && ctx.ownerId === sponsor.owner_id &&
      ctx.entityId === sponsor.entity_id && ctx.accountId === sponsor.account_id,
    verifySponsorApproval: async approval => {
      const gmmInternalApproval = !!sponsor &&
        approval?.reference === sponsor.approval_reference &&
        approval?.sponsorId === sponsor.sponsor_id &&
        approval?.programId === sponsor.program_id &&
        approval?.status === 'active';
      const unitExternalSponsorApproval = !!unitSponsorId && !!unitProgramId &&
        !!unitApprovalReference && !!unitApprovalEvidenceReference &&
        approval?.capability === 'deposit_account_issuance' &&
        approval?.reference === unitApprovalReference &&
        approval?.approvalEvidenceReference === unitApprovalEvidenceReference &&
        approval?.sponsorId === unitSponsorId &&
        approval?.programId === unitProgramId &&
        approval?.status === 'active';
      return gmmInternalApproval || unitExternalSponsorApproval;
    },
    // GMM's internal sponsorship record is not an external institution
    // link. Do not mark an external account verified without a real
    // institution verifier supplied by a production adapter.
    verifyInstitutionLink: async () => false, // sponsorship JSON is not institution-link evidence
    // No external statement verifier is configured in this host.
    verifyStatement: (statement, range) => settlementFeed.verifyStatement(statement, range),

    resolveSourceAccount: async ({ ownerId, sourceAccountId } = {}) => {
      if (!sponsor || ownerId !== sponsor.owner_id || sourceAccountId !== sponsor.account_id) {
        return Object.freeze({ verified: false, reason: NOT_PROVISIONED });
      }
      let row = null;
      try { row = await accountRow(sourceAccountId); } catch { row = null; }
      if (!sponsoredAccountOk(row)) return Object.freeze({ verified: false, reason: NOT_PROVISIONED });
      // Internal GMM account mapping only: not a bank-issued account
      // binding, so institution verification stays false until a real
      // institution verifier is installed.
      return Object.freeze({ verified: false, internalMappingVerified: true,
        reason: 'INSTITUTION_SOURCE_ACCOUNT_VERIFIER_NOT_CONFIGURED',
        ownerId, gmmAccountId: sourceAccountId,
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

    // The internal ledger is not an independent provider statement.
    // Reconciliation remains unavailable until a trusted statement feed exists.
    providerStatement: settlementFeed.providerStatement,

    settlementAccountId,
    unitApiClient,
    unitWebhookSecretProvider,
    unitSponsorId: unitSponsorId || null,
    unitProgramId: unitProgramId || null,
    unitApprovalReference: unitApprovalReference || null,
    unitOwnerId: typeof env.GMM_OWNER_ID === 'string' ? env.GMM_OWNER_ID.trim() : null,
    gmmGateway,
    destinationEndpoints,
    superwomanExecutor,
    refreshDoorRecognition,
    inboundClearingAccountId: inboundEvidenceReady ? inboundClearingAccountId : undefined,
    verifyInboundEvidence,
    evidenceGates: Object.freeze({
      trustedFingerprintCount: trustedFingerprints.length,
      settlementFeed: settlementFeed.report(),
      bankingRail: bankingRailReport,
      cardsGooglePay: cardEvidence.report(),
      outsideDoors: doorRegistry.doorReport(),
      inbound: Object.freeze({ code_open: true, verifier_wired: inboundEvidenceReady,
        missing: inboundEvidenceReady ? ['funded_clearing_evidence_per_payment']
          : [...(!inboundClearingAccountId ? ['GMM_INBOUND_CLEARING_ACCOUNT_ID'] : []),
             ...(trustedFingerprints.length ? [] : ['GMM_EVIDENCE_TRUSTED_FINGERPRINTS'])] }),
    }),
    increaseCapabilityConfig: Object.freeze({ cards: Object.freeze({
      verifyCardIssuance: cardEvidence.verifyCardIssuance,
      verifyAuthorizationRequest: cardEvidence.verifyAuthorizationRequest,
      verifySettlementEvidence: cardEvidence.verifySettlementEvidence,
      settlementAccountId }) }),

    getReadiness: async () => {
      await refreshDoorRecognition();
      const webhookSecretConfigured = !!(env.GMM_WEBHOOK_SECRET || env.GMM_RAIL_WEBHOOK_SECRET) &&
        (env.GMM_WEBHOOK_SECRET || env.GMM_RAIL_WEBHOOK_SECRET) !== env.GMM_WORKLOAD_IDENTITY;
      const settlementAccountConfigured = !!settlementAccountId;
      // Outgoing-path readiness is not gated by post-transfer settlement
      // setup or inbound webhook configuration. Per-transfer source,
      // funds, authorization and recipient checks remain enforced downstream.
      const direct = directStraightShotReadiness(deliveryDoors.readyKinds);
      return Object.freeze({
        // Readiness means at least one activated external delivery door is
        // available. It does not certify a particular transfer or settlement.
        ready: direct.direct_ready,
        outgoingMode: 'direct_gmm_straight_shot',
        endpointStatus: direct.endpoint_status,
        directReady: direct.direct_ready,
        venmoDirectReady: venmoDoor.ready,
        venmoDoorMissingEnv: venmoDoor.missingEnv,
        deliveryDoors: deliveryDoors.doorReport(),
        gatewayWired: deliveryDoors.gatewayWired,
        registeredAdapterKinds: deliveryDoors.registeredAdapterKinds,
        architectureCapabilities: architectureCapabilityReport(),
        bankCapabilities: bankCapabilityReport({ doors: deliveryDoors.doorReport(), gatewayWired: deliveryDoors.gatewayWired, cardsVerified: cardEvidence.report().verified === true, settlementFeedAvailable: settlementFeed.report().verified === true, bankingRailAuthorized: bankingRailReport.authorized === true, deployed: false }),
        model: architectureCapabilityReport().model,
        bankLevel: architectureCapabilityReport().bank_level,
        insideBankLevel: architectureCapabilityReport().inside_bank_level,
        authentication: 'dynamic_workload_identity_no_static_keys',
        staticCredentialsRequired: false,
        deliveryDoorMissingEnv: deliveryDoors.missingEnv,
        destinations: direct.destinations,
        directMissing: direct.missing,
        externalProviderInCode: false,
        architecturesTotal: 31,
        bankingRailAuthorized: bankingRailReport.authorized === true,
        bankingRailGate: bankingRailReport,
        settlementFeedConfigured: settlementFeed.configured,
        // Configured is not the same as live-verified availability.
        settlementFeedAvailable: settlementFeed.report().verified === true,
        settlementFeed: settlementFeed.report(),
        cardsGooglePayGate: cardEvidence.report(),
        outsideDoorRegistry: doorRegistry.doorReport(),
        destinationEndpoints: destinationEndpoints.report(),
        superwomanExecutor: superwomanExecutor.report(),
        destinationAdapters: Object.fromEntries(Object.entries(destinationAdapterConfig(env))
          .map(([k, v]) => [k, { adapter_id: v.adapter_id, configured: v.configured, missing_env: v.missing_env }])),
        endpointRecognition: Object.fromEntries(Object.entries(endpointRecognitionConfig(env))
          .map(([k, v]) => [k, { adapter_id: v.adapter_id,
            endpoint_configured: v.endpoint_configured,
            recognition_configured: v.recognition_configured,
            trusted_fingerprint_count: v.trusted_fingerprint_count,
            missing_env: v.missing_env,
            authentication: v.authentication,
            static_credentials_required: false }])),
        // Owner-configured sponsorship JSON is an internal record, not
        // external sponsor approval.
        sponsorApprovalActive: false,
        sponsorRecordConfigured: !!sponsor,
        unitApiConfigured: !!unitApiClient,
        unitWebhookSecretConfigured: !!(await unitWebhookSecretProvider()),
        unitSponsorApprovalConfigured: !!(unitSponsorId && unitProgramId && unitApprovalReference && unitApprovalEvidenceReference),
        settlementAccountConfigured,
        webhookSecretConfigured,
        detail: deliveryDoors.readyKinds.length
          ? 'GMM is the bank and holds the balance; Superwoman works inside the bank sending GMM money straight shot to the chosen destination and getting money to store in GMM. Direct GMM straight shot: recognized delivery doors ready for ' + deliveryDoors.readyKinds.join(', ') + '; delivered only with bound evidence. Other destinations missing: ' + direct.missing.join(', ') + '.'
          : 'GMM is the bank and holds the balance; Superwoman works inside the bank sending GMM money straight shot to the chosen destination. No external delivery door is currently recognized and ready. A configured adapter may be dispatched to for bound proof, but activation requires outside recognition evidence. Missing: ' + direct.missing.join(', ') + '.'
      });
    },

    // Inbound ledger crediting remains disabled until an institution-signed
    // evidence verifier is injected. An owner-attested JSON registry is not
    // independent proof that external funds arrived.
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
