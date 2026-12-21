import { GMM_ARCHITECTURES, VIDEO_ARCHITECTURES, GMM_SUPPLEMENTAL_ARCHITECTURES, STEEL_ARCHITECTURES, GMM_IMPLEMENTATION_ARCHITECTURE, ALL_GMM_ARCHITECTURES, architecturePlacement } from './architecture-manifest.js';
import { gmmAccountCapabilities } from './gmm-account-capabilities.js';
import { PAYPAL_PAYOUT_PURPOSES, PayPalPayoutAdapter } from './paypal-payouts.js';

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
  paypalWebhook: '/v1/superwoman/webhooks/paypal',
  paypalPayouts: '/v1/superwoman/paypal-payouts',
  paypalPayoutDeliver: '/v1/superwoman/paypal-payouts/deliver',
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
  recoveryRun: '/v1/superwoman/recovery/run'
});

export function createSuperwomanRouteHandler({ gmm, authenticateOwner, getReadiness, resolveSourceAccount, webhookInbox, paypalWebhookHandler = null }) {
  if (!gmm || typeof gmm.createTransfer !== 'function' || typeof gmm.executeTransfer !== 'function' || typeof gmm.reconcileTransfer !== 'function' || typeof gmm.getTransfer !== 'function') {
    throw new Error('GMM_ROUTE_FACADE_REQUIRED');
  }
  if (typeof authenticateOwner !== 'function') throw new Error('OWNER_AUTHENTICATOR_REQUIRED');

  return async function handleSuperwomanRoute({ method = 'GET', path, headers = {}, body = {}, rawBody = '', query = {}, ip = 'unknown' } = {}) {
    const route = String(path ?? '').split('?')[0];
    const verb = String(method).toUpperCase();
    if (!Object.values(SUPERWOMAN_ROUTE_PATHS).includes(route)) return response(404, { error: 'ROUTE_NOT_FOUND' });

    if (route === SUPERWOMAN_ROUTE_PATHS.authLogin && verb === 'POST') {
      if (typeof authenticateOwner.login !== 'function') return response(503,{ error:'OWNER_SIGN_IN_NOT_CONFIGURED' });
      const result=await authenticateOwner.login({ body, ip });
      if (result.rateLimited) return response(429,{ error:'OWNER_SIGN_IN_RATE_LIMITED' });
      if (!result.ok) return response(401,{ error:'OWNER_CREDENTIALS_INVALID' });
      const expiresAtMs = Date.parse(result.expiresAt);
      return response(200,{ token_type:'Bearer', access_token:result.token, expires_at:result.expiresAt,
        expires_in: Number.isFinite(expiresAtMs) ? Math.max(0, Math.floor((expiresAtMs - Date.now()) / 1000)) : null });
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

    if (route === SUPERWOMAN_ROUTE_PATHS.paypalWebhook && verb === 'POST') {
      if (typeof paypalWebhookHandler !== 'function') return response(503, { error:'PAYPAL_WEBHOOK_NOT_CONFIGURED' });
      try {
        const accepted = await paypalWebhookHandler({ headers, event:body, rawBody });
        return response(accepted.duplicate ? 200 : 202, { accepted:true, duplicate:accepted.duplicate === true });
      } catch (error) {
        const code = String(error?.message ?? 'PAYPAL_WEBHOOK_REJECTED');
        const status = code.includes('SIGNATURE') || code.includes('HEADERS') ? 401
          : code.includes('NOT_FOUND') || code.includes('REFERENCE_MISSING') ? 503 : 400;
        return response(status, { error:code });
      }
    }

    if (route === SUPERWOMAN_ROUTE_PATHS.readiness && verb === 'GET') {
      if (typeof getReadiness !== 'function') return response(503, { api_reachable: true, banking_rail_authorized: false, settlement_feed_available: false, detail: 'Readiness provider is not configured.' });
      const readiness = await getReadiness();
      return response(readiness?.ready ? 200 : 503, {
        api_reachable: true,
        banking_rail_authorized: readiness?.bankingRailAuthorized === true,
        settlement_feed_available: readiness?.settlementFeedAvailable === true,
        settlement_account_configured: readiness?.settlementAccountConfigured === true,
        webhook_secret_configured: readiness?.webhookSecretConfigured === true,
        outgoing_mode: readiness?.outgoingMode ?? 'manual_external_submit',
        external_provider_in_code: false,
        architectures_total: ALL_GMM_ARCHITECTURES.length,
        manual_external_submit_ready: readiness?.manualExternalSubmitReady === true,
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

      if (route === SUPERWOMAN_ROUTE_PATHS.resolveInternalRoutingCode && verb === 'POST') {
        if (typeof gmm.resolveInternalRoutingCode!=='function') return response(503,{error:'GMM_INTERNAL_ROUTING_NOT_CONFIGURED'});
        const account=await gmm.resolveInternalRoutingCode(owner.ownerId,body.internal_routing_code);
        return response(200,{account_id:account.id,account_number:account.accountNumber,internal_routing_code:account.internalRoutingCode,account_kind:account.accountKind});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.internalTransfers && verb === 'POST') {
        if (typeof gmm.createInternalTransfer!=='function') return response(503,{error:'GMM_INTERNAL_TRANSFER_NOT_CONFIGURED'});
        const idempotencyKey=header(headers,'idempotency-key');
        const transfer=await gmm.createInternalTransfer({ownerId:owner.ownerId,sourceAccountId:body.source_account_id,destinationAccountId:body.destination_account_id,amountMinor:body.amount_minor,currency:body.currency??'USD',idempotencyKey});
        return response(200,{transfer_id:transfer.transferId,status:transfer.status,source_account_id:transfer.sourceAccountId,destination_account_id:transfer.destinationAccountId,amount_minor:transfer.amountMinor,currency:transfer.currency,journal_reference:transfer.journalReference});
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.paypalPayouts && verb === 'POST') {
        if (typeof gmm.createPayPalPayout !== 'function') return response(503,{error:'PAYPAL_PAYOUTS_NOT_CONFIGURED'});
        const idempotencyKey=header(headers,'idempotency-key');
        if (!idempotencyKey || idempotencyKey.length < 16) return response(400,{error:'IDEMPOTENCY_KEY_REQUIRED'});
        const sourceAccountId=body.source_account_id;
        const sourceBinding=typeof resolveSourceAccount==='function' ? await resolveSourceAccount({ownerId:owner.ownerId,sourceAccountId,provider:'paypal'}) : null;
        if (!sourceBinding?.verified || sourceBinding.ownerId!==owner.ownerId || sourceBinding.gmmAccountId!==sourceAccountId) {
          return response(403,{error:'VERIFIED_GMM_SOURCE_ACCOUNT_REQUIRED'});
        }
        const recipientType=String(body.recipient_type ?? '').trim().toUpperCase();
        const receiver=String(body.receiver ?? '').trim();
        const purpose=String(body.purpose ?? '').trim().toUpperCase();
        const recipientConsentReference=String(body.recipient_consent_reference ?? '').trim();
        const destination={recipientType,receiver,purpose,recipientConsentReference};
        if (!['EMAIL','PHONE'].includes(recipientType) || !PAYPAL_PAYOUT_PURPOSES.includes(purpose) ||
            !PayPalPayoutAdapter.recipientVerifier({destinationToken:receiver,destination}).accepted) {
          return response(400,{error:'PAYPAL_RECIPIENT_PURPOSE_OR_CONSENT_REFERENCE_INVALID'});
        }
        const transfer=await gmm.createPayPalPayout({
          ownerId:owner.ownerId, entityId:sourceBinding.entityId ?? owner.entityId,
          sponsorId:sourceBinding.sponsorId ?? owner.sponsorId,
          programId:sourceBinding.programId ?? owner.programId,
          mandateReference:sourceBinding.mandateReference ?? owner.mandateReference,
          sourceAccountId, destinationToken:receiver,
          destination, amountMinor:body.amount_minor,
          currency:body.currency ?? 'USD', idempotencyKey
        });
        return response(202,{payout_id:transfer.id,status:transfer.state,provider:'paypal-payouts',amount_minor:transfer.amountMinor,currency:transfer.currency});
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.paypalPayouts && verb === 'GET') {
        if (!query.transfer_id || typeof gmm.getPayPalPayout!=='function') return response(400,{error:'TRANSFER_ID_REQUIRED'});
        const transfer=await gmm.getPayPalPayout(query.transfer_id);
        if (transfer.ownerId!==owner.ownerId) return response(404,{error:'PAYOUT_NOT_FOUND'});
        return response(200,publicTransfer(transfer));
      }
      if (route === SUPERWOMAN_ROUTE_PATHS.paypalPayoutDeliver && verb === 'POST') {
        if (!body.transfer_id || typeof gmm.getPayPalPayout!=='function' || typeof gmm.executePayPalPayout!=='function') return response(400,{error:'TRANSFER_ID_REQUIRED'});
        const existing=await gmm.getPayPalPayout(body.transfer_id);
        if (existing.ownerId!==owner.ownerId) return response(404,{error:'PAYOUT_NOT_FOUND'});
        let transfer=await gmm.executePayPalPayout(body.transfer_id);
        if (['submitted','processing','ambiguous'].includes(transfer.state)) {
          try { transfer=await gmm.reconcilePayPalPayout(body.transfer_id); }
          catch (error) {
            if (transfer.state==='ambiguous' && !transfer.providerReference &&
                /PAYPAL_PAYOUT_OUTCOME_AMBIGUOUS|PROVIDER_REFERENCE_REQUIRED_FOR_RECONCILIATION|PAYPAL_AMBIGUOUS_RECOVERY_WINDOW_EXPIRED/.test(String(error?.message ?? ''))) {
              return response(202,{payout_id:transfer.id,status:'ambiguous',provider:'paypal-payouts',provider_reference:null});
            }
            throw error;
          }
        }
        return response(transfer.state==='settled' ? 200 : 202,{payout_id:transfer.id,status:transfer.state,provider:'paypal-payouts',provider_reference:transfer.providerReference ?? null});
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
      // recovery never dispatches a payment or touches manual transfers.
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
        return response(202, { transfer_id: transfer.id, status: transfer.state, amount_minor: transfer.amountMinor, currency: transfer.currency, destination_kind: transfer.destination?.kind ?? null, destination_last4: transfer.destination?.card_last4 ?? transfer.destination?.bank_last4 ?? transfer.destination?.handle_last4 ?? null, outgoing_mode:'manual_external_submit', external_provider_in_code:false, architectures_total:31 });
      }

      if (route === SUPERWOMAN_ROUTE_PATHS.payoutDeliver && verb === 'POST') {
        if (!body.transfer_id) return response(400, { error: 'TRANSFER_ID_REQUIRED' });
        const existing = await gmm.getTransfer(body.transfer_id);
        if (existing.ownerId !== owner.ownerId) return response(404, { error: 'TRANSFER_NOT_FOUND' });
        const transfer = await gmm.executeTransfer(body.transfer_id);
        if (transfer.state === 'prepared_for_external_submit' || transfer.state === 'submitted_externally') {
          return response(202, { transfer_id: transfer.id, status: transfer.state, provider_reference: transfer.providerReference ?? null,
            destination_kind: transfer.destinationKind ?? transfer.destination?.kind ?? null,
            destination_last4: transfer.destinationLast4 ?? transfer.destination?.card_last4 ?? transfer.destination?.bank_last4 ?? transfer.destination?.handle_last4 ?? null,
            outgoing_mode:'manual_external_submit', external_provider_in_code:false, architectures_total:31,
            next_action: transfer.state === 'prepared_for_external_submit' ? 'submit_outside_gmm_then_record_external_reference' : 'record_external_confirmation_proof' });
        }
        if (transfer.state === 'submitted' || transfer.state === 'processing' || transfer.state === 'ambiguous') {
          const settled = await gmm.reconcileTransfer(body.transfer_id);
          return response(settled.state === 'settled' ? 200 : 202, { transfer_id: settled.id, status: settled.state, provider_reference: settled.providerReference ?? null });
        }
        return response(202, { transfer_id: transfer.id, status: transfer.state, provider_reference: transfer.providerReference ?? null });
      }


      if ([SUPERWOMAN_ROUTE_PATHS.externalSubmit, SUPERWOMAN_ROUTE_PATHS.externalConfirm,
           SUPERWOMAN_ROUTE_PATHS.externalFail, SUPERWOMAN_ROUTE_PATHS.externalCancel].includes(route) && verb === 'POST') {
        if (!body.transfer_id) return response(400, { error: 'TRANSFER_ID_REQUIRED' });
        const existing = await gmm.getTransfer(body.transfer_id);
        if (existing.ownerId !== owner.ownerId) return response(404, { error: 'TRANSFER_NOT_FOUND' });
        let transfer;
        if (route === SUPERWOMAN_ROUTE_PATHS.externalSubmit) {
          if (typeof gmm.markExternalSubmitted !== 'function') return response(503,{error:'MANUAL_EXTERNAL_SUBMIT_NOT_CONFIGURED'});
          transfer = await gmm.markExternalSubmitted(body.transfer_id, {
            externalReference: body.external_reference, channel: body.channel, submittedAt: body.submitted_at });
        } else if (route === SUPERWOMAN_ROUTE_PATHS.externalConfirm) {
          if (typeof gmm.confirmExternal !== 'function') return response(503,{error:'MANUAL_EXTERNAL_CONFIRM_NOT_CONFIGURED'});
          transfer = await gmm.confirmExternal(body.transfer_id, {
            externalReference: body.external_reference, amountMinor: body.amount_minor,
            currency: body.currency, destinationKind: body.destination_kind,
            destinationLast4: body.destination_last4 });
        } else if (route === SUPERWOMAN_ROUTE_PATHS.externalFail) {
          if (typeof gmm.failExternal !== 'function') return response(503,{error:'MANUAL_EXTERNAL_FAIL_NOT_CONFIGURED'});
          transfer = await gmm.failExternal(body.transfer_id, {
            externalReference: body.external_reference, status: body.status, reason: body.reason });
        } else {
          if (typeof gmm.cancelPreparedTransfer !== 'function') return response(503,{error:'MANUAL_EXTERNAL_CANCEL_NOT_CONFIGURED'});
          transfer = await gmm.cancelPreparedTransfer(body.transfer_id);
        }
        return response(transfer.state === 'settled' ? 200 : 202, publicTransfer(transfer));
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
      const status = code === 'TRANSFER_NOT_FOUND' ? 404
        : code.includes('IDEMPOTENCY') || code.includes('INSUFFICIENT') ? 409
        : code.includes('AUTHORIZATION') || code.includes('VERIFIED') || code.includes('CONSENT') || code.includes('NOT_AUTHORIZED') ? 403
        : code.includes('NOT_CONFIGURED') || code.includes('NOT_PROVISIONED') ? 503
        : 400;
      return response(status, { error: code });
    }
  };
}

function publicTransfer(t) {
  return {
    transfer_id: t.id, status: t.state, amount_minor: t.amountMinor,
    currency: t.currency, provider_reference: t.providerReference ?? null,
    external_reference: t.externalReference ?? t.providerReference ?? null,
    external_channel: t.externalChannel ?? null,
    external_submitted_at: t.externalSubmittedAt ?? null,
    external_confirmed_at: t.externalConfirmedAt ?? null,
    destination_kind: t.destinationKind ?? t.destination?.kind ?? null,
    destination_last4: t.destinationLast4 ?? t.destination?.card_last4 ?? t.destination?.bank_last4 ?? t.destination?.handle_last4 ?? null,
    destination: t.destination ?? null,
    outgoing_mode: 'manual_external_submit', external_provider_in_code: false,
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
