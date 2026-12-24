import { Ledger } from './ledger.js';
import { gmmAccountCapabilities } from './gmm-account-capabilities.js';
import { TransferService } from './transfers.js';
import { PostgresLedgerStore } from './postgres-ledger-store.js';
import { PostgresControlPlaneRepository } from './postgres-control-plane-repository.js';
import { EntityOwnershipRegistry } from './ownership.js';
import { SponsorshipRegistry } from './sponsorship.js';
import { AccountDirectory } from './accounts.js';
import { TransferAuthorizationPolicy } from './authorization.js';
import { VerifiedWebhookInbox } from './webhooks.js';
import { ReconciliationService } from './reconciliation.js';
import { createSuperwomanHttpServer } from './node-http-adapter.js';
import { GmmRecoveryWorker } from './recovery-worker.js';
import { SuperwomanMasterControl } from './superwoman-master-control.js';
import { createSuperwomanOwnerAuthenticator } from './superwoman-auth.js';
import { GmmAccountInfrastructure } from './gmm-account-infrastructure.js';
import { IncreaseCapabilityArchitecture } from './increase-capabilities.js';
import { GmmInboundPaymentService } from './inbound-payments.js';
import { GmmInternalTransferService } from './internal-transfers.js';
import { PostgresCapabilityRecordStore } from './postgres-capability-record-store.js';
import { GmmRailTransferService } from './rail-transfers.js';
import { GmmCheckDepositService, GmmCheckMailingService } from './checks.js';
import { GmmCardService } from './cards.js';
import { GmmLockboxService } from './lockboxes.js';
import { GmmEntityOnboardingService } from './entities.js';
import { UnitBankingService, UnitWebhookInbox } from './unit-banking.js';

/**
 * Production composition root. All trust decisions are backed by injected,
 * operator-owned verifiers/providers. No module silently falls back to memory,
 * caller-supplied identity, or an unverified bank-account binding.
 */
export function createPostgresSuperwomanRuntime({
  pool, railAdapter, recipientVerifier, settlementAccountId, verifyStatusEvidence,
  ownerId, ownerPasswordHash, resolveSourceAccount, getReadiness, logger,
  verifyMandate, verifySponsorApproval, verifyInstitutionLink, limits, consent,
  webhookSecretProvider, providerStatement, verifyStatement, inboundClearingAccountId, verifyInboundEvidence,
  increaseCapabilityConfig = {}, increaseCapabilityExtensions,
  unitApiClient = null, unitWebhookSecretProvider = null, unitSponsorId = null,
  unitProgramId = null, unitApprovalReference = null, unitOwnerId = null,
  gmmGateway = null, destinationEndpoints = null, superwomanExecutor = null
}) {
  if (!pool || typeof pool.connect !== 'function' || typeof pool.query !== 'function') throw new Error('POSTGRES_POOL_REQUIRED');
  if (!ownerId || !ownerPasswordHash) throw new Error('GMM_OWNER_CREDENTIALS_REQUIRED');
  if (typeof recipientVerifier !== 'function') throw new Error('RECIPIENT_VERIFIER_REQUIRED');
  if (!railAdapter) throw new Error('EXTERNAL_RAIL_NOT_PROVISIONED');
  // settlementAccountId may be null until provisioned; TransferService
  // fail-closes with SETTLEMENT_ACCOUNT_NOT_CONFIGURED at settlement time.
  if (typeof verifyStatusEvidence !== 'function') throw new Error('SETTLEMENT_EVIDENCE_VERIFIER_REQUIRED');
  if (typeof resolveSourceAccount !== 'function') throw new Error('INSTITUTION_SOURCE_ACCOUNT_RESOLVER_REQUIRED');
  if (typeof verifyMandate !== 'function') throw new Error('MANDATE_VERIFIER_REQUIRED');
  if (typeof verifySponsorApproval !== 'function') throw new Error('SPONSOR_APPROVAL_VERIFIER_REQUIRED');
  if (typeof verifyInstitutionLink !== 'function') throw new Error('INSTITUTION_LINK_VERIFIER_REQUIRED');
  if (!limits || typeof limits.check !== 'function') throw new Error('TRANSFER_LIMITS_PROVIDER_REQUIRED');
  if (!consent || typeof consent.verify !== 'function') throw new Error('TRANSFER_CONSENT_PROVIDER_REQUIRED');
  if (typeof webhookSecretProvider !== 'function') throw new Error('WEBHOOK_SECRET_PROVIDER_REQUIRED');
  if (!providerStatement || typeof providerStatement.fetch !== 'function' || typeof verifyStatement !== 'function') throw new Error('RECONCILIATION_STATEMENT_PROVIDER_REQUIRED');

  const controlPlane = new PostgresControlPlaneRepository({ pool });
  const authenticateOwner = createSuperwomanOwnerAuthenticator({ repository:controlPlane, ownerId, passwordHash:ownerPasswordHash });
  const ownership = new EntityOwnershipRegistry({ repository:controlPlane, verifyMandate });
  const sponsorship = new SponsorshipRegistry({ repository:controlPlane, verifyApproval:verifySponsorApproval });
  const accountDirectory = new AccountDirectory({ repository:controlPlane, verifyInstitutionLink });
  const authorizationPolicy = new TransferAuthorizationPolicy({ ownership, sponsorship, limits, consent });

  const store = new PostgresLedgerStore({ pool });
  const ledger = new Ledger(store);
  const accountInfrastructure = new GmmAccountInfrastructure({ store });
  const transfers = new TransferService({
    ledger, store, railAdapter, recipientVerifier, authorizationPolicy,
    settlementAccountId, verifyStatusEvidence, requireInstitutionSourceAccountId:true
  });
  const gmm = Object.freeze({
    getBalance: accountId => ledger.balance(accountId),
    createTransfer: request => transfers.create(request),
    executeTransfer: transferId => transfers.move(transferId),
    reconcileTransfer: transferId => transfers.reconcileFromProvider(transferId),
    findTransferByProviderReference: providerReference => store.findTransferByProviderReference(providerReference),
    getTransfer: transferId => transfers.get(transferId),
    cancelPreparedTransfer: transferId => transfers.cancelPrepared(transferId),
    applyVerifiedTransferEvidence: (transferId, evidence) => transfers.applyAuthoritativeStatus(transferId, evidence),
  });

  const webhookInbox = new VerifiedWebhookInbox({ repository:controlPlane, secretProvider:webhookSecretProvider });
  const unitSecretProvider = typeof unitWebhookSecretProvider === 'function'
    ? unitWebhookSecretProvider : async () => null;
  const unitBanking = unitApiClient && unitSponsorId && unitProgramId && unitApprovalReference && unitOwnerId
    ? new UnitBankingService({
        api:unitApiClient, repository:controlPlane, sponsorship,
        sponsorId:unitSponsorId, programId:unitProgramId,
        approvalReference:unitApprovalReference, ownerId:unitOwnerId
      })
    : null;
  const unitWebhookInbox = unitBanking
    ? new UnitWebhookInbox({ repository:controlPlane, secretProvider:unitSecretProvider })
    : null;
  const reconciliation = new ReconciliationService({
    providerStatement,
    ledgerJournal:{ list:({from,to,accountId}) => store.listJournalEntries({from,to,accountId}) },
    exceptionStore:controlPlane,
    verifyStatement
  });

  const recoveryWorker = new GmmRecoveryWorker({ webhookInbox, gmm, unitBanking, logger });

  const readiness = async () => {
    const db = await pool.query('SELECT 1 AS ok');
    const checks = await getReadiness?.();
    const unitBankingReadiness = unitBanking ? await unitBanking.readiness() : { configured:false, apiConfigured:false, sponsorApprovalActive:false, issuanceAuthorizationGateOpen:false, reason:'UNIT_BANKING_CONFIGURATION_INCOMPLETE' };
    const unitWebhookSecretConfigured = Boolean(await unitSecretProvider());
    return {
      // Database reachability plus host-reported outgoing door readiness.
      // Settlement feed/account and webhook setup are reported separately;
      // they are not prerequisites for the first outbound submission.
      ready: checks?.ready === true,
      outgoingMode: 'direct_gmm_straight_shot',
      endpointStatus: checks?.endpointStatus ?? 'direct_gmm_straight_shot',
      directReady: checks?.directReady === true,
      venmoDirectReady: checks?.venmoDirectReady === true,
      destinations: checks?.destinations ?? null,
      directMissing: checks?.directMissing ?? [],
      // Host-computed door/capability reports must reach the readiness
      // route; dropping them here made live readiness report
      // delivery_doors/bank_capabilities as null even when the host
      // had computed all seven doors and the 120 capabilities.
      deliveryDoors: checks?.deliveryDoors ?? null,
      gatewayWired: checks?.gatewayWired === true,
      registeredAdapterKinds: checks?.registeredAdapterKinds ?? [],
      destinationAdapters: checks?.destinationAdapters ?? null,
      destinationEndpoints: checks?.destinationEndpoints ?? destinationEndpoints?.report?.() ?? null,
      superwomanExecutor: checks?.superwomanExecutor ?? superwomanExecutor?.report?.() ?? null,
      endpointRecognition: checks?.endpointRecognition ?? null,
      architectureCapabilities: checks?.architectureCapabilities ?? null,
      bankCapabilities: checks?.bankCapabilities ?? null,
      model: checks?.model ?? null,
      bankLevel: checks?.bankLevel ?? null,
      insideBankLevel: checks?.insideBankLevel ?? null,
      sponsorApprovalActive: checks?.sponsorApprovalActive === true,
      venmoDoorMissingEnv: checks?.venmoDoorMissingEnv ?? [],
      deliveryDoorMissingEnv: checks?.deliveryDoorMissingEnv ?? [],
      externalProviderInCode: false,
      architecturesTotal: 31,
      bankingRailAuthorized: checks?.bankingRailAuthorized === true,
      bankingRailGate: checks?.bankingRailGate ?? null,
      settlementFeedConfigured: checks?.settlementFeedConfigured === true,
      settlementFeedAvailable: checks?.settlementFeedAvailable === true,
      settlementFeed: checks?.settlementFeed ?? null,
      cardsGooglePayGate: checks?.cardsGooglePayGate ?? null,
      outsideDoorRegistry: checks?.outsideDoorRegistry ?? null,
      settlementAccountConfigured: checks?.settlementAccountConfigured === true,
      webhookSecretConfigured: checks?.webhookSecretConfigured === true,
      inboundReady: Boolean(inboundClearingAccountId && verifyInboundEvidence),
      inboundMissing: [
        ...(verifyInboundEvidence ? [] : ['bound_inbound_evidence_verifier']),
        ...(inboundClearingAccountId ? [] : ['funded_inbound_clearing_account'])
      ],
      unitBanking: unitBankingReadiness,
      unitWebhookSecretConfigured,
      accountCapabilities: gmmAccountCapabilities(),
      detail: checks?.detail ?? 'Outgoing path readiness is reported separately from per-transfer source, funds, authorization, recipient and destination checks.'
    };
  };

  const verifiedSourceResolver = async ({ownerId, sourceAccountId, provider = 'institution'}) => {
    const binding = await resolveSourceAccount({ownerId, sourceAccountId, provider, accountDirectory, controlPlane});
    const institutionBindingRequired = true;
    if (!binding?.verified || (institutionBindingRequired && !binding?.institutionAccountId) ||
        binding.ownerId !== ownerId || binding.gmmAccountId !== sourceAccountId) {
      throw new Error(institutionBindingRequired ? 'VERIFIED_INSTITUTION_SOURCE_ACCOUNT_REQUIRED' : 'VERIFIED_GMM_SOURCE_ACCOUNT_REQUIRED');
    }
    return binding;
  };
  if (Boolean(inboundClearingAccountId) !== Boolean(verifyInboundEvidence)) throw new Error('GMM_INBOUND_ACTIVATION_INPUTS_INCOMPLETE');
  const inboundPayments = inboundClearingAccountId ? new GmmInboundPaymentService({ store, clearingAccountId:inboundClearingAccountId, verifyInboundEvidence }) : null;
  const internalTransfers = new GmmInternalTransferService({store,ledger,authorizationPolicy});
  if (increaseCapabilityExtensions !== undefined) throw new Error('GMM_INCREASE_PREBUILT_EXTENSIONS_FORBIDDEN_USE_increaseCapabilityConfig');
  const capabilityRecords = new PostgresCapabilityRecordStore({ pool });
  const increaseCapabilityModules = buildIncreaseCapabilityModules({ records:capabilityRecords, accountStore:store, ledger, config:increaseCapabilityConfig });
  const increaseCapabilities = new IncreaseCapabilityArchitecture({ accounts:accountInfrastructure, ledger, transfers, authorization:authorizationPolicy, webhooks:webhookInbox, reconciliation, recovery:recoveryWorker, inboundPayments, internalTransfers, ...increaseCapabilityModules });
  const masterControl = new SuperwomanMasterControl({ gmm, ledger, authorizationPolicy, ownership, sponsorship, accountDirectory, accountInfrastructure, capabilityArchitecture:increaseCapabilities, reconciliation, recoveryWorker, readiness });
  const server = createSuperwomanHttpServer({ gmm:masterControl, authenticateOwner, getReadiness:readiness, resolveSourceAccount:verifiedSourceResolver, webhookInbox, unitWebhookInbox, unitBanking, gmmGateway, destinationEndpoints, superwomanExecutor, logger });
  return Object.freeze({
    server, gmm, masterControl, unifiedArchitecture:masterControl, ledger, transfers, store, controlPlane, ownership, sponsorship,
    accountDirectory, accountInfrastructure, increaseCapabilities, capabilityRecords, inboundPayments, internalTransfers, authorizationPolicy, webhookInbox, unitWebhookInbox, unitBanking, reconciliation, recoveryWorker,
    readiness, close:() => pool.end?.()
  });
}

/**
 * GMM Increase capability modules (rail transfers, checks, cards, lockboxes,
 * entity onboarding), always backed by the durable PostgresCapabilityRecordStore.
 * The in-memory record store is test-only and is never used here.
 * Each module is built even with no config: without its institution gateway,
 * policy or verifiers it stays fail-closed and inspect() reports what is missing.
 * Nothing (limits, cutoffs, addresses, verifiers, gateways) is defaulted or invented.
 */
const CONFIG_KEYS = Object.freeze({
  railTransfers: ['gateway','authorizeInstruction','verifySettlementEvidence','settlementAccountId','railPolicy'],
  checkDeposits: ['clearingAccountId','verifyCheckEvidence'],
  checkMailing: ['gateway','authorizeInstruction','verifySettlementEvidence','settlementAccountId'],
  cards: ['verifyCardIssuance','verifyAuthorizationRequest','verifySettlementEvidence','settlementAccountId'],
  lockboxes: ['clearingAccountId','verifyMailedPaymentEvidence'],
  entities: ['verifyIdentityEvidence']
});

function pickConfig(config, name) {
  const section = config?.[name] ?? {};
  if (typeof section !== 'object' || section === null) throw new Error(`GMM_INCREASE_CONFIG_INVALID:${name}`);
  for (const key of Object.keys(section)) if (!CONFIG_KEYS[name].includes(key)) throw new Error(`GMM_INCREASE_CONFIG_KEY_UNKNOWN:${name}.${key}`);
  return section;
}

export function buildIncreaseCapabilityModules({ records, accountStore, ledger, config = {} }) {
  if (!(records instanceof PostgresCapabilityRecordStore)) throw new Error('GMM_INCREASE_DURABLE_RECORD_STORE_REQUIRED');
  for (const key of Object.keys(config ?? {})) if (!CONFIG_KEYS[key]) throw new Error(`GMM_INCREASE_CONFIG_UNKNOWN:${key}`);
  const common = { records, accountStore, ledger };
  return {
    railTransfers: new GmmRailTransferService({ ...common, ...pickConfig(config, 'railTransfers') }),
    checkDeposits: new GmmCheckDepositService({ ...common, ...pickConfig(config, 'checkDeposits') }),
    checkMailing: new GmmCheckMailingService({ ...common, ...pickConfig(config, 'checkMailing') }),
    cards: new GmmCardService({ ...common, ...pickConfig(config, 'cards') }),
    lockboxes: new GmmLockboxService({ ...common, ...pickConfig(config, 'lockboxes') }),
    entities: new GmmEntityOnboardingService({ records, ...pickConfig(config, 'entities') })
  };
}
