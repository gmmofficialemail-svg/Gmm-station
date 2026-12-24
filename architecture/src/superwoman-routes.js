import { GMM_ARCHITECTURES, VIDEO_ARCHITECTURES, GMM_SUPPLEMENTAL_ARCHITECTURES, STEEL_ARCHITECTURES, GMM_IMPLEMENTATION_ARCHITECTURE, ALL_GMM_ARCHITECTURES, architecturePlacement } from './architecture-manifest.js';
import { gmmAccountCapabilities } from './gmm-account-capabilities.js';
import { displayStatus, endpointStatus, directStraightShotReadiness } from './direct-straight-shot.js';
import { verifyGatewayAssertion } from './gmm-gateway.js';
import { createDestinationEndpoints, DESTINATION_ENDPOINT_BASE } from './destination-endpoints.js';

/**
 * Superwoman's existing production route contract, implemented as a
 * framework-neutral controller. Mount this handler behind the application's
 * authenticated HTTP server; it deliberately does not create an HTTP listener.
 * GMM owns the internal Increase capability architecture, payment intents,
 * authorization, ledger reservations, lifecycle and reconciliation.
 */
export const SUPERWOMAN_ROUTE_PATHS = Object.freeze({
  deliveries: '/api/source/v1/superwoman/deliveries',
  payoutDeliver: '/api/source/v1/superwoman/payouts/deliver',
  externalSubmit: '/api/source/v1/superwoman/payouts/external-submit',
  externalConfirm: '/api/source/v1/superwoman/payouts/external-confirm',
  externalFail: '/api/source/v1/superwoman/payouts/external-fail',
  externalCancel: '/api/source/v1/superwoman/payouts/external-cancel',
  settlementTransfers: '/api/source/v1/superwoman/settlement-gateway/transfers',
  readiness: '/v1/superwoman/readiness',
  stations: '/v1/superwoman/stations',
  architectures: '/v1/superwoman/architectures',
  accounts: '/v1/superwoman/accounts',
  balance: '/v1/superwoman/balance',
  ledger: '/v1/superwoman/ledger/entries',
  institutionWebhook: '/v1/superwoman/webhooks/institution',
  unitWebhook: '/v1/superwoman/webhooks/unit',
  unitAccounts: '/v1/superwoman/unit/accounts',
  authLogin: '/v1/superwoman/auth/login',
  authLogout: '/v1/superwoman/auth/logout',
  authSession: '/v1/superwoman/auth/session',
  capabilities: '/v1/superwoman/capabilities',
  inboundPayments: '/v1/superwoman/inbound-payments',
  inboundEvidence: '/v1/superwoman/inbound-payments/evidence',
  resolveInternalRoutingCode: '/v1/superwoman/accounts/resolve-routing-code',
  internalTransfers: '/v1/superwoman/internal-transfers',
  cards: '/v1/superwoman/cards',
  cardAction: '/v1/superwoman/cards/action',
  reconciliationRun: '/v1/superwoman/reconciliation/run',
  recoveryRun: '/v1/superwoman/recovery/run',
  gatewayDeliver: '/v1/gmm/gateway/deliver',
  gatewayStatus: '/v1/gmm/gateway/status',
  destinations: DESTINATION_ENDPOINT_BASE,
  executions: '/v1/superwoman/executions',
  executionConfirm: '/v1/superwoman/executions/confirm',
  executionFail: '/v1/superwoman/executions/fail'
});

export function createSuperwomanRouteHandler({ gmm, authenticateOwner, getReadiness, resolveSourceAccount, webhookInbox, unitWebhookInbox = null, unitBanking = null, gmmGateway = null, destinationEndpoints = null, superwomanExecutor = null }) {
  const destinationEndpointHandler = destinationEndpoints ?? createDestinationEndpoints();
  if (!gmm || typeof gmm.createTransfer !== 'function' || typeof gmm.executeTransfer !== 'function' || typeof gmm.reconcileTransfer !== 'function' || typeof gmm.getTransfer !== 'function') {
    throw new Error('GMM_ROUTE_FACADE_REQUIRED');
  }
  if (typeof authenticateOwner !== 'function') throw new Error('OWNER_AUTHENTICATOR_REQUIRED');

  return async function handleSuperwomanRoute({ method = 'GET', path, headers = {}, body = {}, rawBody = '', query = {}, ip = 'unknown' } = {}) {
    const route = String(path ?? '').split('?')[0];
    const verb = String(method).toUpperCase();
    const gatewayStatusRef = route.startsWith(SUPERWOMAN_ROUTE_PATHS.gatewayStatus + '/')
      ? decodeURIComponent(route.slice(SUPERWOMAN_ROUTE_PATHS.gatewayStatus.length + 1)) : null;
    const isDestinationRoute = route === DESTINATION_ENDPOINT_BASE ||
      route.startsWith(DESTINATION_ENDPOINT_BASE + '/');
    if (!gatewayStatusRef && !isDestinationRoute &&
        !Object.values(SUPERWOMAN_ROUTE_PATHS).includes(route)) return response(404, { error: 'ROUTE_NOT_FOUND' });

    if (isDestinationRoute) {
      const r = await destinationEndpointHandler.handle({ method: verb, path: route, headers, body, rawBody });
      return r ?? response(404, { error: 'ROUTE_NOT_FOUND' });
    }

    if (route === SUPERWOMAN_ROUTE_PATHS.gatewayDeliver && verb === 'POST') {
      if (!gmmGateway || typeof gmmGateway.handleDeliver !== 'function') return response(503, { accepted:false, reason:'GATEWAY_NOT_WIRED', status:'not_sent' });
      const r = await gmmGateway.handleDeliver(rawBody,
        headers['x-gmm-assertion'] ?? headers['X-GMM-Assertion'],
        headers['x-gmm-workload-public-key'] ?? headers['X-GMM-Workload-Public-Key']);
      return response(r.httpStatus, r.body);
    }
    if (gatewayStatusRef && verb === 'GET') {
      if (!gmmGateway || typeof gmmGateway.handleStatus !== 'function') return response(503, { accepted:false, reason:'GATEWAY_NOT_WIRED' });
      const expected = { transferId: query.transfer_id ?? headers['x-gmm-transfer-id'],
        amountMinor: Number(query.amount_minor), recipientReference: query.recipient_reference ?? null,
        destinationKind: query.destination_kind ?? headers['x-gmm-destination-kind'] };
      const payload = JSON.stringify({ provider_reference: gatewayStatusRef,
        transfer_id: expected.transferId, amount_minor: expected.amountMinor,
        currency: 'USD', destination_kind: expected.destinationKind,
        recipient_reference: expected.recipientReference });
      const verified = verifyGatewayAssertion({
        assertion: headers['x-gmm-assertion'] ?? headers['X-GMM-Assertion'],
        publicKey: headers['x-gmm-workload-public-key'] ?? headers['X-GMM-Workload-Public-Key'],
        trustedFingerprints: gmmGateway.trustedFingerprints ?? [],
        destinationKind: expected.destinationKind, transferId: expected.transferId, payload });
      if (!verified) return response(401, { accepted:false, reason:'GATEWAY_ASSERTION_INVALID' });
      const r = await gmmGateway.handleStatus(gatewayStatusRef, expected);
      return response(r.httpStatus, r.body);
    }

    if (route === SUPERWOMAN_ROUTE_PATHS.authLogin && verb === 'POST') {
      if (typeof authenticateOwner.login !== 'function') return response(503,{ error:'OWNER_SIGN_IN_NOT_CONFIGURED' });
      const result=await authenticateOwner.login({ body, ip });
      if (result.rateLimited) return response(429,{ error:'OWNER_SIGN_IN_RATE_LIMITED' });
      if (!result.ok) return response(401,{ error:'OWNER_CREDENTIALS_INVALID' });
      const expiresAtMs = Date.parse(result.expiresAt);
      return response(200,{ token_type:'Bearer', access_token:result.token, expires_at:result.expiresAt,
        expires_in: Number.isFinite(expiresAtMs) ? Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000)) : null });
    }

    if (route === SUPERWOMAN_ROUTE_PATHS.unitWebhook && verb === 'POST') {
      if (!unitWebhookInbox || typeof unitWebhookInbox.accept !== 'function') {
        return response(503, { error:'UNIT_WEBHOOK_INGRESS_NOT_CONFIGURED' });
      }
      try {
        const accepted = await unitWebhookInbox.accept({ headers, rawBody });
        return response(200, accepted);
      } catch (error) {
        const code = String(error?.message ?? 'UNIT_WEBHOOK_REJECTED');
        const status = code.includes('SIGNATURE') ? 401
          : code.includes('SECRET_NOT_CONFIGURED') ? 503 : 400;
        return response(status, { error:code });
      }
    }

    if (route === SUPERWOMAN_ROUTE_PATHS.institutionWebhook && verb === 'POST') {
      if (!webhookInbox || typeof webhookInbox.acceptInstitution !== 'function') return response(503, { error:'WEBHOOK_INGRESS_NOT_CONFIGURED' });
      try {
        const accepted = await webhookInbox.acceptInstitution({ headers, rawBody, provider:'institution' });
        return response(accepted.inserted ? 202 : 200, { accepted:true, duplicate:!accepted.inserted, event_id:accepted.eventId });
      } catch (error) {
        const code = String(error?.message ?? 'WEBHOOK_REJECTED');
        const status = code.includes('SIGNATURE') || code.includes('TIMESTAMP') ? 401 : 400;
        return response(status, { error:code });
      }
    }

    if (route === SUPERWOMAN_ROUTE_PATHS.readiness && verb === 'GET') {
      if (typeof getReadiness !== 'function') return response(503, { api_reachable: true, banking_rail_authorized: false, settlement_feed_available: false, detail: 'Readiness provider is not configured.' });
      const readiness = await getReadiness();
      return response(readiness?.ready ? 200 : 503, {
        api_reachable: true,
        banking_rail_authorized: readiness?.bankingRailAuthorized === true,
        banking_rail_gate: readiness?.bankingRailGate ?? null,
        settlement_feed_available: readiness?.settlementFeedAvailable === true,
        settlement_feed: readiness?.settlementFeed ?? null,
        cards_google_pay_gate: readiness?.cardsGooglePayGate ?? null,
        outside_door_registry: readiness?.outsideDoorRegistry ?? null,
        settlement_account_configured: readiness?.settlementAccountConfigured === true,
        webhook_secret_configured: readiness?.webhookSecretConfigured === true,
        unit_banking: readiness?.unitBanking ?? null,
        unit_webhook_secret_configured: readiness?.unitWebhookSecretConfigured === true,
        outgoing_mode: 'direct_gmm_straight_shot',
        endpoint_status: readiness?.endpointStatus ?? 'direct_gmm_straight_shot',
        direct_ready: readiness?.directReady === true,
        venmo_direct_ready: readiness?.venmoDirectReady === true,
        destinations: readiness?.destinations ?? directStraightShotReadiness().destinations,
        delivery_doors: readiness?.deliveryDoors ?? null,
        destination_endpoints: readiness?.destinationEndpoints ?? destinationEndpointHandler.report(),
        superwoman_executor: readiness?.superwomanExecutor ?? superwomanExecutor?.report?.() ?? null,
        gateway_wired: readiness?.gatewayWired === true,
        registered_adapter_kinds: readiness?.registeredAdapterKinds ?? [],
        architecture_capabilities: readiness?.architectureCapabilities ?? null,
        bank_capabilities: readiness?.bankCapabilities ?? null,
        model: readiness?.model ?? readiness?.architectureCapabilities?.model ?? null,
        bank_level: readiness?.bankLevel ?? readiness?.architectureCapabilities?.bank_level ?? null,
        inside_bank_level: readiness?.insideBankLevel ?? readiness?.architectureCapabilities?.inside_bank_level ?? null,
        authentication: readiness?.authentication ?? 'dynamic_workload_identity_no_static_keys',
        static_credentials_required: false,
        direct_missing: readiness?.directMissing ?? directStraightShotReadiness().missing,
        external_provider_in_code: false,
        architectures_total: ALL_GMM_ARCHITECTURES.length,
        inbound_ready: readiness?.inboundReady === true,
        inbound_missing: Array.isArray(readiness?.inboundMissing) ? readiness.inboundMissing : ['bound_inbound_evidence_verifier','funded_inbound_clearing_account'],
        account_capabilities: gmmAccountCapabilities(),
        detail: String(readiness?.detail ?? 'Backend readiness checks are incomplete.')
      });
    }

    const owner = await authenticateOwner({ headers, route, method: verb });
    if (!owner?.authenticated || !owner.ownerId) return response(401, { error: 'OWNER_AUTHENTICATION_REQUIRED' });

    try {
      if (route === SUPERWOMAN_ROUTE_PATHS.authLogout && verb === 'POST') {
        if (typeof authenticateOwner.revoke !== 'function') return response(503,{ error:'OWNER_SESSION_REVOCATION_NOT_CONFIGURED' });
        await authenticateOwner.revoke({ headers });
        return response(200,{ signed_out:true });
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.authSession && verb === 'GET') return response(200,{ authenticated:true, owner_id:owner.ownerId });

      if (route === SUPERWOMAN_ROUTE_PATHS.unitAccounts && verb === 'POST') {
        if (!unitBanking || typeof unitBanking.createDepositAccount !== 'function') {
          return response(503,{ error:'UNIT_ACCOUNT_ISSUANCE_NOT_CONFIGURED' });
        }
        const idempotencyKey = header(headers,'idempotency-key');
        if (!idempotencyKey || idempotencyKey.length < 16 || idempotencyKey.length > 128) {
          return response(400,{ error:'IDEMPOTENCY_KEY_REQUIRED' });
        }
        const account = await unitBanking.createDepositAccount({
          ownerId:owner.ownerId,
          customerId:String(body.customer_id ?? ''),
          depositProduct:body.deposit_product ?? 'checking',
          idempotencyKey
        });
        return response(201,{
          provider:'unit',
          account_id:account.unitAccountId,
          routing_number:account.routingNumber,
          account_number:account.accountNumber,
          account_status:account.status,
          deposit_product:account.depositProduct,
          currency:account.currency
        });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.unitAccounts && verb === 'GET') {
        if (!unitBanking || typeof unitBanking.getDepositAccount !== 'function') {
          return response(503,{ error:'UNIT_ACCOUNT_RETRIEVAL_NOT_CONFIGURED' });
        }
        if (!query.account_id) return response(400,{ error:'UNIT_ACCOUNT_ID_REQUIRED' });
        const account = await unitBanking.getDepositAccount({
          ownerId:owner.ownerId, unitAccountId:String(query.account_id)
        });
        return response(200,{
          provider:'unit',
          account_id:account.unitAccountId,
          routing_number:account.routingNumber,
          account_number:account.accountNumber,
          account_status:account.status,
          deposit_product:account.depositProduct,
          currency:account.currency
        });
      }

      // Superwoman executor queue: Superwoman executes the seven
      // doors and confirms with bound external proof after execution.
      if (route === SUPERWOMAN_ROUTE_PATHS.executions && verb === 'GET') {
        if (!superwomanExecutor) return response(503,{ error:'SUPERWOMAN_EXECUTOR_NOT_CONFIGURED' });
        const executions = await superwomanExecutor.list({
          status: query.status ?? 'awaiting_superwoman_execution',
          limit: query.limit,
        });
        return response(200,{ executor:'Superwoman', executions });
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.executionConfirm && verb === 'POST') {
        if (!superwomanExecutor) return response(503,{ error:'SUPERWOMAN_EXECUTOR_NOT_CONFIGURED' });
        const execution = await superwomanExecutor.confirm(
          body.execution_reference ?? body.provider_reference, {
            externalReference: body.external_reference,
            evidenceReference: body.evidence_reference,
          });
        return response(200,{ executor:'Superwoman', execution });
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.executionFail && verb === 'POST') {
        if (!superwomanExecutor) return response(503,{ error:'SUPERWOMAN_EXECUTOR_NOT_CONFIGURED' });
        const execution = await superwomanExecutor.fail(
          body.execution_reference ?? body.provider_reference, {
            reason: body.reason,
          });
        return response(200,{ executor:'Superwoman', execution });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.resolveInternalRoutingCode && verb === 'POST') {
        if (typeof gmm.resolveInternalRoutingCode!=='function') return response(503,{error:'GMM_INTERNAL_ROUTING_NOT_CONFIGURED'});
        const account=await gmm.resolveInternalRoutingCode(owner.ownerId,body.internal_routing_code);
        return response(200,{account_id:account.id,account_number:account.accountNumber,internal_routing_code:account.internalRoutingCode,account_kind:account.accountKind});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.internalTransfers && verb === 'POST') {
        if (typeof gmm.createInternalTransfer!=='function') return response(503,{error:'GMM_INTERNAL_TRANSFER_NOT_CONFIGURED'});
        const idempotencyKey=header(headers,'idempotency-key');
        const transfer=await gmm.createInternalTransfer({ownerId:owner.ownerId,sourceAccountId:body.source_account_id,destinationAccountId:body.destination_account_id,amountMinor:body.amount_minor,currency:body.currency??'USD',idempotencyKey});
        return response(200,{transfer_id:transfer.transferId,status:transfer.status,endpoint_status:'direct_gmm_to_gmm_account',outgoing_mode:'direct_gmm_straight_shot',source_account_id:transfer.sourceAccountId,destination_account_id:transfer.destinationAccountId,amount_minor:transfer.amountMinor,currency:transfer.currency,journal_reference:transfer.journalReference});
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.inboundPayments && verb === 'POST') {
        if (typeof gmm.createInboundPayment !== 'function') return response(503,{ error:'GMM_INBOUND_PAYMENT_CAPABILITY_NOT_CONFIGURED' });
        const idempotencyKey=header(headers,'idempotency-key');
        if (!idempotencyKey || idempotencyKey.length<16) return response(400,{error:'IDEMPOTENCY_KEY_REQUIRED'});
        const sourceRouting=body.source_gmm_routing_code?String(body.source_gmm_routing_code).trim().toUpperCase():null;
        if (sourceRouting && !/^GMM[0-9]{8}$/.test(sourceRouting)) return response(400,{error:'INVALID_SOURCE_GMM_ROUTING_CODE'});
        if (sourceRouting && typeof gmm.resolveInternalRoutingCode==='function') await gmm.resolveInternalRoutingCode(owner.ownerId,sourceRouting);
        const recipientRouting=body.recipient_gmm_routing_code?String(body.recipient_gmm_routing_code).trim().toUpperCase():null;
        if (recipientRouting && !/^GMM[0-9]{8}$/.test(recipientRouting)) return response(400,{error:'INVALID_RECIPIENT_GMM_ROUTING_CODE'});
        if (recipientRouting && typeof gmm.resolveInternalRoutingCode==='function') await gmm.resolveInternalRoutingCode(owner.ownerId,recipientRouting);
        const payment=await gmm.createInboundPayment({ownerId:owner.ownerId,accountId:body.account_id,amountMinor:body.amount_minor,currency:body.currency??'USD',sourceReference:body.source_reference,idempotencyKey});
        return response(202,{payment_id:payment.id,status:payment.status,amount_minor:payment.amountMinor,currency:payment.currency,source_gmm_routing_code:sourceRouting,recipient_gmm_routing_code:recipientRouting});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.inboundPayments && verb === 'GET') {
        if (!query.payment_id || typeof gmm.getInboundPayment!=='function') return response(400,{error:'PAYMENT_ID_REQUIRED'});
        const payment=await gmm.getInboundPayment(owner.ownerId,query.payment_id);
        return response(200,{payment_id:payment.id,status:payment.status,amount_minor:payment.amountMinor,currency:payment.currency,source_reference:payment.sourceReference,evidence_reference:payment.evidenceReference});
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.inboundEvidence && verb === 'POST') {
        if (typeof gmm.applyVerifiedInboundEvidence !== 'function' || typeof gmm.getInboundPayment !== 'function') return response(503,{ error:'GMM_INBOUND_PAYMENT_CAPABILITY_NOT_CONFIGURED' });
        if (!body.payment_id) return response(400,{error:'PAYMENT_ID_REQUIRED'});
        await gmm.getInboundPayment(owner.ownerId, body.payment_id); // owner-scope check
        const payment=await gmm.applyVerifiedInboundEvidence(body.payment_id, body.evidence ?? {});
        return response(200,{payment_id:payment.id,status:payment.status,amount_minor:payment.amountMinor,currency:payment.currency,evidence_reference:payment.evidenceReference});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.cards && verb === 'POST') {
        if (typeof gmm.requestCard!=='function') return response(503,{error:'GMM_CARD_NOT_CONFIGURED'});
        const idempotencyKey=header(headers,'idempotency-key')||body.idempotency_key;
        const card=await gmm.requestCard({ownerId:owner.ownerId,accountId:body.account_id,nameOnCard:body.name_on_card||'SUPERWOMAN GMM',
          controls:{perAuthorizationLimitMinor:body.per_authorization_limit_minor||100000,dailyLimitMinor:body.daily_limit_minor||1000000},idempotencyKey});
        // No issuance evidence is invented here. The card stays
        // pending_issuance until real issuance evidence is applied.
        const issued=card;
        return response(201,{card_id:issued.id,status:issued.status,last4:issued.last4,account_id:issued.accountId,
          expiration_month:issued.expirationMonth,expiration_year:issued.expirationYear,controls:issued.controls,
          network_door:'closed_pending_sponsor_bank_bin_approval',google_pay:'not_available',store_use:'not_available'});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.cards && verb === 'GET') {
        const cards=await gmm.listCards(owner.ownerId);
        return response(200,{cards:cards.map(c=>({card_id:c.id,status:c.status,last4:c.last4,account_id:c.accountId,controls:c.controls}))});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.cardAction && verb === 'POST') {
        const fn=body.action==='freeze'?gmm.freezeCard:body.action==='unfreeze'?gmm.unfreezeCard:null;
        if(!fn) return response(400,{error:'CARD_ACTION_INVALID'});
        const c=await fn.call(gmm,owner.ownerId,body.card_id);
        return response(200,{card_id:c.id,status:c.status,last4:c.last4,controls:c.controls});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.capabilities && verb === 'GET') {
        if (typeof gmm.inspectCapabilities !== 'function') return response(503,{ error:'GMM_CAPABILITY_ARCHITECTURE_NOT_CONFIGURED' });
        return response(200,gmm.inspectCapabilities());
      }

      // Reconciliation (12) and Self-Healing/Recovery (18) under Superwoman
      // master control. Fail-closed: no statement feed is claimed, and
      // recovery never dispatches a payment or touches in-flight transfers.
      if (route === SUPERWOMAN_ROUTE_PATHS.reconciliationRun && verb === 'POST') {
        if (typeof gmm.reconcileAccount !== 'function') return response(503,{ error:'STATEMENT_FEED_NOT_CONFIGURED' });
        try {
          const result = await gmm.reconcileAccount(body ?? {});
          return response(200,{ reconciliation:result, architectures_total:ALL_GMM_ARCHITECTURES.length });
        } catch (error) {
          const code = String(error?.message ?? 'RECONCILIATION_FAILED');
          return response(code.includes('STATEMENT') || code.includes('FEED') ? 503 : 400,{ error:code });
        }
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.recoveryRun && verb === 'POST') {
        if (typeof gmm.processRecoveryEvent !== 'function') return response(503,{ error:'RECOVERY_WORKER_NOT_CONFIGURED' });
        const result = await gmm.processRecoveryEvent();
        return response(200,{ recovery:result ?? null, dispatched_payment:false, architectures_total:ALL_GMM_ARCHITECTURES.length });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.architectures && verb === 'GET') {
        const describe = item => ({
          id:item.id, key:item.key ?? null, name:item.name, module:item.module,
          spaces:item.spaces ?? ['phone app','station endpoint','Superwoman API','architecture'],
          wired:item.wired ?? 'see placement map', under:'Superwoman',
          counted_as_architecture:true,
          source_status:'implemented_in_source',
          runtime_status:'not_verified',
          detail:'Source module is present; production adapter, credentials and live operation are not certified by this inventory.'
        });
        return response(200, {
          controller:'Superwoman', architectures_total:31,
          architectures:ALL_GMM_ARCHITECTURES.map(describe),
          owner_architectures:GMM_ARCHITECTURES.map(describe),
          video_architectures:VIDEO_ARCHITECTURES.map(describe),
          steel_architectures:STEEL_ARCHITECTURES.map(describe),
          gmm_implementation_architecture:describe(GMM_IMPLEMENTATION_ARCHITECTURE),
          supplemental_components:GMM_SUPPLEMENTAL_ARCHITECTURES.map(item=>({ id:item.id, name:item.name, module:item.module, counted_as_architecture:false })),
          placement:architecturePlacement(),
          account_capabilities:gmmAccountCapabilities(),
          bank_capabilities:(await getReadiness?.())?.bankCapabilities ?? null,
          counts:{ owner_architectures:GMM_ARCHITECTURES.length, video_architectures:VIDEO_ARCHITECTURES.length, steel_architectures:STEEL_ARCHITECTURES.length, gmm_implementation_architecture:1, supplemental_components:GMM_SUPPLEMENTAL_ARCHITECTURES.length, total_architectures:ALL_GMM_ARCHITECTURES.length }
        });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.accounts && verb === 'POST') {
        if (typeof gmm.openOwnerAccount !== 'function') return response(503,{ error:'ACCOUNT_OPENING_NOT_CONFIGURED' });
        const idempotencyKey=header(headers,'idempotency-key');
        const account=await gmm.openOwnerAccount({ ownerId:owner.ownerId, accountKind:body.account_kind ?? 'checking', currency:body.currency ?? 'USD', idempotencyKey });
        return response(201,{ account_id:account.id, account_number:account.accountNumber, internal_routing_code:account.internalRoutingCode, account_kind:account.accountKind, currency:account.currency, status:account.status });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.accounts && verb === 'GET') {
        if (typeof gmm.listOwnerAccounts !== 'function') return response(503, { error:'ACCOUNT_DIRECTORY_READ_NOT_CONFIGURED' });
        const accounts = await gmm.listOwnerAccounts(owner.ownerId);
        return response(200, { accounts: accounts.map(a => ({ account_id:a.id, account_number:a.accountNumber ?? null, internal_routing_code:a.internalRoutingCode ?? null, account_kind:a.accountKind, currency:a.currency, status:a.status })) });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.balance && verb === 'GET') {
        if (!query.account_id || typeof gmm.listOwnerAccounts !== 'function' || typeof gmm.getBalance !== 'function') return response(400, { error:'ACCOUNT_ID_REQUIRED' });
        const accounts = await gmm.listOwnerAccounts(owner.ownerId);
        if (!accounts.some(a => a.id === query.account_id)) return response(404, { error:'ACCOUNT_NOT_FOUND' });
        const balance = await gmm.getBalance(query.account_id);
        return response(200, { account_id:query.account_id, currency:accounts.find(a => a.id === query.account_id).currency, posted_minor:balance.postedMinor, reserved_minor:balance.reservedMinor, available_minor:balance.availableMinor });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.ledger && verb === 'GET') {
        if (!query.account_id || typeof gmm.listOwnerAccounts !== 'function' || typeof gmm.listLedgerEntries !== 'function') return response(400, { error:'ACCOUNT_ID_REQUIRED' });
        const accounts = await gmm.listOwnerAccounts(owner.ownerId);
        if (!accounts.some(a => a.id === query.account_id)) return response(404, { error:'ACCOUNT_NOT_FOUND' });
        const to = query.to ? new Date(query.to) : new Date();
        const from = query.from ? new Date(query.from) : new Date(to.getTime() - 90 * 86400000);
        if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to || to - from > 366 * 86400000) return response(400, { error:'LEDGER_DATE_RANGE_INVALID' });
        const limit = Math.min(Math.max(Number.parseInt(query.limit ?? '100',10) || 100,1),250);
        const entries = await gmm.listLedgerEntries({ accountId:query.account_id, from:from.toISOString(), to:to.toISOString(), limit });
        return response(200, { account_id:query.account_id, entries:entries.map(e => ({ reference:e.externalReference ?? e.reference, kind:e.kind, debit_account_id:e.debitAccountId, credit_account_id:e.creditAccountId, amount_minor:e.amountMinor, currency:e.currency, created_at:e.createdAt })) });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.stations && verb === 'GET') {
        if (typeof gmm.listStations !== 'function') return response(503, { error:'STATION_DIRECTORY_NOT_CONFIGURED' });
        return response(200, { stations: await gmm.listStations() });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.deliveries && verb === 'POST') {
        const idempotencyKey = header(headers, 'idempotency-key');
        if (!idempotencyKey || idempotencyKey.length < 16) return response(400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
        const sourceAccountId = body.source_account_id;
        const sourceBinding = typeof resolveSourceAccount === 'function' ? await resolveSourceAccount({ ownerId:owner.ownerId, sourceAccountId }) : null;
        if (typeof resolveSourceAccount === 'function' && (!sourceBinding?.verified || !sourceBinding?.institutionAccountId)) return response(403, { error:'VERIFIED_INSTITUTION_SOURCE_ACCOUNT_REQUIRED' });
        const transfer = await gmm.createTransfer({
          ownerId: owner.ownerId, entityId:sourceBinding?.entityId ?? owner.entityId, sponsorId:sourceBinding?.sponsorId ?? owner.sponsorId, programId:sourceBinding?.programId ?? owner.programId, mandateReference:sourceBinding?.mandateReference ?? owner.mandateReference,
          sourceAccountId, institutionSourceAccountId:sourceBinding?.institutionAccountId,
          destinationToken: body.recipient_token,
          destination: (body.destination && typeof body.destination === 'object') ? body.destination : null,
          amountMinor: body.amount_minor,
          currency: body.currency ?? 'USD',
          idempotencyKey
        });
        return response(202, { transfer_id: transfer.id, status: transfer.state, amount_minor: transfer.amountMinor, currency: transfer.currency, destination_kind: transfer.destination?.kind ?? null, destination_last4: transfer.destination?.card_last4 ?? transfer.destination?.bank_last4 ?? transfer.destination?.handle_last4 ?? null, outgoing_mode:'direct_gmm_straight_shot', endpoint_status:endpointStatus({kind:transfer.destination?.kind,state:transfer.state}), external_provider_in_code:false, architectures_total:31 });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.payoutDeliver && verb === 'POST') {
        if (!body.transfer_id) return response(400, { error: 'TRANSFER_ID_REQUIRED' });
        const existing = await gmm.getTransfer(body.transfer_id);
        if (existing.ownerId !== owner.ownerId) return response(404, { error: 'TRANSFER_NOT_FOUND' });
        const transfer = await gmm.executeTransfer(body.transfer_id);
        if (['prepared_for_external_submit','submitted_externally'].includes(transfer.state)) {
          // Legacy in-flight record: preserved untouched, display-mapped.
          return response(202, { transfer_id: transfer.id, status: displayStatus(transfer.state),
            endpoint_status: 'in_progress_in_gmm_not_delivered', provider_reference: null,
            destination_kind: transfer.destinationKind ?? transfer.destination?.kind ?? null,
            destination_last4: transfer.destinationLast4 ?? transfer.destination?.card_last4 ?? transfer.destination?.bank_last4 ?? transfer.destination?.handle_last4 ?? null,
            outgoing_mode:'direct_gmm_straight_shot', external_provider_in_code:false, architectures_total:31,
            next_action: 'owner_decision_required_no_auto_submit' });
        }
        if (transfer.state === 'failed' && /_delivery_door_not_configured$/.test(transfer.lastErrorCode ?? '')) {
          return response(503, { transfer_id: transfer.id, status: 'failed',
            endpoint_status: endpointStatus({kind:transfer.destination?.kind,state:'failed'}),
            error: transfer.lastErrorCode, missing: [transfer.lastErrorCode],
            destination_kind: transfer.destination?.kind ?? null,
            outgoing_mode:'direct_gmm_straight_shot', external_provider_in_code:false, architectures_total:31,
            debited: false, reserved: false });
        }
        // Report the transfer's actual state. Delivered/settlement are
        // stamped only when reconciliation reached the settled state on
        // bound provider evidence; submitted/processing/ambiguous stay
        // in-flight and are never relabeled delivered here.
        const current = ['submitted', 'processing', 'ambiguous'].includes(transfer.state)
          ? await gmm.reconcileTransfer(body.transfer_id) : transfer;
        const settled = current.state === 'settled';
        return response(200, { transfer_id: current.id, status: settled ? 'delivered' : current.state, provider_reference: current.providerReference ?? null, amount_minor: current.amountMinor, currency: current.currency ?? 'USD', destination_kind: current.destinationKind ?? current.destination?.kind ?? null, destination_last4: current.destinationLast4 ?? transfer.destinationLast4 ?? null, recipient_reference: current.providerRecipientReference ?? null, external_receipt_verified: settled, settlement_confirmed: settled });
      }


      if ([SUPERWOMAN_ROUTE_PATHS.externalSubmit, SUPERWOMAN_ROUTE_PATHS.externalConfirm,
           SUPERWOMAN_ROUTE_PATHS.externalFail].includes(route) && verb === 'POST') {
        // Removed: no outside-app submit, no recording step. Direct
        // GMM straight shot only; legacy records are preserved untouched.
        return response(410, { error: 'DIRECT_GMM_STRAIGHT_SHOT_ONLY',
          outgoing_mode: 'direct_gmm_straight_shot',
          endpoint_status: 'direct_gmm_straight_shot',
          external_provider_in_code: false, architectures_total: 31 });
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.externalCancel && verb === 'POST') {
        // Owner-decision path only: release a legacy in-flight
        // reservation. Never auto-run; nothing is submitted or recorded.
        if (!body.transfer_id) return response(400, { error: 'TRANSFER_ID_REQUIRED' });
        const existing = await gmm.getTransfer(body.transfer_id);
        if (existing.ownerId !== owner.ownerId) return response(404, { error: 'TRANSFER_NOT_FOUND' });
        if (typeof gmm.cancelPreparedTransfer !== 'function') return response(503,{error:'CANCEL_NOT_CONFIGURED'});
        const transfer = await gmm.cancelPreparedTransfer(body.transfer_id);
        return response(200, publicTransfer(transfer));
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.settlementTransfers && verb === 'GET') {
        if (!query.transfer_id || typeof gmm.getTransfer !== 'function') return response(400, { error: 'TRANSFER_ID_REQUIRED' });
        const transfer = await gmm.getTransfer(query.transfer_id);
        if (transfer.ownerId !== owner.ownerId) return response(404, { error: 'TRANSFER_NOT_FOUND' });
        return response(200, publicTransfer(transfer));
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.settlementTransfers && verb === 'POST') {
        if (!body.transfer_id) return response(400, { error: 'TRANSFER_ID_REQUIRED' });
        // Reconciliation is query-only at the provider boundary; never resubmits.
        const existing = await gmm.getTransfer(body.transfer_id);
        if (existing.ownerId !== owner.ownerId) return response(404, { error: 'TRANSFER_NOT_FOUND' });
        const transfer = await gmm.reconcileTransfer(body.transfer_id);
        return response(200, publicTransfer(transfer));
      }
      return response(405, { error: 'METHOD_NOT_ALLOWED' });
    } catch (error) {
      const code = String(error?.message ?? 'INTERNAL_ERROR');
      const status = code === 'TRANSFER_NOT_FOUND' || code === 'UNIT_ACCOUNT_NOT_FOUND' ? 404
        : code.includes('UNIT_API_REQUEST_FAILED') ? 502
        : code.includes('IDEMPOTENCY') || code.includes('INSUFFICIENT') ? 409
        : code.includes('AUTHORIZATION') || code.includes('VERIFIED') || code.includes('CONSENT') || code.includes('NOT_AUTHORIZED') || code.includes('UNIT_SPONSOR') || code.includes('UNIT_CUSTOMER_NOT_VERIFIED') || code.includes('UNIT_ACCOUNT_OWNER') ? 403
        : code.includes('NOT_CONFIGURED') || code.includes('NOT_PROVISIONED') || code.includes('UNIT_BANKING') ? 503
        : 400;
      return response(status, { error: code });
    }
  };
}

function publicTransfer(t) {
  return {
    transfer_id: t.id, status: displayStatus(t.state),
    endpoint_status: endpointStatus({ kind: t.destinationKind ?? t.destination?.kind, state: t.state, evidence: !!(t.statusEvidence?.evidenceId && t.providerReference) }),
    last_error: t.lastErrorCode ?? null, amount_minor: t.amountMinor,
    currency: t.currency, provider_reference: t.providerReference ?? null,
    external_reference: t.externalReference ?? t.providerReference ?? null,
    external_channel: t.externalChannel ?? null,
    external_submitted_at: t.externalSubmittedAt ?? null,
    external_confirmed_at: t.externalConfirmedAt ?? null,
    destination_kind: t.destinationKind ?? t.destination?.kind ?? null,
    destination_last4: t.destinationLast4 ?? t.destination?.card_last4 ?? t.destination?.bank_last4 ?? t.destination?.handle_last4 ?? null,
    destination: t.destination ?? null,
    outgoing_mode: 'direct_gmm_straight_shot', external_provider_in_code: false,
    architectures_total: 31,
    destination_token: t.destinationToken ?? null, destination: t.destination ?? null,
    status_evidence: t.statusEvidence ?? null
  };
}
function header(headers, name) {
  const key = Object.keys(headers ?? {}).find(k => k.toLowerCase() === name);
  return key ? String(headers[key]) : '';
}
function response(status, body) { return Object.freeze({ status, body }); }
