/**
 * Simple owner money flow — Lilith's acceptance, plain:
 * "just go in and get my money simple."
 *
 * Unlock is assumed done by the caller (authenticated owner). Then:
 *   1. getOwnerMoneyPicture() — the recorded balances, exactly.
 *   2. prepareSend({ amountMinor, destination, purpose }) — one
 *      plain summary to confirm. Nothing is sent or debited here.
 *   3. confirmSendOnce(sendId) — confirm once. The injected dispatch
 *      is called at most once per prepared send, however many times
 *      confirm is pressed.
 *
 * Plain truthful statuses only:
 *   ready_to_confirm — prepared, nothing sent yet;
 *   sent             — ONLY with bound external evidence verified by
 *                      the injected verifier (amount, currency,
 *                      destination kind and recipient all bound, and
 *                      the reference is external — never GMM-EXEC or
 *                      any other internal stamp);
 *   not_sent         — provably nothing left: no dispatch wired, an
 *                      explicit rejection, invalid input, or a claim
 *                      whose only reference is internal. Exact reason
 *                      is always given. Reservation semantics: this
 *                      pure flow never debits; on not_sent any
 *                      reservation the caller took for this send must
 *                      be released (reservation: 'released', debit:
 *                      'none'), so the money stays in the balance;
 *   outcome_unknown  — dispatch may have happened but bound proof is
 *                      absent/unverified. Reservation stays held, no
 *                      blind retry, until bound evidence resolves it.
 *
 * No third parties, no static keys, no payment processor are wired
 * here. Welcome is Lilith's external bank in the pathway out;
 * destinations (including bill payees) are destinations only — they
 * never authorize, hold balance truth, or settle alone. Dispatch and
 * evidence verification are injected by the host; absent dispatch,
 * confirm answers not_sent with the exact reason, never a fake sent.
 */
import { randomUUID } from 'node:crypto';
import {
  boundExternalEvidence, classifyDispatchStatus, isInternalReference,
  validProviderReference,
} from './dispatch-status.js';

/** Recorded in her code (not a live external balance claim). */
export const RECORDED_OWNER_MONEY = Object.freeze({
  currency: 'USD',
  welcomeMinor: 672_484_011, // Welcome $6,724,840.11
  gmmCheckingMinor: 50_000, // GMM Checking $500.00
  totalMinor: 672_534_011, // $6,725,340.11
  gmmCheckingStatus: 'pending_owner_choice_reverse_or_push_through',
  source: 'recorded_in_code_not_live_external_balance',
});

export const OWNER_SEND_PURPOSES = Object.freeze(['send_money', 'pay_bill']);

/**
 * Lilith's three outgoing rails, each connected through to
 * destinations. Every send routes GMM -> Superwoman -> Welcome ->
 * destination; `rail` names the outgoing rail she chose. Welcome
 * is her external bank in the pathway out; destinations (Venmo,
 * bank, bill payee, ...) are destinations only — no third party
 * behind Welcome, no payment processor, no static keys.
 */
export const OWNER_RAILS = Object.freeze([
  Object.freeze({ id: 'gmm', label: 'GMM rail' }),
  Object.freeze({ id: 'superwoman', label: 'Superwoman rail' }),
  Object.freeze({ id: 'welcome', label: 'Welcome to Any and Everything rail' }),
]);
export const OWNER_RAIL_IDS = Object.freeze(OWNER_RAILS.map(r => r.id));

export function normalizeOwnerRail(value) {
  const r = String(value ?? 'welcome').trim().toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (['welcome', 'welcome_to_any_and_everything', 'welcome_rail'].includes(r)) return 'welcome';
  if (['gmm', 'gmm_rail'].includes(r)) return 'gmm';
  if (['superwoman', 'superwoman_rail', 'super_woman'].includes(r)) return 'superwoman';
  return null;
}

/** Full route: all three rails connected through to the destination. */
export function ownerRailRoute(rail, destinationKind) {
  return Object.freeze(['gmm', 'superwoman', 'welcome', destinationKind]);
}

/** Destinations only. Bill payees are destinations, not processors. */
export const OWNER_DESTINATION_KINDS = Object.freeze([
  'bank', 'venmo', 'cash_app', 'onepay', 'western_union', 'moneygram',
  'card', 'gmm_account', 'bill_payee',
]);

const str = v => typeof v === 'string' && v.trim().length > 0;

export function formatMinor(minor) {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(minor);
  const dollars = String(Math.floor(abs / 100))
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

function normalizeKind(value) {
  const k = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (k === 'cashapp') return 'cash_app';
  if (['bill', 'biller', 'utility', 'payee'].includes(k)) return 'bill_payee';
  if (['gmm', 'internal', 'gmm_internal'].includes(k)) return 'gmm_account';
  return k;
}

function normalizePurpose(value, kind) {
  const p = String(value ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['pay_bill', 'pay_bills', 'bill', 'bill_pay'].includes(p)) return 'pay_bill';
  if (['send_money', 'send', 'transfer', 'get_money'].includes(p)) return 'send_money';
  return kind === 'bill_payee' ? 'pay_bill' : 'send_money';
}

/** Exact cents from amountMinor, or a decimal amount string/number. */
function parseAmountMinor({ amountMinor, amount } = {}) {
  if (amountMinor != null) {
    return Number.isSafeInteger(amountMinor) && amountMinor > 0
      ? amountMinor : null;
  }
  if (typeof amount === 'number' && Number.isFinite(amount) && amount > 0) {
    const minor = Math.round(amount * 100);
    return Math.abs(amount * 100 - minor) < 1e-9 ? minor : null;
  }
  if (typeof amount === 'string') {
    const m = amount.trim().replace(/^\$/, '').replace(/,/g, '')
      .match(/^(\d+)(?:\.(\d{1,2}))?$/);
    if (!m) return null;
    const minor = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
    return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
  }
  return null;
}

/** Never echo a full account/card number back in a summary. */
function maskRecipient(reference) {
  const r = String(reference ?? '').trim();
  const digits = r.replace(/\D/g, '');
  if (digits.length >= 9 && /^[\d\s-]+$/.test(r)) return `••${digits.slice(-4)}`;
  return r;
}

const plain = fields => Object.freeze({
  currency: 'USD',
  rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
  destination_only: true,
  third_party_wired: false,
  payment_processor: 'none',
  static_keys: 'none',
  ...fields,
});

const notSent = (send, reason, message) => plain({
  status: 'not_sent',
  sent: false,
  rail: send?.rail ?? null,
  route: send ? ownerRailRoute(send.rail, send.destinationKind) : null,
  sendId: send?.sendId ?? null,
  purpose: send?.purpose ?? null,
  amountMinor: send?.amountMinor ?? null,
  amount: send ? formatMinor(send.amountMinor) : null,
  destinationKind: send?.destinationKind ?? null,
  recipient: send ? maskRecipient(send.recipientReference) : null,
  reason,
  message,
  externalReference: null,
  // Nothing left, so nothing may stay held or debited for this send.
  reservation: 'released',
  debit: 'none',
});

const outcomeUnknown = (send, reason, message) => plain({
  status: 'outcome_unknown',
  sent: false,
  rail: send.rail,
  route: ownerRailRoute(send.rail, send.destinationKind),
  sendId: send.sendId,
  purpose: send.purpose,
  amountMinor: send.amountMinor,
  amount: formatMinor(send.amountMinor),
  destinationKind: send.destinationKind,
  recipient: maskRecipient(send.recipientReference),
  reason,
  message,
  externalReference: null,
  // It may have left: keep the reservation, never blind-retry.
  reservation: 'held_until_bound_evidence',
  debit: 'none_until_bound_evidence',
  retry: 'do_not_retry_until_outcome_resolved',
});

/**
 * dispatch(instruction) -> dispatch answer (see dispatch-status.js
 * vocabulary), or null/absent when no pathway is wired.
 * verifyEvidence(evidence, expected) -> true | { verified: true, ... }
 *   from an independent verifier; the bound fields are re-checked
 *   here regardless of what the verifier claims.
 * recorded: override only in tests; defaults to her recorded money.
 */
export function createOwnerMoneyFlow({
  dispatch = null,
  verifyEvidence = null,
  recorded = RECORDED_OWNER_MONEY,
  idGen = () => randomUUID(),
  clock = () => new Date(),
} = {}) {
  const sends = new Map(); // sendId -> prepared send
  const byIdempotencyKey = new Map();
  const confirmations = new Map(); // sendId -> Promise<result> (once)

  function getOwnerMoneyPicture({ authenticated = true } = {}) {
    if (authenticated !== true) {
      return plain({
        status: 'locked',
        message: 'Unlock first. No balances shown before unlock.',
        welcomeMinor: null, gmmCheckingMinor: null, totalMinor: null,
      });
    }
    return plain({
      status: 'ready',
      message: 'Your recorded money. Choose an amount and a destination.',
      welcome: Object.freeze({
        label: 'Welcome (your external bank)',
        amountMinor: recorded.welcomeMinor,
        amount: formatMinor(recorded.welcomeMinor),
      }),
      gmmChecking: Object.freeze({
        label: 'GMM Checking',
        amountMinor: recorded.gmmCheckingMinor,
        amount: formatMinor(recorded.gmmCheckingMinor),
        status: recorded.gmmCheckingStatus,
        note: 'Pending your choice: reverse it or push it through.',
      }),
      welcomeMinor: recorded.welcomeMinor,
      gmmCheckingMinor: recorded.gmmCheckingMinor,
      totalMinor: recorded.totalMinor,
      total: formatMinor(recorded.totalMinor),
      recordedSource: recorded.source,
      purposes: OWNER_SEND_PURPOSES,
      destinationKinds: OWNER_DESTINATION_KINDS,
      railDetails: Object.freeze(OWNER_RAILS.map(r => Object.freeze({
        id: r.id, label: r.label,
        connectedToDestinations: OWNER_DESTINATION_KINDS,
        route: Object.freeze(['gmm', 'superwoman', 'welcome', 'destination']),
        destinationOnly: true,
        dispatchWired: typeof dispatch === 'function',
        status: typeof dispatch === 'function'
          ? 'connected_to_destinations_bound_evidence_required'
          : 'not_sent_until_dispatch_wired_exact_reason_given',
      }))),
    });
  }

  function prepareSend(input = {}) {
    const destination = input.destination ?? {};
    const rail = normalizeOwnerRail(input.rail ?? destination.rail);
    const kind = normalizeKind(destination.kind ?? input.destinationKind);
    const purpose = normalizePurpose(input.purpose, kind);
    const amountMinor = parseAmountMinor(input);
    const recipientReference = String(
      destination.recipientReference ?? destination.recipient_reference ??
      destination.handle ?? destination.accountReference ??
      destination.name ?? input.recipientReference ?? '').trim();

    const reject = (reason, message) => notSent(
      amountMinor && kind ? { sendId: null, purpose, amountMinor, rail,
        destinationKind: kind, recipientReference } : null,
      reason, message);

    if (!rail) {
      return reject('rail_not_supported',
        'Not sent: choose one of your three outgoing rails — ' +
        'gmm, superwoman, or welcome. Nothing moved.');
    }

    if (!OWNER_DESTINATION_KINDS.includes(kind)) {
      return reject('destination_kind_not_supported',
        `Not sent: destination "${kind || 'missing'}" is not one of ` +
        `${OWNER_DESTINATION_KINDS.join(', ')}.`);
    }
    if (!amountMinor) {
      return reject('amount_invalid',
        'Not sent: enter an amount greater than $0.00, exact to the cent.');
    }
    if (!str(recipientReference)) {
      return reject('destination_recipient_missing',
        'Not sent: choose who or what bill this goes to first.');
    }
    if (amountMinor > recorded.totalMinor) {
      return reject('amount_exceeds_recorded_balance',
        `Not sent: ${formatMinor(amountMinor)} is more than your ` +
        `recorded total of ${formatMinor(recorded.totalMinor)}.`);
    }

    const fingerprint = JSON.stringify(
      { purpose, rail, kind, amountMinor, recipientReference });
    const key = str(input.idempotencyKey) ? input.idempotencyKey : null;
    if (key && byIdempotencyKey.has(key)) {
      const prior = byIdempotencyKey.get(key);
      if (prior.fingerprint !== fingerprint) {
        return reject('idempotency_key_reused_for_different_send',
          'Not sent: that confirm key was already used for a different send.');
      }
      return prior.summary;
    }

    const send = Object.freeze({
      sendId: idGen(),
      purpose,
      rail,
      amountMinor,
      currency: 'USD',
      destinationKind: kind,
      recipientReference,
      destination: Object.freeze({ ...destination, kind }),
      preparedAt: clock().toISOString(),
    });
    sends.set(send.sendId, send);
    const summary = plain({
      status: 'ready_to_confirm',
      sent: false,
      rail,
      route: ownerRailRoute(rail, kind),
      sendId: send.sendId,
      purpose,
      amountMinor,
      amount: formatMinor(amountMinor),
      destinationKind: kind,
      recipient: maskRecipient(recipientReference),
      message: purpose === 'pay_bill'
        ? `Pay ${formatMinor(amountMinor)} to ${maskRecipient(recipientReference)}? Confirm once.`
        : `Send ${formatMinor(amountMinor)} to ${maskRecipient(recipientReference)} (${kind})? Confirm once.`,
      externalReference: null,
      reservation: 'none_taken_yet',
      debit: 'none',
    });
    if (key) byIdempotencyKey.set(key, { fingerprint, summary });
    return summary;
  }

  async function confirmOnce(send, dispatchFn, verifyFn) {
    if (typeof dispatchFn !== 'function') {
      return notSent(send, 'no_dispatch_pathway_wired',
        'Not sent: no dispatch pathway is wired yet, so nothing was ' +
        'sent and nothing was taken from your balance.');
    }
    let answer;
    try {
      answer = await dispatchFn(Object.freeze({
        sendId: send.sendId,
        transferId: send.sendId,
        idempotencyKey: send.sendId,
        purpose: send.purpose,
        amountMinor: send.amountMinor,
        currency: 'USD',
        destinationKind: send.destinationKind,
        recipientReference: send.recipientReference,
        destination: send.destination,
        rail: send.rail,
        rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
        route: ownerRailRoute(send.rail, send.destinationKind),
        destination_only: true,
      }));
    } catch (err) {
      // A throw after dispatch may mean it left. Never call it
      // not_sent, never retry blind.
      return outcomeUnknown(send, 'dispatch_outcome_unknown',
        'Outcome unknown: dispatch did not answer cleanly' +
        `${err?.message ? ` (${String(err.message).slice(0, 120)})` : ''}. ` +
        'Do not send again until this is resolved with bound evidence.');
    }

    const rawStatus = answer?.status ?? answer?.state ?? null;
    const classification = classifyDispatchStatus(rawStatus);
    const reference = answer?.externalReference ?? answer?.external_reference ??
      answer?.providerReference ?? answer?.provider_reference ??
      answer?.reference ?? null;

    if (classification === 'failed') {
      const reason = str(answer?.reason) ? answer.reason.trim()
        : `dispatch_${String(rawStatus).toLowerCase()}`;
      return notSent(send, reason,
        `Not sent: ${reason}. Nothing was taken from your balance.`);
    }
    if (reference != null && isInternalReference(reference)) {
      // GMM-EXEC and friends are GMM's own bookkeeping, never proof
      // money left. Plain answer: not sent.
      return notSent(send, 'internal_reference_is_not_external_proof',
        `Not sent: the only reference returned (${reference}) is an ` +
        'internal GMM reference, not external proof. Nothing was ' +
        'taken from your balance.');
    }
    if (classification !== 'delivered') {
      return outcomeUnknown(send,
        `dispatch_${String(rawStatus ?? 'no_answer').toLowerCase()}`,
        'Outcome unknown: dispatch has not produced bound proof of ' +
        'delivery. Do not send again until this is resolved.');
    }
    const externalReference = validProviderReference(reference);
    if (!externalReference) {
      return outcomeUnknown(send, 'delivered_claim_without_external_reference',
        'Outcome unknown: delivery was claimed without an external ' +
        'reference. That is not proof; do not send again yet.');
    }
    if (typeof verifyFn !== 'function') {
      return outcomeUnknown(send, 'evidence_verifier_not_wired',
        'Outcome unknown: no evidence verifier is wired, so delivery ' +
        'cannot be confirmed yet. Do not send again.');
    }
    const evidence = answer.evidence ?? answer;
    let verdict;
    try {
      verdict = await verifyFn(evidence, Object.freeze({
        sendId: send.sendId,
        transferId: send.sendId,
        amountMinor: send.amountMinor,
        currency: 'USD',
        destinationKind: send.destinationKind,
        recipientReference: send.recipientReference,
        externalReference,
      }));
    } catch {
      verdict = null;
    }
    // The verifier's say-so is not enough: re-check the binding.
    // A bare `true` verifies only evidence that itself binds.
    const bound = boundExternalEvidence(
      verdict === true ? { ...evidence, verified: true }
        : verdict && typeof verdict === 'object'
          ? { ...evidence, ...verdict,
              verified: verdict.verified === true }
          : { ...evidence, verified: false },
      {
        transferId: send.sendId,
        amountMinor: send.amountMinor,
        currency: 'USD',
        destinationKind: send.destinationKind,
        recipientReference: send.recipientReference,
        externalReference,
      });
    if (!bound.verified) {
      return outcomeUnknown(send, bound.reason.toLowerCase(),
        'Outcome unknown: the evidence returned does not bind to this ' +
        `exact send (${bound.reason}). Do not send again yet.`);
    }
    return plain({
      status: 'sent',
      sent: true,
      rail: send.rail,
      route: ownerRailRoute(send.rail, send.destinationKind),
      sendId: send.sendId,
      purpose: send.purpose,
      amountMinor: send.amountMinor,
      amount: formatMinor(send.amountMinor),
      destinationKind: send.destinationKind,
      recipient: maskRecipient(send.recipientReference),
      reason: null,
      message: `Sent: ${formatMinor(send.amountMinor)} to ` +
        `${maskRecipient(send.recipientReference)}, confirmed with ` +
        `bound external evidence (${externalReference}).`,
      externalReference,
      evidenceReference: bound.evidenceReference,
      reservation: 'settled_on_bound_evidence',
      debit: 'on_bound_evidence_only',
    });
  }

  /**
   * Confirm a prepared send exactly once. Repeat/concurrent confirms
   * return the same result and never dispatch again. Per-call
   * dispatch/verifyEvidence override the factory's (test seam).
   */
  function confirmSendOnce(preparedOrId, overrides = {}) {
    const sendId = typeof preparedOrId === 'string'
      ? preparedOrId : preparedOrId?.sendId;
    const send = sends.get(sendId);
    if (!send) {
      return Promise.resolve(notSent(null, 'send_not_prepared',
        'Not sent: prepare the send first, then confirm it once.'));
    }
    if (!confirmations.has(sendId)) {
      confirmations.set(sendId, confirmOnce(
        send,
        overrides.dispatch ?? dispatch,
        overrides.verifyEvidence ?? verifyEvidence));
    }
    return confirmations.get(sendId);
  }

  return Object.freeze({
    getOwnerMoneyPicture, prepareSend, confirmSendOnce,
  });
}
