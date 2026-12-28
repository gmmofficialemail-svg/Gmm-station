// Welcome/GMM card-slot activation gate — FAIL-CLOSED.
// Four slots draw on shared Welcome/GMM Checking (no per-card
// balance). $150,000 per-card limits and the sponsor credit limit
// are LIMITS, never balances; the sponsor limit is NOT_ACTIVE.
// The Visa application is waiting for Visa's decision: no BIN, no
// network spendability, no Google Pay, no external issuer API, and
// env values are never issuer/BIN evidence.
const GMM_CARD_ACTIVATION = Object.freeze({
  environment: 'VISA_APPLICATION_WAITING_DECISION',
  visaApplicationStatus: 'waiting_decision',
  slotCount: 4,
  fundingAccount: 'Welcome/GMM Checking (shared)',
  perCardBalanceMinor: null,
  perCardPerTransactionLimitMinor: 15000000,
  perCardDailyLimitMinor: 15000000,
  sponsorCreditLimitMinor: 15000000,
  sponsorCreditLimitStatus: 'NOT_ACTIVE',
  limitsAreBalances: false,
  simulator: false,
  issuerAuthority: 'Welcome/GMM (Visa application waiting)',
  externalIssuerApi: false,
  envIsIssuerOrBinEvidence: false,
  binAssigned: false,
  networkSpendable: false,
  googlePayProvisioned: false,
  activateDebit: false,
  activateCredit: false,
  verifyWithIssuer: false,
  issuerAdapterConnected: false,
  enableAuthorizedPurchases: false,
  recordConfirmedActivation: false,
  allowSimulatedApproval: false,
  allowFakeActiveStatus: false,
  allowLocalPanCvv: false,
  allowInternalNetworkAuthorization: false
});
module.exports = GMM_CARD_ACTIVATION;
