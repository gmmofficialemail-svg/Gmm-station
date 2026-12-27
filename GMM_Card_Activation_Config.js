// Card activation remains blocked until a real sponsor/issuer program,
// BIN assignment, production credentials, and network confirmation are
// independently verified by a connected issuer adapter.
const GMM_CARD_ACTIVATION = Object.freeze({
  environment: 'PENDING_EXTERNAL_ISSUER_AUTHORIZATION',
  simulator: false,
  issuerAuthority: 'PENDING_VERIFIED_ISSUER',
  activateDebit: false,
  activateCredit: false,
  verifyWithIssuer: false,
  issuerAdapterConnected: false,
  enableAuthorizedPurchases: false,
  recordConfirmedActivation: false,
  allowSimulatedApproval: false,
  allowFakeActiveStatus: false
});
module.exports = GMM_CARD_ACTIVATION;
