export { MemoryLedgerStore, Ledger } from './ledger.js';
export { ClosedLoopLedger, OMNIBUS_CASH_ACCOUNT_ID, ACCOUNT_PURPOSES } from './closed-loop-ledger.js';
export { OmnibusOutsideDoor, SUSPENSE_ACCOUNT_ID } from './omnibus-outside-door.js';
export { validateRailProvisioning, InstitutionRailAdapter } from './rail-adapter.js';
export { TransferService } from './transfers.js';
export { OUTGOING_MODE, DESTINATION_KINDS, normalizeDestinationKind, displayStatus, endpointStatus, missingCapability, directDestinations, directStraightShotReadiness } from './direct-straight-shot.js';
export { buildVenmoDeliveryDoor, venmoDoorConfig } from './venmo-delivery-door.js';
export { buildDeliveryDoors, deliveryDoorConfig, EXTERNAL_DESTINATION_KINDS } from './delivery-doors.js';
export { createGmmGateway, verifyGatewayAssertion } from './gmm-gateway.js';
export { buildDestinationAdapters, destinationAdapterConfig } from './destination-adapters.js';
export { endpointRecognitionConfig, verifyEndpointRecognition, fetchEndpointRecognition } from './endpoint-recognition.js';
export { architectureCapabilities, architectureCapabilityReport, GMM_SUPERWOMAN_MODEL } from './architecture-capabilities.js';
export { GMM_BANK_CAPABILITIES, assertBankCapabilityCoverage, bankCapabilityReport } from './bank-capabilities.js';
export { createDynamicWorkloadIdentity, verifyDynamicAssertion, NO_STATIC_KEYS_ARCHITECTURE,
  STATIC_CREDENTIAL_ENV_NAMES, SECRET_RETRIEVAL_ENV_REQUIREMENTS,
  staticCredentialEnvNamesPresent, validateNoStaticKeysConfig,
  WorkloadSecretSession, noStaticKeysReport, MAX_CREDENTIAL_TTL_SECONDS,
  INTERNAL_SECRET_RETRIEVAL_PATH, ARCHITECTURE_03_DEFAULTS,
  PAYPAL_CREDENTIAL_VAULT_ENV_NAMES, CREDENTIAL_REFERENCE_MAP,
  INTERNAL_CREDENTIAL_TTL_SECONDS, resolveArchitecture03Env,
  isInternalSecretRetrievalEndpoint, registerGmmWorkloadFingerprint,
  trustedGmmWorkloadFingerprints, InternalSecretRetrievalService,
  createInternalSecretRetrievalService } from './no-static-keys.js';
export { GmmPaymentEngine, validateInstitutionRailAdapter } from './payment-engine.js';

/** Superwoman remains the facade/orchestrator; architecture modules are dependencies it calls. */
export function createSuperwomanGMM({ ledger, transfers }) {
  if (!ledger || !transfers) throw new Error('GMM_ARCHITECTURE_DEPENDENCIES_REQUIRED');
  return Object.freeze({
    getBalance: accountId => ledger.balance(accountId),
    createTransfer: request => transfers.create(request),
    executeTransfer: (transferId, opts) => transfers.move(transferId, opts),
    reconcileTransfer: transferId => transfers.reconcileFromProvider(transferId),
    getTransfer: transferId => transfers.get(transferId),
    applyVerifiedTransferEvidence: (transferId, authoritativeStatus) => transfers.applyAuthoritativeStatus(transferId, authoritativeStatus)
  });
}

export { StationImportRegister, GMM_STATION_CATALOG, listGmmStations } from './station-imports.js';
export { KNOWN_LEGACY_TRANSFER_CASES, LegacyTransferCaseRegister } from './legacy-transfer-cases.js';
export { verifyGmmWebhook, VerifiedWebhookInbox } from './webhooks.js';

export { SUPERWOMAN_ROUTE_PATHS, createSuperwomanRouteHandler } from './superwoman-routes.js';
export { EntityOwnershipRegistry } from './ownership.js';
export { SponsorshipRegistry } from './sponsorship.js';
export { AccountDirectory } from './accounts.js';
export { TransferAuthorizationPolicy } from './authorization.js';
export { ReconciliationService } from './reconciliation.js';
export { GMM_ARCHITECTURES, assertArchitectureCoverage, VIDEO_ARCHITECTURES, assertVideoArchitectureCoverage, GMM_SUPPLEMENTAL_ARCHITECTURES, assertSupplementalArchitectureCoverage, STEEL_ARCHITECTURES, assertSteelArchitectureCoverage, GMM_IMPLEMENTATION_ARCHITECTURE, ALL_GMM_ARCHITECTURES, assertAllArchitectureCoverage, architecturePlacement } from './architecture-manifest.js';
export { GMM_ACCOUNT_CAPABILITY_SOURCE, GMM_ACCOUNT_CAPABILITY_TAXONOMY, GMM_ACCOUNT_CAPABILITIES, assertGmmAccountCapabilityCoverage, gmmAccountCapabilities } from './gmm-account-capabilities.js';
export { createSuperwomanHttpServer } from './node-http-adapter.js';
export { createDestinationEndpoints, destinationEndpointPaths, DESTINATION_ENDPOINT_BASE } from './destination-endpoints.js';
export { createSuperwomanExecutor, SUPERWOMAN_EXECUTOR } from './superwoman-executor.js';
export { PostgresControlPlaneRepository } from './postgres-control-plane-repository.js';
export { PostgresLedgerStore } from './postgres-ledger-store.js';
export { createPostgresSuperwomanRuntime } from './production-factory.js';

export { GmmRecoveryWorker } from './recovery-worker.js';

export { SuperwomanMasterControl } from './superwoman-master-control.js';

export { createSuperwomanOwnerAuthenticator, createScryptPasswordHash } from './superwoman-auth.js';

export { GmmAccountInfrastructure } from './gmm-account-infrastructure.js';
export { IncreaseCapabilityArchitecture } from './increase-capabilities.js';

export { GmmInboundPaymentService } from './inbound-payments.js';
export { EVIDENCE_OBJECT_TYPE, EVIDENCE_OBJECT_VERSION,
  EVIDENCE_OBJECT_AUDIENCE, EVIDENCE_OBJECT_MAX_TTL_MS,
  welcomeEvidenceApproverUrl, evidenceObjectCanonical,
  evidenceObjectFingerprint, signEvidenceObject, verifyEvidenceObject,
  evidenceObjectGateReport } from './evidence-object.js';
export { EVIDENCE_AUDIENCES, parseTrustedFingerprints, verifyBoundEvidence,
  createInboundEvidenceVerifier, createSettlementFeed, createBankingRailGate,
  createCardEvidenceVerifiers, createOutsideDoorAdapterRegistry,
  parseEvidenceEnv } from './evidence-gates.js';

export { GmmInternalTransferService } from './internal-transfers.js';
export { MemoryCapabilityRecordStore } from './capability-records.js';
export { GmmOutboundInstructionEngine } from './outbound-instructions.js';
export { GmmEvidenceCreditEngine } from './evidence-credits.js';
export { GmmRailTransferService, RAIL_TYPES, validateRailDetails } from './rail-transfers.js';
export { GmmCheckDepositService, GmmCheckMailingService } from './checks.js';
export { GmmCardService } from './cards.js';
export { GmmLockboxService } from './lockboxes.js';
export { GmmEntityOnboardingService } from './entities.js';
export { PostgresCapabilityRecordStore, CAPABILITY_TABLES, isDurableCapabilityStore } from './postgres-capability-record-store.js';
export { buildIncreaseCapabilityModules } from './production-factory.js';
export { BUILDER_TRANSPARENCY_LAYER, ARCHITECTURE_SLOT_MAP,
  assertAllArchitecturesPlaced, isBoundVerifiedEvidence,
  evaluateFundingSource, separateBalances, evaluateSponsorAuthorization,
  RecipientEnrollment, DestinationAdapterRegistry, dispatchThroughHostAdapter,
  ingestSettlementEvidence, evaluateCardIssuerSlot,
  fifteenStationConnectionState, RENDER_ENV_NAMES, renderEnvPresence,
  architectureSlotReport } from './architecture-slots.js';
export { SENDING_ARCHITECTURES, SENDING_ENV_REQUIREMENTS, SENDING_ACTIVATION_CHECKLIST,
  validateSendingConfig, HttpSendingProviderAdapter, SendingCapability } from './sending-readiness.js';
export { CARD_ARCHITECTURES, CARD_ENV_REQUIREMENTS, CARD_ACTIVATION_CHECKLIST,
  validateCardConfig, HttpCardIssuerAdapter, CardCapability } from './card-readiness.js';
export { GmmCapabilityEngine, CAPABILITY_MAP, capabilityMapReport } from './capability-engine.js';
export { NO_PAYMENT_PROCESSOR, assertGmmDecision,
  PAYPAL_ARCHITECTURES, PAYPAL_ENV_REQUIREMENTS, PAYPAL_PURPOSES,
  validatePayPalConfig, validatePayPalRecipient, PayPalPayoutsAdapter,
  PayPalCapability, bindPayPalSettlementEvidence,
  INCREASE_ARCHITECTURES, INCREASE_CARD_ARCHITECTURES, INCREASE_ENV_REQUIREMENTS,
  validateIncreaseConfig, IncreaseCapabilityAdapter, IncreaseCapability,
  bindIncreaseSettlementEvidence, capabilitySourcesReport,
  reconcileAndStampReceipt } from './capability-sources.js';
export { CAPABILITY_120_MAP, assertCapability120Coverage,
  capability120Report } from './capability-map-120.js';
export { PASSIVE_INCOME_CYCLE, EMPTY_SLOT_ARCHITECTURES, stationCycleState,
  allStationCycles, configureUsedOnly, simpleModelReport } from './simple-model.js';
