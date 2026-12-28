'use strict';
// Lilith card fields: 16-digit card number, CVV, ZIP, address, phone.
// Secure handling: masked by default, authenticated owner reveal only,
// CVV never stored or logged, full PAN never stored/displayed in
// plaintext records/logs, fail-closed until issuer/BIN/tokenization
// evidence is real. Four slots, $150,000 limits are not balances.
function luhn16(value) {
  const d = String(value || '').replace(/\D/g, '');
  if (!/^\d{16}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 16; i++) {
    let n = Number(d[15 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}
function cleanProfile(input = {}) {
  const zip = String(input.billing_zip || input.zip || '').trim();
  const address = String(input.billing_address || input.address || '').trim().slice(0, 240);
  const phone = String(input.phone_number || input.phone || '').trim().slice(0, 32);
  const errors = [];
  if (zip && !/^\d{5}(-\d{4})?$/.test(zip)) errors.push('BILLING_ZIP_INVALID');
  if (phone && !/^\+?[\d\s().-]{7,32}$/.test(phone)) errors.push('PHONE_NUMBER_INVALID');
  // PAN/CVV are never accepted into stored profile records.
  if (input.card_number || input.pan || input.cvv) errors.push('PAN_CVV_NEVER_STORED');
  return { ok: errors.length === 0, errors,
    profile: { billing_zip: zip || null, billing_address: address || null,
      phone_number: phone || null } };
}
function maskPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d ? '•••-•••-' + d.slice(-4) : null;
}
function cardDetailsView({ slot = 1, card = {}, profile = {} } = {}) {
  const last4 = /^\d{4}$/.test(String(card.card_last4 || card.last4 || ''))
    ? String(card.card_last4 || card.last4) : null;
  return {
    slot, status: card.status || 'empty_slot_pending_issuer',
    card_number: { label: '16 digit card number',
      masked: last4 ? '•••• •••• •••• ' + last4 : '•••• •••• •••• ••••',
      last4, reveal_available: false,
      reveal_gate: 'ISSUER_BIN_TOKENIZATION_EVIDENCE_REQUIRED' },
    cvv: { label: 'CVV', masked: '•••', stored: false,
      reveal_available: false,
      reveal_gate: 'ISSUER_BIN_TOKENIZATION_EVIDENCE_REQUIRED' },
    expiry: { label: 'Expiry', masked: card.expiry_masked || '••/••',
      present: !!card.expiry_masked, reveal_gate: 'ISSUER_BIN_TOKENIZATION_EVIDENCE_REQUIRED' },
    name_on_card: card.name_on_card || profile.name_on_card || null,
    network: card.network || 'Visa partner application waiting',
    activation: { activated: false, status: 'not_activated_pending_issuer_evidence',
      exact_gate: 'Bound issuer authorization + assigned BIN + tokenization evidence required; Visa model decision pending' },
    billing_zip: profile.billing_zip || null,
    billing_address: profile.billing_address || null,
    phone_number_masked: maskPhone(profile.phone_number),
    phone_number_present: !!profile.phone_number,
    limits: { per_transaction_minor: 15000000, daily_minor: 15000000,
      limits_are_balances: false },
    network_spendable: false,
    visa_partner_application: 'waiting_for_approval',
  };
}
function revealCardDetails({ ownerAuthenticated, issuerEvidenceBound,
  transientPan, transientCvv, transientExpiry } = {}) {
  if (!ownerAuthenticated) return { ok: false, status: 'not_revealed',
    reason: 'OWNER_AUTHENTICATION_REQUIRED', message: 'Unlock first. Nothing revealed.' };
  if (!issuerEvidenceBound) return { ok: false, status: 'not_revealed',
    reason: 'ISSUER_BIN_TOKENIZATION_EVIDENCE_REQUIRED',
    message: 'Card number and CVV reveal after issuer/BIN/tokenization evidence is real. Nothing revealed.' };
  if (!luhn16(transientPan)) return { ok: false, status: 'not_revealed',
    reason: 'ISSUER_PAN_NOT_AVAILABLE', message: 'Issuer card number is not available. Nothing revealed.' };
  if (!/^\d{3,4}$/.test(String(transientCvv || ''))) return { ok: false,
    status: 'not_revealed', reason: 'ISSUER_CVV_NOT_AVAILABLE',
    message: 'Issuer CVV is not available. Nothing revealed.' };
  const d = String(transientPan).replace(/\D/g, '');
  return { ok: true, status: 'revealed_once', cache_control: 'no-store',
    card_number: d.replace(/(\d{4})(?=\d)/g, '$1 '), cvv: String(transientCvv), expiry: transientExpiry || null,
    stored: false, logged: false };
}
module.exports = { luhn16, cleanProfile, cardDetailsView, revealCardDetails };
