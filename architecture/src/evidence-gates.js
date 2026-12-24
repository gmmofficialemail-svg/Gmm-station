/**
 * Bound-evidence gates (Superwoman, 31 architectures: 02 no payment
 * processor, 03 no static keys, 12 reconciliation, 31 GMM governance).
 *
 * Every gate here is code-open and fail-closed. A gate verifies only
 * evidence that is (a) signed with a short-lived dynamic workload
 * assertion (no-static-keys.js) by an identity whose public-key
 * fingerprint is registered in GMM_EVIDENCE_TRUSTED_FINGERPRINTS
 * (non-secret recognition registry, comma-separated SHA-256 hex), and
 * (b) bound field-for-field to the record it claims to prove.
 * Self-attested JSON, owner notes and unregistered signers never verify.
 * Nothing here activates a door, credits a ledger, provisions a card or
 * authorizes a rail by configuration alone: activation requires the
 * real outside recognition / funded clearing / issuer evidence that
 * these verifiers check, plus the bound result of using it.
 */
import { verifyDynamicAssertion, createDynamicWorkloadIdentity } from './no-static-keys.js';
import { EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
import { normalizeDestinationKind } from './direct-straight-shot.js';
import { verifyEvidenceObject, evidenceObjectGateReport } from './evidence-object.js';
export { verifyEvidenceObject, evidenceObjectGateReport };

export const EVIDENCE_AUDIENCES = Object.freeze({
  inbound: 'gmm-inbound-evidence',
  settlementFeed: 'gmm-settlement-feed',
  bankingRail: 'gmm-banking-rail-evidence',
  cardIssuance: 'gmm-card-issuance-evidence',
  cardAuthorization: 'gmm-card-authorization-evidence',
  cardSettlement: 'gmm-card-settlement-evidence',
  googlePay: 'gmm-google-pay-tokenization-evidence',
  doorRecognition: 'gmm-outside-door-recognition',
});

const FINGERPRINT = /^[0-9a-f]{64}$/;
const str = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 256;
const posInt = v => Number.isSafeInteger(v) && v > 0;

export function parseTrustedFingerprints(env = {}) {
  const raw = typeof env.GMM_EVIDENCE_TRUSTED_FINGERPRINTS === 'string'
    ? env.GMM_EVIDENCE_TRUSTED_FINGERPRINTS : '';
  return Object.freeze([...new Set(raw.split(',')
    .map(s => s.trim().toLowerCase()).filter(s => FINGERPRINT.test(s)))]);
}

/**
 * Verify a signed evidence envelope: { payload, assertion, public_key }.
 * The assertion must be audience-bound, unexpired, signed by a trusted
 * fingerprint, and hash-bound to the exact payload. Returns the payload
 * or null. Never throws on hostile input.
 */
export function verifyBoundEvidence(envelope, { audience, trustedFingerprints = [], destinationKind, clock } = {}) {
  try {
    if (!envelope || typeof envelope !== 'object') return null;
    const payload = envelope.payload;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const payloadText = JSON.stringify(payload);
    const verified = verifyDynamicAssertion({
      assertion: envelope.assertion,
      publicKey: envelope.public_key ?? envelope.publicKey,
      trustedFingerprints, audience, destinationKind,
      payload: payloadText, clock,
    });
    if (!verified) return null;
    return Object.freeze({ ...payload, signer_fingerprint: verified.fingerprint });
  } catch { return null; }
}

const unverified = Object.freeze({ verified: false });

/**
 * Inbound bound-evidence verifier + funded clearing evidence path.
 * Evidence payload must bind: evidence_reference, source_reference,
 * amount_minor, currency USD, account_id, owner_id, clearing_account_id,
 * funded_amount_minor >= amount, funded_status settled|cleared|funded.
 * The ledger-side funded check stays in inbound-payments.js (clearing
 * balance must actually cover the credit); this verifier proves the
 * outside funds were received into that clearing account.
 */
export function createInboundEvidenceVerifier({ trustedFingerprints = [], clearingAccountId = null, clock } = {}) {
  return async (evidence, payment) => {
    const p = verifyBoundEvidence(evidence, {
      audience: EVIDENCE_AUDIENCES.inbound, trustedFingerprints, clock });
    if (!p || !payment) return unverified;
    if (!str(p.evidence_reference) || p.source_reference !== payment.sourceReference ||
        p.amount_minor !== payment.amountMinor || p.currency !== 'USD' ||
        p.account_id !== payment.accountId || p.owner_id !== payment.ownerId ||
        !clearingAccountId || p.clearing_account_id !== clearingAccountId ||
        !posInt(p.funded_amount_minor) || p.funded_amount_minor < payment.amountMinor ||
        !['settled', 'cleared', 'funded'].includes(String(p.funded_status ?? '').toLowerCase())) {
      return unverified;
    }
    return Object.freeze({
      verified: true, evidenceReference: p.evidence_reference,
      sourceReference: p.source_reference, amountMinor: p.amount_minor,
      currency: 'USD', accountId: p.account_id, ownerId: p.owner_id,
      clearingAccountId: p.clearing_account_id,
      fundedAmountMinor: p.funded_amount_minor, fundedClearing: true,
      signerFingerprint: p.signer_fingerprint,
    });
  };
}

function validFeedEntries(entries) {
  if (!Array.isArray(entries) || entries.length > 10000) return false;
  const seen = new Set();
  for (const e of entries) {
    if (!e || !str(e.reference) || !Number.isSafeInteger(e.amountMinor) ||
        e.amountMinor === 0 || e.currency !== 'USD' || seen.has(e.reference)) return false;
    seen.add(e.reference);
  }
  return true;
}

/**
 * Settlement feed ingestion/verification path. A feed statement is a
 * signed envelope whose payload binds account_id, from, to,
 * feed_reference and entries [{reference, amountMinor, currency}].
 * Ingestion normalizes only verified statements; reconciliation
 * (reconciliation.js) consumes providerStatement.fetch + verifyStatement.
 * Fetch uses a dynamic assertion (no static keys) against
 * GMM_SETTLEMENT_FEED_URL; without URL + trusted fingerprints it throws
 * fail-closed and verifyStatement is always false.
 */
export function createSettlementFeed({ env = {}, trustedFingerprints = [], fetchImpl = globalThis.fetch,
  identity = createDynamicWorkloadIdentity(), clock } = {}) {
  const url = typeof env.GMM_SETTLEMENT_FEED_URL === 'string' ? env.GMM_SETTLEMENT_FEED_URL.trim() : '';
  let httpsUrl = false;
  try { httpsUrl = new URL(url).protocol === 'https:'; } catch { httpsUrl = false; }
  const configured = httpsUrl && trustedFingerprints.length > 0;
  const missing = [
    !httpsUrl && 'GMM_SETTLEMENT_FEED_URL',
    trustedFingerprints.length === 0 && 'GMM_EVIDENCE_TRUSTED_FINGERPRINTS',
  ].filter(Boolean);

  function ingest(statement, { from, to, accountId } = {}) {
    const p = verifyBoundEvidence(statement, {
      audience: EVIDENCE_AUDIENCES.settlementFeed, trustedFingerprints, clock });
    if (!p || p.account_id !== accountId || p.from !== from || p.to !== to ||
        !str(p.feed_reference) || !validFeedEntries(p.entries)) {
      throw new Error('SETTLEMENT_FEED_EVIDENCE_INVALID');
    }
    return Object.freeze({
      accountId, from, to, feedReference: p.feed_reference,
      signerFingerprint: p.signer_fingerprint,
      entries: Object.freeze(p.entries.map(e => Object.freeze({
        reference: e.reference, amountMinor: e.amountMinor, currency: 'USD' }))),
    });
  }

  return Object.freeze({
    configured, missing: Object.freeze(missing),
    report: () => Object.freeze({
      code_open: true, configured, verified: false,
      authentication: 'dynamic_workload_identity_no_static_keys',
      static_credentials_required: false, missing: Object.freeze([...missing]),
    }),
    ingest,
    providerStatement: Object.freeze({
      fetch: async ({ from, to, accountId } = {}) => {
        if (!configured) {
          const e = new Error('EXTERNAL_RAIL_NOT_PROVISIONED:settlement feed not configured');
          e.missing = missing; throw e;
        }
        const payload = JSON.stringify({ account_id: accountId, from, to });
        const a = identity.signAssertion({ audience: EVIDENCE_AUDIENCES.settlementFeed, payload });
        const target = new URL(url);
        target.searchParams.set('account_id', String(accountId ?? ''));
        target.searchParams.set('from', String(from ?? ''));
        target.searchParams.set('to', String(to ?? ''));
        const res = await fetchImpl(target.toString(), { method: 'GET', headers: {
          'X-GMM-Assertion': a.assertion,
          'X-GMM-Workload-Public-Key': a.publicKey,
          'X-GMM-Workload-Fingerprint': a.fingerprint } });
        if (!res?.ok) throw new Error(`SETTLEMENT_FEED_HTTP_${res?.status ?? 'UNKNOWN'}`);
        const statement = await res.json().catch(() => null);
        return ingest(statement, { from, to, accountId });
      },
    }),
    verifyStatement: async (statement, range = {}) => {
      // Signed envelope: verify + bind directly.
      if (statement?.payload) {
        try { ingest(statement, range); return true; } catch { return false; }
      }
      // Already-ingested statement from providerStatement.fetch above:
      // accept only with a trusted signer fingerprint and exact binding.
      return Boolean(statement && str(statement.feedReference) &&
        trustedFingerprints.includes(statement.signerFingerprint) &&
        statement.accountId === range.accountId &&
        statement.from === range.from && statement.to === range.to &&
        validFeedEntries(statement.entries));
    },
  });
}

/**
 * Banking-rail evidence gate. Authorized only by signed evidence binding
 * rail, authorization_reference, sponsor_reference, routing_reference
 * (ABA or sponsor routing evidence id), account_id and status active.
 * Configuration alone never authorizes.
 */
export function createBankingRailGate({ trustedFingerprints = [], clock } = {}) {
  const verify = (evidence, expected = {}) => {
    const p = verifyBoundEvidence(evidence, {
      audience: EVIDENCE_AUDIENCES.bankingRail, trustedFingerprints, clock });
    if (!p || p.authorized !== true || String(p.status ?? '').toLowerCase() !== 'active' ||
        !str(p.rail) || !str(p.authorization_reference) || !str(p.sponsor_reference) ||
        !str(p.routing_reference) || !str(p.account_id)) return unverified;
    if (expected.accountId && p.account_id !== expected.accountId) return unverified;
    if (expected.rail && p.rail !== expected.rail) return unverified;
    return Object.freeze({ verified: true, authorized: true, rail: p.rail,
      authorizationReference: p.authorization_reference,
      sponsorReference: p.sponsor_reference, routingReference: p.routing_reference,
      accountId: p.account_id, signerFingerprint: p.signer_fingerprint });
  };
  return Object.freeze({
    verify,
    report: (evidence, expected) => {
      const v = evidence ? verify(evidence, expected) : unverified;
      return Object.freeze({
        code_open: true, authorized: v.verified === true,
        authentication: 'dynamic_workload_identity_no_static_keys',
        static_credentials_required: false,
        missing: v.verified ? [] : ['banking_rail_authorization_evidence'],
        ...(v.verified ? { rail: v.rail, authorization_reference: v.authorizationReference } : {}),
      });
    },
  });
}

const CARD_TOKEN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Cards / Google Pay evidence gates, shaped for cards.js verifiers.
 * Issuance, authorization, settlement and Google Pay tokenization each
 * require their own signed, bound evidence. Tap-to-pay requires the
 * tokenization payload to also carry tap_to_pay_certified:true with a
 * certification_reference; provisioning alone never enables it.
 */
export function createCardEvidenceVerifiers({ trustedFingerprints = [], clock } = {}) {
  const gate = audience => evidence => verifyBoundEvidence(evidence, {
    audience, trustedFingerprints, clock });
  return Object.freeze({
    verifyCardIssuance: async (evidence, card) => {
      const p = gate(EVIDENCE_AUDIENCES.cardIssuance)(evidence);
      if (!p || !card || p.card_id !== card.id || p.account_id !== card.accountId ||
          !str(p.evidence_reference) || !str(p.issuer_reference) ||
          typeof p.card_token !== 'string' || !CARD_TOKEN.test(p.card_token) ||
          typeof p.last4 !== 'string' || !/^[0-9]{4}$/.test(p.last4) ||
          !Number.isInteger(p.expiration_month) || p.expiration_month < 1 || p.expiration_month > 12 ||
          !Number.isInteger(p.expiration_year) || p.expiration_year < 2000 ||
          String(p.status ?? '').toLowerCase() !== 'issued') return unverified;
      return Object.freeze({ verified: true, evidenceReference: p.evidence_reference,
        cardId: p.card_id, cardToken: p.card_token, last4: p.last4,
        expirationMonth: p.expiration_month, expirationYear: p.expiration_year,
        issuerReference: p.issuer_reference });
    },
    verifyAuthorizationRequest: async request => {
      const p = gate(EVIDENCE_AUDIENCES.cardAuthorization)(request?.evidence ?? request);
      if (!p || p.card_token !== request?.cardToken ||
          p.amount_minor !== request?.amountMinor || p.currency !== 'USD' ||
          p.network_authorization_reference !== request?.networkAuthorizationReference ||
          p.merchant_category_code !== request?.merchantCategoryCode) return unverified;
      return Object.freeze({ verified: true, cardToken: p.card_token,
        amountMinor: p.amount_minor, currency: 'USD',
        networkAuthorizationReference: p.network_authorization_reference });
    },
    verifySettlementEvidence: async (evidence, auth) => {
      const p = gate(EVIDENCE_AUDIENCES.cardSettlement)(evidence);
      if (!p || !auth || p.network_authorization_reference !== auth.networkAuthorizationReference ||
          p.amount_minor !== auth.amountMinor || p.currency !== 'USD' ||
          !str(p.evidence_reference) ||
          !['captured', 'reversed'].includes(String(p.outcome ?? '').toLowerCase())) return unverified;
      return Object.freeze({ verified: true, evidenceReference: p.evidence_reference,
        networkAuthorizationReference: p.network_authorization_reference,
        amountMinor: p.amount_minor, currency: 'USD',
        outcome: String(p.outcome).toLowerCase() });
    },
    verifyGooglePayTokenization: async (evidence, expected = {}) => {
      const p = gate(EVIDENCE_AUDIENCES.googlePay)(evidence);
      if (!p || !str(p.evidence_reference) || !str(p.token_reference) ||
          String(p.provisioning_status ?? '').toLowerCase() !== 'provisioned') return unverified;
      if (expected.cardId && p.card_id !== expected.cardId) return unverified;
      if (expected.cardToken && p.card_token !== expected.cardToken) return unverified;
      const tapCertified = p.tap_to_pay_certified === true && str(p.certification_reference);
      return Object.freeze({ verified: true, evidenceReference: p.evidence_reference,
        cardId: p.card_id ?? null, tokenReference: p.token_reference,
        provisioned: true, tapToPayCertified: tapCertified,
        tapToPayEnabled: tapCertified });
    },
    report: () => Object.freeze({
      code_open: true, provisioned: false, tap_to_pay_certified: false,
      tap_to_pay_enabled: false,
      authentication: 'dynamic_workload_identity_no_static_keys',
      static_credentials_required: false,
      missing: Object.freeze([
        ...(trustedFingerprints.length ? [] : ['GMM_EVIDENCE_TRUSTED_FINGERPRINTS']),
        'issuer_issuance_evidence', 'network_tokenization_evidence',
        'tap_to_pay_certification_evidence']),
    }),
  });
}

/**
 * Outside-door adapter registry for venmo, bank, card, western_union,
 * moneygram, cash_app, onepay.
 *
 * A configured adapter is registered and may be dispatched to so bound
 * proof can be obtained. Registration/configuration is not activation:
 * activated requires outside recognition evidence (signed handshake or
 * bound delivered proof). Settlement evidence remains post-dispatch and
 * is never required before dispatch. Delivery is only ever marked
 * delivered on bound outside evidence.
 */
export function createOutsideDoorAdapterRegistry({ trustedFingerprints = [], adapters = {},
  recognitionEvidence = {}, clock, recognitionVerifier = null,
  recognitionFetcher = null } = {}) {
  const verifyRecognition = (kind, evidence, adapterId) => {
    const k = normalizeDestinationKind(kind);
    const p = verifyBoundEvidence(evidence, {
      audience: EVIDENCE_AUDIENCES.doorRecognition, trustedFingerprints,
      destinationKind: k, clock });
    if (!p || !EXTERNAL_DESTINATION_KINDS.includes(k) ||
        normalizeDestinationKind(p.destination_kind) !== k ||
        p.recognized !== true || !str(p.recognition_reference) ||
        !str(p.adapter_id) || (adapterId && p.adapter_id !== adapterId) ||
        !Array.isArray(p.capabilities) || !p.capabilities.includes('deliver')) return null;
    return Object.freeze({ destinationKind: k, adapterId: p.adapter_id,
      recognitionReference: p.recognition_reference,
      signerFingerprint: p.signer_fingerprint });
  };

  const registered = {};
  const recognition = {};
  const register = (kind, rec) => {
    const adapter = adapters[kind];
    const validRec = rec &&
      (!rec.adapterId || !adapter?.adapterId || rec.adapterId === adapter.adapterId) &&
      str(rec.recognitionReference) ? rec : null;
    recognition[kind] = validRec;
    if (adapter && typeof adapter.submit === 'function' &&
        adapter.configured !== false) {
      registered[kind] = Object.freeze({ ...adapter,
        activated: Boolean(validRec),
        dispatchConfigured: true,
        recognitionVerified: Boolean(validRec),
        recognitionStatus: validRec ? 'verified' : 'pending_recognition_evidence',
        recognitionReference: validRec?.recognitionReference ?? null });
      return true;
    }
    delete registered[kind];
    return false;
  };
  for (const kind of EXTERNAL_DESTINATION_KINDS) {
    const adapter = adapters[kind];
    const rec = recognitionVerifier
      ? recognitionVerifier(kind, recognitionEvidence[kind], adapter)
      : verifyRecognition(kind, recognitionEvidence[kind], adapter?.adapterId);
    register(kind, rec);
  }
  const registeredKinds = () => Object.freeze(Object.keys(registered));
  return Object.freeze({
    get adapters() { return Object.freeze({ ...registered }); },
    get registeredKinds() { return registeredKinds(); },
    verifyRecognition,
    recordRecognition(kind, rec) {
      const k = normalizeDestinationKind(kind);
      if (!EXTERNAL_DESTINATION_KINDS.includes(k) || !rec) return false;
      return register(k, rec);
    },
    async refreshRecognition(kind) {
      const k = normalizeDestinationKind(kind);
      if (!EXTERNAL_DESTINATION_KINDS.includes(k)) return false;
      if (recognition[k]) return Boolean(registered[k]);
      if (typeof recognitionFetcher !== 'function') {
        return Boolean(registered[k]);
      }
      let rec = null;
      try { rec = await recognitionFetcher(k); } catch { rec = null; }
      if (rec) register(k, rec);
      return Boolean(registered[k]);
    },
    doorReport() {
      const out = {};
      for (const kind of EXTERNAL_DESTINATION_KINDS) {
        const hasAdapter = typeof adapters[kind]?.submit === 'function';
        const rec = recognition[kind];
        const registeredAdapter = registeredKinds().includes(kind);
        const activated = registeredAdapter && !!rec;
        out[kind] = Object.freeze({
          destination_kind: kind, code_open: true,
          adapter_registered: registeredAdapter,
          dispatch_configured: registeredAdapter,
          adapter_code_present: hasAdapter,
          recognition_verified: !!rec,
          recognition_status: rec ? 'verified'
            : (registeredAdapter ? 'pending_recognition_evidence' : 'not_registered'),
          recognition_reference: rec?.recognitionReference ?? null,
          activated,
          direct_ready: activated,
          authentication: 'dynamic_workload_identity_no_static_keys',
          static_credentials_required: false,
          missing: activated ? [] : [
            ...(!hasAdapter ? [`${kind}_adapter_code_missing`] : []),
            ...(hasAdapter && adapters[kind].configured === false
              ? [`${kind}_destination_endpoint_not_configured`] : []),
            ...(registeredAdapter && !rec
              ? [`${kind}_outside_recognition_evidence_missing`] : []),
          ],
        });
      }
      return Object.freeze(out);
    },
  });
}

/** Parse an optional signed-evidence JSON env value; invalid => null. */
export function parseEvidenceEnv(env = {}, name) {
  const raw = typeof env[name] === 'string' ? env[name].trim() : '';
  if (!raw) return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; }
  catch { return null; }
}
