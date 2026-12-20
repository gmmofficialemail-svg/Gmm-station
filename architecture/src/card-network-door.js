/**
 * Slot 24/25: GMM virtual card + card network door.
 * GMM network architectures sit in the middle (ledger authorization,
 * sponsorship, limits, consent, evidence). The door adapter is ready for
 * authorization / clearing / settlement-evidence intake / tokenization,
 * but FAIL-CLOSED until a real sponsor bank + BIN approval is configured
 * via GMM_CARD_NETWORK_JSON {sponsor_bank,bin,approval_reference,network}.
 * No network acceptance is ever faked; Google Pay / store use require
 * that approval plus network tokenization.
 */
export const CARD_NETWORK_APPLICATION_CHECKLIST = Object.freeze([
  'Form/confirm GMM legal entity + EIN, ownership and control persons',
  'Sponsor bank application: business plan, projected volume, MCCs, geographies',
  'BIN sponsorship + card network (Visa/Mastercard) program approval',
  'Issuer processor selection (authorization/clearing/settlement files)',
  'KYC/AML, BSA, sanctions, fraud and dispute/chargeback policies',
  'PCI DSS scope, tokenization (network tokens for Google Pay), 3-D Secure',
  'Settlement account funding, reserve/collateral, fee schedule',
  'Cardholder agreement, disclosures, E-sign, privacy, Reg E/Z as applicable',
  'Program manager registration, audits, network certification testing',
  'Configure GMM_CARD_NETWORK_JSON only with real approval_reference'
]);
export function parseCardNetworkConfig(env={}) {
  if (!env.GMM_CARD_NETWORK_JSON) return null;
  let c; try { c=JSON.parse(env.GMM_CARD_NETWORK_JSON); } catch { return null; }
  const req=['sponsor_bank','bin','approval_reference','network'];
  if (!c || req.some(k=>typeof c[k]!=='string'||!c[k].trim()) || !/^\d{6,8}$/.test(c.bin)) return null;
  return Object.freeze(c);
}
export function createCardNetworkDoor(env={}) {
  const cfg = parseCardNetworkConfig(env);
  const closed = what => { const e=new Error('GMM_CARD_NETWORK_DOOR_CLOSED:'+what); e.code='GMM_CARD_NETWORK_DOOR_CLOSED'; throw e; };
  return Object.freeze({
    status: () => Object.freeze({ slot:'24-25', virtual_card:'gmm_internal', network_door: cfg?'configured':'closed_pending_sponsor_bank_bin_approval',
      google_pay: cfg?'pending_network_tokenization':'not_available', store_use: cfg?'pending_certification':'not_available',
      checklist: CARD_NETWORK_APPLICATION_CHECKLIST }),
    authorize: async () => { if (!cfg) closed('authorization'); closed('authorization_requires_issuer_processor'); },
    clearing: async () => { if (!cfg) closed('clearing'); closed('clearing_requires_issuer_processor'); },
    settlementEvidence: async () => { if (!cfg) closed('settlement_evidence'); return { verified:false }; },
    tokenize: async () => { if (!cfg) closed('tokenization'); closed('tokenization_requires_network_token_service'); }
  });
}
