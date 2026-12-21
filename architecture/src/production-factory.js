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
  paypalPayoutAdapter = null, paypalRecipientVerifier = null, paypalSettlementAccountId = null, verifyPayPalStatusEvidence = null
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
  const paypalTransfers = paypalPayoutAdapter ? new TransferService({
    ledger, store, payoutAdapter:paypalPayoutAdapter,
    recipientVerifier:paypalRecipientVerifier, authorizationPolicy,
    settlementAccountId:paypalSettlementAccountId,
    verifyStatusEvidence:verifyPayPalStatusEvidence,
    requireInstitutionSourceAccountId:false
  }) : null;
  if (paypalPayoutAdapter && (typeof paypalRecipientVerifier !== 'function' || !paypalSettlementAccountId || typeof verifyPayPalStatusEvidence !== 'function')) {
    throw new Error('PAYPAL_PAYOUT_RUNTIME_CONFIGURATION_INCOMPLETE');
  }
  const gmm = Object.freeze({
    getBalance: accountId => ledger.balance(accountId),
    createTransfer: request => transfers.create(request),
    executeTransfer: transferId => transfers.move(transferId),
    reconcileTransfer: transferId => transfers.reconcileFromProvider(transferId),
    findTransferByProviderReference: providerReference => store.findTransferByProviderReference(providerReference),
    getTransfer: transferId => transfers.get(transferId),
    markExternalSubmitted: (transferId, proof) => transfers.markExternalSubmitted(transferId, proof),
    confirmExternal: (transferId, proof) => transfers.confirmExternal(transferId, proof),
    failExternal: (transferId, proof) => transfers.failExternal(transferId, proof),
    cancelPreparedTransfer: transferId => transfers.cancelPrepared(transferId),
    applyVerifiedTransferEvidence: (transferId, evidence) => transfers.applyAuthoritativeStatus(transferId, evidence),
    createPayPalPayout: async request => {
      if (!paypalTransfers) throw new Error('PAYPAL_PAYOUTS_NOT_CONFIGURED');
      if (!request?.sourceAccountId || request.sourceAccountId === paypalSettlementAccountId) throw new Error('PAYPAL_SOURCE_ACCOUNT_INVALID');
      const clearing = await pool.query('SELECT account_id,owner_id,account_kind,status,currency FROM gmm_accounts WHERE account_id=$1', [paypalSettlementAccountId]);
      if (!clearing.rows?.[0] || clearing.rows[0].owner_id !== 'system' || clearing.rows[0].account_kind !== 'paypal_payout_clearing' || clearing.rows[0].status !== 'active' || clearing.rows[0].currency !== 'USD') throw new Error('PAYPAL_SETTLEMENT_ACCOUNT_INVALID');
      return paypalTransfers.create(request);
    },
    executePayPalPayout: transferId => { if (!paypalTransfers) throw new Error('PAYPAL_PAYOUTS_NOT_CONFIGURED'); return paypalTransfers.move(transferId); },
    reconcilePayPalPayout: transferId => { if (!paypalTransfers) throw new Error('PAYPAL_PAYOUTS_NOT_CONFIGURED'); return paypalTransfers.reconcileFromProvider(transferId); },
    getPayPalPayout: transferId => { if (!paypalTransfers) throw new Error('PAYPAL_PAYOUTS_NOT_CONFIGURED'); return paypalTransfers.get(transferId); }
  });

  const webhookInbox = new VerifiedWebhookInbox({ repository:controlPlane, secretProvider:webhookSecretProvider });
  const reconciliation = new ReconciliationService({
    providerStatement,
    ledgerJournal:{ list:({from,to,accountId}) => store.listJournalEntries({from,to,accountId}) },
    exceptionStore:controlPlane,
    verifyStatement
  });

  const recoveryWorker = new GmmRecoveryWorker({ webhookInbox, gmm, logger });

  const paypalWebhookHandler = paypalPayoutAdapter ? async ({ headers, event, rawBody } = {}) => {
    await paypalPayoutAdapter.verifyWebhook({ headers, event, rawBody });
    if (!/^PAYMENT\.PAYOUTS(?:BATCH|-ITEM)\./.test(event.event_type)) throw new Error('PAYPAL_WEBHOOK_EVENT_TYPE_UNSUPPORTED');
    const resource = event.resource ?? {};
    const batchId = resource.payout_batch_id ?? resource.batch_header?.payout_batch_id ?? resource.batch_id ?? resource.payout_batch?.id ?? null;
    if (!batchId) throw new Error('PAYPAL_WEBHOOK_BATCH_REFERENCE_MISSING');
    const inserted = await pool.query(
      `INSERT INTO gmm_webhook_inbox (provider,event_id,event_type,provider_object_id,raw_payload,signature_verified_at) VALUES ('paypal',$1,$2,$3,$4::jsonb,now()) ON CONFLICT (provider,event_id) DO NOTHING RETURNING event_id`,
      [event.id,event.event_type,batchId,JSON.stringify(event)]
    );
    const existing = await pool.query('SELECT processed_at FROM gmm_webhook_inbox WHERE provider=$1 AND event_id=$2', ['paypal',event.id]);
    if (existing.rows?.[0]?.processed_at) return { accepted:true, duplicate:true };
    const transfer = await store.findTransferByProviderReference(batchId);
    if (!transfer) throw new Error('PAYPAL_TRANSFER_NOT_FOUND');
    if (['settled','failed'].includes(transfer.state)) {
      const eventSuccess=/SUCCESS|SUCCEEDED/.test(event.event_type);
      const eventFailure=/DENIED|FAILED|BLOCKED|CANCELED|RETURNED|REFUNDED|REVERSED/.test(event.event_type);
      const conflict=(transfer.state==='settled' && eventFailure) || (transfer.state==='failed' && eventSuccess);
      // PayPal can later return/refund an already completed payout. Do not
      // rewrite a settled ledger entry as a failure; persist an operator-review
      // exception so a separate, verified reversal can be booked.
      const errorCode=conflict ? 'PAYPAL_TERMINAL_STATUS_CONFLICT_REQUIRES_MANUAL_REVIEW' : null;
      await pool.query('UPDATE gmm_webhook_inbox SET processed_at=now(),processing_error=$3 WHERE provider=$1 AND event_id=$2', ['paypal',event.id,errorCode]);
      return { accepted:true, duplicate:inserted.rowCount === 0 };
    }
    await paypalTransfers.reconcileFromProvider(transfer.id);
    await pool.query('UPDATE gmm_webhook_inbox SET processed_at=now(),processing_error=NULL WHERE provider=$1 AND event_id=$2', ['paypal',event.id]);
    return { accepted:true, duplicate:inserted.rowCount === 0 };
  } : null;

  const readiness = async () => {
    const db = await pool.query('SELECT 1 AS ok');
    const checks = await getReadiness?.();
    return {
      // Manual external submit readiness: DB + sponsorship + settlement
      // account + webhook secret. No banking rail / settlement feed is
      // claimed; Lilith submits outside GMM and records outside proof.
      ready: db.rows?.[0]?.ok === 1 && checks?.manualExternalSubmitReady === true && checks?.sponsorApprovalActive === true && checks?.settlementAccountConfigured === true && checks?.webhookSecretConfigured === true,
      outgoingMode: 'manual_external_submit',
      externalProviderInCode: false,
      architecturesTotal: 31,
      manualExternalSubmitReady: checks?.manualExternalSubmitReady === true,
      bankingRailAuthorized: false,
      settlementFeedAvailable: false,
      settlementAccountConfigured: checks?.settlementAccountConfigured === true,
      webhookSecretConfigured: checks?.webhookSecretConfigured === true,
      inboundReady: Boolean(inboundClearingAccountId && verifyInboundEvidence),
      inboundMissing: [
        ...(verifyInboundEvidence ? [] : ['bound_inbound_evidence_verifier']),
        ...(inboundClearingAccountId ? [] : ['funded_inbound_clearing_account'])
      ],
      accountCapabilities: gmmAccountCapabilities(),
      detail: checks?.detail ?? 'Production authorization, sponsor approval, settlement and identity checks must all pass.'
    };
  };

  const verifiedSourceResolver = async ({ownerId, sourceAccountId, provider = 'institution'}) => {
    const binding = await resolveSourceAccount({ownerId, sourceAccountId, provider, accountDirectory, controlPlane});
    const institutionBindingRequired = provider !== 'paypal';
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
  const server = createSuperwomanHttpServer({ gmm:masterControl, authenticateOwner, getReadiness:readiness, resolveSourceAccount:verifiedSourceResolver, webhookInbox, paypalWebhookHandler, logger });
  return Object.freeze({
    server, gmm, masterControl, unifiedArchitecture:masterControl, ledger, transfers, store, controlPlane, ownership, sponsorship,
    accountDirectory, accountInfrastructure, increaseCapabilities, capabilityRecords, inboundPayments, internalTransfers, authorizationPolicy, webhookInbox, reconciliation, recoveryWorker, paypalTransfers, paypalWebhookHandler,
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
