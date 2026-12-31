/**
 * Bank capability registry: exactly 120 capabilities under the 31
 * architectures. This registry is separate from the 91 Welcome/V27
 * modules; the two are never summed into a combined total.
 * Registry honesty: listed/coded here means represented in the
 * registry with a named code place. It is not configured,
 * recognized, activated, deployed, or externally verified — those
 * states come only from bound-evidence inputs to
 * bankCapabilityReport. Destinations (36-43) are destinations
 * only: naming Venmo/bank/card/etc. wires no third party, no
 * processor, and no static keys. Rails are GMM, Superwoman, and
 * Welcome (external bank in the pathway out).
 */
const S = [
 [1,'Banking and account capabilities','accounts.js + gmm-account-infrastructure.js + ledger.js + authorization.js',['05','06','07','09','14','23'],
  ['Banking account management','Internal account records','Account balance management','Available-funds tracking','Account transaction processing','Internal funds transfers','Account-to-account transfers','Banking asset architecture','Transaction state management','Transaction submission','Transaction processing status','Transaction history and records','Internal financial recordkeeping','Funds reservation','Atomic funds reservation','Funds availability protection']],
 [2,'Money movement capabilities','direct-straight-shot.js + delivery-doors.js + gmm-gateway.js + destination-adapters.js + endpoint-recognition.js + transfers.js + reconciliation.js',['02','03','08','10','11','12','13','29','30'],
  ['Outgoing payments','Outgoing transfer initiation','External payment submission','External destination routing','Destination selection','Destination connection management','Destination adapter integration','Direct GMM outgoing gateway','Internal transfer routing','External bank transfer routing architecture','Card destination routing architecture','Digital payment destination routing','Manual external payment submission','Transfer processing lifecycle','Delivery status tracking','Settlement confirmation architecture','Transaction reconciliation architecture','Payment failure handling','Transfer readiness management']],
 [3,'External payment destinations','destination-adapters.js + venmo-delivery-door.js + card-network-door.js + internal-transfers.js',['10','13','29','31'],
  ['External bank accounts','Venmo','Debit card destinations','Western Union','MoneyGram','Cash App','OnePay','Other GMM accounts']],
 [4,'Banking authorization and security','authorization.js + ownership.js + sponsorship.js + superwoman-auth.js + no-static-keys.js + evidence-gates.js + endpoint-recognition.js',['03','04','05','09','20','26','29','31'],
  ['Transfer authorization architecture','Authorization checks','Mandate verification','Consent verification','Available-funds authorization','Transaction authorization enforcement','Atomic transaction protection','Funds reservation protection','Destination authorization','Delivery adapter recognition','External provider evidence validation','Fail-closed delivery protection','Banking transaction integrity','Shared blocker-resolution architecture']],
 [5,'Debit card and digital wallet capabilities','cards.js + card-network-door.js + gmm-account-capabilities.js',['01','06','09','13','17','29'],
  ['Card capability architecture','Card integration architecture','Card provisioning capability model','Card tokenization capability model','Card issuer integration architecture','Google Pay capability model','Digital wallet provisioning architecture','Card payment destination architecture']],
 [6,'Banking infrastructure and connections','architecture-manifest.js + architecture-capabilities.js + superwoman-master-control.js + superwoman-routes.js + production-factory.js + render-host-adapters.js + postgres-ledger-store.js',['13','16','18','19','20','21','22','27','30','31'],
  ['GMM Station service','GMM API service','Superwoman API architecture','Superwoman master-control architecture','Thirty-one-architecture registry','Banking architecture integration','Backend service integration','PostgreSQL-backed internal financial data storage','API gateway routing','Destination adapter registration','Endpoint management','Health monitoring endpoint','Banking readiness endpoints','Runtime service monitoring','Backend deployment infrastructure','GitHub source integration','Render hosting and deployment']],
 [7,'Banking operations and management','superwoman-master-control.js + production-factory.js + render-host-adapters.js + direct-straight-shot.js',['18','19','20','21','22','23','24','25','26','27','28','29','30','31'],
  ['Banking activation architecture','Final activation architecture','End-to-end verification architecture','Banking authorization architecture','Destination connection architecture','Shared blocker-resolution mechanisms','Transfer readiness reporting','Outgoing readiness reporting','Service health reporting','API availability reporting','Transaction processing state reporting','External delivery readiness reporting','Banking architecture coordination','Master-control architecture','Application capability management']],
 [8,'Financial transaction lifecycle','transfers.js + authorization.js + ledger.js + delivery-doors.js + webhooks.js + reconciliation.js',['07','08','09','10','11','12','23','29'],
  ['Transfer creation','Transfer authorization','Available-funds assessment','Funds reservation','Destination identification','Destination adapter selection','External payment submission','Delivery response handling','Settlement confirmation','Reconciliation','Transaction status updates','Transaction error handling','Transaction completion tracking']],
 [9,'Additional architecture capabilities','endpoint-recognition.js + evidence-gates.js + architecture-manifest.js + render-host-adapters.js + recovery-worker.js',['18','19','22','27','29','30','31'],
  ['Blocker identification','Shared blocker resolution','Endpoint recognition','Delivery-door recognition','Partial destination availability','Independent destination readiness','Production readiness propagation','Banking API health checks','Full-stack architecture integration','Runtime readiness checks']],
];
const DEST = {36:'bank',37:'venmo',38:'card',39:'western_union',40:'moneygram',41:'cash_app',42:'onepay',43:'gmm_account'};
let n = 0;
export const GMM_BANK_CAPABILITIES = Object.freeze(S.flatMap(([section,sectionName,codePlace,architectureIds,names]) =>
  names.map(name => Object.freeze({ id: ++n, section, section_name: sectionName, name,
    under: 'Superwoman', counted_as_architecture: false, architecture_ids: architectureIds,
    code_place: codePlace, destination_kind: DEST[n] ?? null }))));
export function assertBankCapabilityCoverage() {
  if (GMM_BANK_CAPABILITIES.length !== 120) throw new Error('BANK_CAPABILITY_COUNT');
  GMM_BANK_CAPABILITIES.forEach((c,i)=>{ if(c.id!==i+1) throw new Error('BANK_CAPABILITY_ORDER'); });
  return true;
}
export function bankCapabilityReport({ doors = {}, gatewayWired = false, cardsVerified = false,
  settlementFeedAvailable = false, bankingRailAuthorized = false, deployed = false } = {}) {
  assertBankCapabilityCoverage();
  // Activation/recognition only on explicit bound-evidence flags in
  // the door report. A configured/wired assertion, a gateway flag,
  // or the internal gmm_account kind never activates a capability.
  const doorActivated = k => doors?.[k]?.activated === true
    && doors?.[k]?.recognition_verified === true;
  const anyOutside = Object.keys(DEST).some(id => DEST[id] !== 'gmm_account' && doorActivated(DEST[id]));
  const caps = GMM_BANK_CAPABILITIES.map(c => {
    let configured = false, activated = false, missing = ['capability_evidence_not_supplied'];
    if (c.id === 29) { missing = ['superseded_by_direct_gmm_straight_shot']; }
    else if (c.destination_kind) {
      activated = doorActivated(c.destination_kind);
      configured = doors?.[c.destination_kind]?.configured === true;
      if (!activated) missing = doors?.[c.destination_kind]?.missing ?? [c.destination_kind === 'gmm_account' ? 'internal_ledger_transfer_evidence_per_transfer' : `${c.destination_kind}_outside_recognition_evidence_missing`];
      else missing = [];
    }
    else if (c.section === 5) { activated = cardsVerified === true;
      if (!activated) missing = ['issuer_tokenization_certification_evidence_missing']; else missing = []; }
    else if ([17,18,19,20,22,23,24,26,27,28,32,83,84,85,87,104,106].includes(c.id)) {
      activated = anyOutside;
      if (!activated) missing = ['destination_endpoint_recognition_missing']; else missing = []; }
    else if (c.id === 33 || c.id === 107) { activated = settlementFeedAvailable === true;
      if (!activated) missing = ['settlement_feed_evidence_missing']; else missing = []; }
    return Object.freeze({ ...c, coded: true,
      represented_in_registry: true,
      configured, deployed: false,
      deployed_asserted_by_caller: deployed === true,
      gateway_wired_asserted_by_caller: gatewayWired === true,
      recognized: activated, activated,
      externally_verified: activated,
      evidence_state: activated ? 'bound_evidence_verified' : 'represented_not_externally_verified',
      missing: Object.freeze(missing) });
  });
  const count = k => caps.filter(c => c[k]).length;
  return Object.freeze({ controller: 'Superwoman', architectures_total: 31,
    bank_level: 'GMM', inside_bank_level: 'Superwoman',
    rails: Object.freeze(['gmm', 'superwoman', 'welcome']),
    third_parties: false, static_keys: false, payment_processor: false,
    capabilities_total: caps.length, coded: count('coded'), configured: count('configured'),
    deployed: 0, deployed_asserted_by_caller: deployed === true,
    recognized: count('recognized'), activated: count('activated'),
    banking_rail_authorized: bankingRailAuthorized === true,
    banking_rail_authorization_evidence_state: bankingRailAuthorized === true
      ? 'asserted_by_caller_bound_evidence_required' : 'not_authorized',
    sections: Object.freeze(S.map(([section,name]) => { const rows = caps.filter(c=>c.section===section);
      return Object.freeze({ section, name, total: rows.length,
        configured: rows.filter(c=>c.configured).length,
        activated: rows.filter(c=>c.activated).length }); })),
    capabilities: Object.freeze(caps) });
}
