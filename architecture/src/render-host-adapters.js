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
 * (see below), all under Superwoman. Outgoing execution is
 * GMM -> Superwoman -> Welcome (external Sterling Bank) -> receiving
 * destination. Superwoman's executor is wired to the configured
 * Welcome delivery door; the door still requires a real external
 * gateway/adapter and bound institution evidence before sending.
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
import { MAX_EXTERNAL_SEND_MINOR } from './authorization.js';

export { buildVenmoDeliveryDoor, venmoDoorConfig } from './venmo-delivery-door.js';
export { buildDeliveryDoors, deliveryDoorConfig } from './delivery-doors.js';

const NOT_PROVISIONED = 'GMM_INSTITUTION_NOT_PROVISIONED';

function notProvisioned(what) {
  const error = new Error(`DELIVERY_DOOR_UNAVAILABLE:${what}`);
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
 * Sponsor = Superwoman/GMM itself. No third party, no outside sponsor bank fields,
 * no static keys, no GMM-internal send limit or recipient-registry block
 * on owner sends. Only owner/auth, valid amount, available balance and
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

export function buildFailClosedHostAdapters({ pool, env = {}, fetchImpl } = {}) {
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
  const destinationAdapters = buildDestinationAdapters(env, { identity: doorIdentity, ...(fetchImpl ? { fetchImpl } : {}) });
  const doorRegistry = createOutsideDoorAdapterRegistry({
    trustedFingerprints, adapters: destinationAdapters,
    recognitionEvidence: parseEvidenceEnv(env, 'GMM_DOOR_RECOGNITION_EVIDENCE_JSON') ?? {},
    recognitionVerifier: (kind, evidence) =>
      verifyEndpointRecognition(kind, evidence, { env, trustedFingerprints }),
    recognitionFetcher: kind =>
      fetchEndpointRecognition(kind, { env, identity: doorIdentity }) });
  const deliveryDoors = buildDeliveryDoors(env, {
    ...(fetchImpl ? { fetchImpl } : {}),
    identity: doorIdentity,
    adapterKinds: () => doorRegistry.registeredKinds,
    recognitionKinds: () => Object.entries(doorRegistry.adapters)
      .filter(([, a]) => a.recognitionVerified === true).map(([k]) => k) });
  // Superwoman owns the execution hop. Wire the executor to the
  // already-configured GMM -> Superwoman -> Welcome -> destination
  // delivery door. The door itself remains fail-closed until its
  // external gateway and destination adapter are configured.
  // Submitted/processing is outcome-unknown (never falsely failed or
  // delivered); only a separately queried, bound settled response
  // can satisfy the executor's independent delivery verifier.
  const dispatchWelcomeDestination = async (kind, body) => {
    const result = await deliveryDoors.submit({
      transferId: body.transfer_id,
      sourceAccountId: body.source_account_id ?? null,
      amountMinor: body.amount_minor,
      currency: body.currency,
      recipientReference: body.recipient_reference,
      idempotencyKey: body.idempotency_key,
      destinationKind: kind,
      destinationLast4: body.destination_last4 ?? null,
      destination: body.destination ?? null,
    });
    if (result?.state === 'settled' && result.providerReference) {
      return { status: 'delivered', external_reference: result.providerReference };
    }
    // A timeout/network error, HTTP ambiguity, or unbound response may
    // have reached the outside gateway. Keep the execution reserved and
    // require status confirmation; never release/retry it as a definite
    // failure. Only a clear pre-dispatch blocker or explicit rejection
    // is classified as not-sent/failed by the executor.
    if (['DELIVERY_DOOR_NOT_DELIVERED', 'DELIVERY_DOOR_FAILED',
      'DELIVERY_DOOR_UNBOUND_CONFIRMATION'].includes(result?.reason) ||
      String(result?.reason ?? '').startsWith('DELIVERY_DOOR_HTTP_')) {
      return { status: 'processing', external_reference: result.providerReference ?? null,
        reason: result.reason };
    }
    if (result?.state === 'incomplete') {
      return { status: 'not_sent', reason: result.reason ?? 'WELCOME_DESTINATION_NOT_CONFIGURED' };
    }
    return { status: 'failed', reason: result?.reason ?? 'WELCOME_DESTINATION_DISPATCH_REJECTED' };
  };
  const verifyWelcomeDestinationDelivery = async expected => {
    const status = await deliveryDoors.status(expected.externalReference, {
      transferId: expected.transferId,
      sourceAccountId: expected.sourceAccountId ?? null,
      amountMinor: expected.amountMinor,
      currency: expected.currency,
      destinationKind: expected.destinationKind,
      recipientReference: expected.recipientReference,
    });
    return {
      verified: status?.providerVerified === true && status?.state === 'settled',
      settled: status?.state === 'settled',
      status: status?.state,
      externalReference: status?.providerReference,
      transferId: status?.transferId,
      amountMinor: status?.amountMinor,
      currency: status?.currency,
      destinationKind: status?.destinationKind,
      recipientReference: status?.recipientReference,
      evidenceReference: status?.evidenceId,
    };
  };
  const superwomanExecutor = createSuperwomanExecutor({
    pool,
    dispatch: dispatchWelcomeDestination,
    verifyExternalDelivery: verifyWelcomeDestinationDelivery,
  });
  const destinationEndpoints = createDestinationEndpoints({
    trustedFingerprints: [doorIdentity.fingerprint],
    executor: superwomanExecutor,
    configuredKinds: Object.keys(destinationAdapterConfig(env)) });
  const gmmGateway = createGmmGateway({
    trustedFingerprints: [deliveryDoors.workloadFingerprint],
    adapters: () => doorRegistry.adapters });
  // Recognition is independent of delivery. Never use a completed
  // delivery as recognition evidence and never make readiness depend
  // on a prior send having happened.
  const refreshDoorRecognition = async kind => {
    const kinds = kind ? [kind]
      : Object.keys(destinationAdapterConfig(env));
    await Promise.all(kinds.map(k => doorRegistry.refreshRecognition(k)));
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
      // Recognition refresh is records/readiness only, never in the
      // dispatch path.
      submit: args => deliveryDoors.submit(args),
      status: (providerReference, expected) => deliveryDoors.status(providerReference, expected)
    }),

    // Fail-closed gates, bound to the owner-configured sponsorship
    // record (GMM_SPONSORSHIP_JSON) and the account row. No sponsor
    // record, no match, no approval: every gate below answers false.
    // There are no auto-true slots and no GMM-AUTHORIZED stamps.
    recipientVerifier: async ({ ownerId, destinationToken } = {}) => {
      const match = sponsor && ownerId === sponsor.owner_id
        ? sponsor.recipients.find(r => r && (r.token === destinationToken ||
            r.reference === destinationToken))
        : null;
      if (!match) {
        return Object.freeze({ verified: false, recipientReference: null,
          institutionReference: null, reason: 'RECIPIENT_NOT_VERIFIED' });
      }
      return Object.freeze({ verified: true,
        recipientReference: match.reference ?? match.token,
        institutionReference: match.reference ?? match.token, reason: null });
    },
    verifyStatusEvidence: (status, transfer) => deliveryDoors.verifyStatusEvidence(status, transfer),
    verifyMandate: async (mandate, ctx = {}) => Boolean(sponsor && mandate &&
      mandate.reference === sponsor.mandate_reference &&
      mandate.ownerId === sponsor.owner_id &&
      mandate.entityId === sponsor.entity_id &&
      (mandate.status == null || mandate.status === 'active') &&
      (ctx.ownerId == null || ctx.ownerId === sponsor.owner_id) &&
      (ctx.entityId == null || ctx.entityId === sponsor.entity_id) &&
      (ctx.accountId == null || ctx.accountId === sponsor.account_id)),
    verifySponsorApproval: async (approval = {}) => Boolean(sponsor && approval &&
      approval.reference === sponsor.approval_reference &&
      approval.sponsorId === sponsor.sponsor_id &&
      approval.programId === sponsor.program_id &&
      (approval.status == null || approval.status === 'active')),
    // Welcome is Lilith's external bank; GMM is sponsor/issuer of
    // record. An institution link verifies only for the sponsored
    // owner, a Welcome/GMM institution id, and the approval evidence
    // on record. No third-party institution is ever verified here.
    verifyInstitutionLink: async ({ ownerId, institutionId, verificationEvidence } = {}) =>
      Boolean(sponsor && ownerId === sponsor.owner_id &&
        ['welcome', 'gmm'].includes(String(institutionId ?? '').toLowerCase()) &&
        verificationEvidence?.id === sponsor.approval_reference),
    verifyStatement: (statement, range) => settlementFeed.verifyStatement(statement, range),

    resolveSourceAccount: async ({ ownerId, sourceAccountId } = {}) => {
      const denied = Object.freeze({ verified: false,
        internalMappingVerified: false, reason: NOT_PROVISIONED,
        ownerId: ownerId ?? null, gmmAccountId: sourceAccountId ?? null,
        institutionAccountId: null, authorized: false, entityId: null,
        sponsorId: null, programId: null, mandateReference: null,
        accountNumber: null, internalRoutingCode: null });
      if (!sponsor || ownerId !== sponsor.owner_id ||
          sourceAccountId !== sponsor.account_id) return denied;
      let row = null;
      try { row = await accountRow(sourceAccountId); } catch { row = null; }
      if (!sponsoredAccountOk(row)) return denied;
      return Object.freeze({ verified: true, internalMappingVerified: true,
        reason: null,
        ownerId, gmmAccountId: sourceAccountId,
        institutionAccountId: sourceAccountId, authorized: true,
        entityId: sponsor.entity_id,
        sponsorId: sponsor.sponsor_id, programId: sponsor.program_id,
        mandateReference: sponsor.mandate_reference,
        accountNumber: row.account_number,
        internalRoutingCode: row.internal_routing_code });
    },

    limits: Object.freeze({
      check: async ({ ownerId, sourceAccountId, destinationAccountId, amountMinor } = {}) => {
        const cap = Number.isSafeInteger(sponsor?.max_amount_minor) &&
            sponsor.max_amount_minor > 0
          ? Math.min(sponsor.max_amount_minor, MAX_EXTERNAL_SEND_MINOR)
          : MAX_EXTERNAL_SEND_MINOR;
        // Internal GMM->GMM (destinationAccountId present): owner-bound
        // + cap; the internal service already verified both accounts
        // belong to the owner and are active. External: source must
        // be the sponsored account.
        const sourceOk = destinationAccountId
          ? Boolean(sourceAccountId && sourceAccountId !== destinationAccountId)
          : sourceAccountId === sponsor?.account_id;
        const internal = Boolean(destinationAccountId);
        const approved = internal
          ? Boolean(ownerId && sourceAccountId && sourceAccountId !== destinationAccountId &&
              Number.isSafeInteger(amountMinor) && amountMinor > 0 &&
              amountMinor <= MAX_EXTERNAL_SEND_MINOR)
          : Boolean(sponsor && ownerId === sponsor.owner_id && sourceOk &&
              Number.isSafeInteger(amountMinor) && amountMinor > 0 &&
              amountMinor <= cap);
        if (!approved) {
          return Object.freeze({ approved: false, reference: null,
            reason: 'TRANSFER_LIMIT_EXCEEDED' });
        }
        // Internal GMM account moves use the authenticated owner's
        // internal authorization policy; they do not require external
        // sponsorship approval or invent an external bank reference.
        return Object.freeze({ approved: true,
          reference: internal
            ? `gmm-internal-limit:${ownerId}:${sourceAccountId}:${destinationAccountId}`
            : sponsor.approval_reference });
      }
    }),
    consent: Object.freeze({
      verify: async ({ ownerId, sourceAccountId, destinationAccountId, amountMinor, mandateReference } = {}) => {
        // Internal GMM->GMM: owner-bound consent under the mandate on
        // record. External: exact mandate + sponsored source required.
        const bound = destinationAccountId
          ? Boolean(sourceAccountId && sourceAccountId !== destinationAccountId)
          : sourceAccountId === sponsor?.account_id &&
            mandateReference === sponsor?.mandate_reference;
        const internal = Boolean(destinationAccountId);
        const approved = internal
          ? Boolean(ownerId && sourceAccountId && sourceAccountId !== destinationAccountId &&
              Number.isSafeInteger(amountMinor) && amountMinor > 0 &&
              amountMinor <= MAX_EXTERNAL_SEND_MINOR)
          : Boolean(sponsor && ownerId === sponsor.owner_id && bound &&
              Number.isSafeInteger(amountMinor) && amountMinor > 0 &&
              amountMinor <= MAX_EXTERNAL_SEND_MINOR);
        if (!approved) {
          return Object.freeze({ approved: false, reference: null,
            reason: 'TRANSFER_CONSENT_REQUIRED' });
        }
        // Internal consent is scoped to the authenticated owner and
        // exact GMM account pair; no outside sponsor is represented.
        return Object.freeze({ approved: true,
          reference: internal
            ? `gmm-internal-consent:${ownerId}:${sourceAccountId}:${destinationAccountId}`
            : sponsor.mandate_reference });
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
        // GMM contains no external provider SDK or provider credentials.
        // Destination doors are reported independently from architecture slots.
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
        // A configured sponsorship record is not approval; approval
        // is verified per send against the record. Active only when
        // the record exists.
        sponsorApprovalActive: !!sponsor,
        sponsorRecordConfigured: !!sponsor,
        settlementAccountConfigured,
        webhookSecretConfigured,
        detail: 'GMM -> Superwoman authorization/orchestration/execution -> Welcome external Sterling Bank -> receiving destination. External doors open: ' + deliveryDoors.readyKinds.join(', ') + '. Completion requires bound external delivery evidence.',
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
