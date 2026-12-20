/** Generic GMM institution gateway. It refuses to run until approved endpoints,
 * workload identity and mTLS are provisioned. No static API keys are accepted.
 */
const FORBIDDEN_STATIC_CREDENTIALS = ['RAIL_API_KEY','GMM_API_KEY','PAYMENT_PROCESSOR_API_KEY','INCREASE_API_KEY'];
const REQUIRED = ['GMM_STATION_API_BASE_URL','GMM_STATION_VERIFY_PATH','GMM_STATION_TRANSFER_PATH','GMM_STATION_STATUS_PATH','RAIL_WORKLOAD_IDENTITY','SETTLEMENT_RAIL_BASE_URL','RAIL_GATEWAY_URL'];
export function validateRailProvisioning(env = process.env) {
  const staticCredential = FORBIDDEN_STATIC_CREDENTIALS.find(k => env[k] && String(env[k]).trim());
  if (staticCredential) return { ready: false, missing: [], invalid: `STATIC_CREDENTIAL_FORBIDDEN:${staticCredential}` };
  const missing = REQUIRED.filter(k => !env[k] || !String(env[k]).trim());
  if (missing.length) return { ready: false, missing };
  for (const k of ['GMM_STATION_API_BASE_URL','SETTLEMENT_RAIL_BASE_URL','RAIL_GATEWAY_URL']) {
    try { const u = new URL(env[k]); if (u.protocol !== 'https:') return { ready: false, missing: [], invalid: `${k}_MUST_USE_HTTPS` }; }
    catch { return { ready: false, missing: [], invalid: `${k}_INVALID_URL` }; }
  }
  return { ready: true, missing: [] };
}
export class InstitutionRailAdapter {
  constructor({ env = process.env, workloadIdentityProvider, mtlsTransport, approvedContractFingerprint }) {
    const readiness = validateRailProvisioning(env);
    if (!readiness.ready) { const e = new Error('EXTERNAL_RAIL_NOT_PROVISIONED'); e.details = readiness; throw e; }
    if (!workloadIdentityProvider || !mtlsTransport || !approvedContractFingerprint) throw new Error('INSTITUTION_TRUST_CHAIN_REQUIRED');
    this.railType = 'institution';
    this.providerId = 'sponsor-institution-gateway';
    this.env = env; this.identity = workloadIdentityProvider; this.transport = mtlsTransport; this.fingerprint = approvedContractFingerprint;
  }
  async submit(transfer) {
    const token = await this.identity.getShortLivedToken({ identity: this.env.RAIL_WORKLOAD_IDENTITY, audience: 'rail-transfer' });
    if (!token?.value || !token.expiresAt || Date.parse(token.expiresAt) <= Date.now()) throw new Error('WORKLOAD_IDENTITY_INVALID');
    // The transport must enforce mTLS, certificate/trust validation and contract pinning.
    return this.transport.post(new URL(this.env.GMM_STATION_TRANSFER_PATH, this.env.GMM_STATION_API_BASE_URL).toString(), {
      body: transfer, bearerToken: token.value, mtls: true, contractFingerprint: this.fingerprint
    });
  }
  async status(providerReference, expectedBinding) {
    if (!providerReference || !expectedBinding?.transferId || !expectedBinding?.sourceAccountId ||
        !expectedBinding?.recipientReference || !Number.isSafeInteger(expectedBinding?.amountMinor) ||
        expectedBinding?.currency !== 'USD') throw new Error('STATUS_QUERY_BINDING_REQUIRED');
    const token = await this.identity.getShortLivedToken({ identity: this.env.RAIL_WORKLOAD_IDENTITY, audience: 'rail-status' });
    if (!token?.value || !token.expiresAt || Date.parse(token.expiresAt) <= Date.now()) throw new Error('WORKLOAD_IDENTITY_INVALID');
    return this.transport.get(new URL(`${this.env.GMM_STATION_STATUS_PATH}/${encodeURIComponent(providerReference)}`, this.env.GMM_STATION_API_BASE_URL).toString(), { bearerToken: token.value, mtls: true, contractFingerprint: this.fingerprint, expectedBinding });
  }
}
