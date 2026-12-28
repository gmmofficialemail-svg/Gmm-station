/**
 * Architecture registry: Lilith's 31 counted architectures, all
 * under Superwoman (master control, API inside GMM). Counted total
 * is exactly 31: owner 01-13 + video 14-17 + steel 18-30 + GMM 31.
 * Supplemental components below are NOT counted architectures and
 * carry distinct component ids so they never collide with steel
 * 18-23. No third parties, no static keys, no payment processor:
 * the three rails are GMM, Superwoman, and Welcome (external bank
 * in the pathway out); destinations are destinations only.
 *
 * Registry honesty: an entry here is a registered architecture
 * with a named source module. Registration is not configuration,
 * recognition, activation, or external verification — those states
 * exist only on bound evidence supplied at runtime, so every entry
 * carries evidence_state 'registered_not_externally_verified' and
 * activated/recognized false until such evidence is presented to
 * the runtime gates (architecture-slots.js).
 */
/** Category per counted architecture 01-31 (no third-party labels). */
export const SLOT_CATEGORIES = Object.freeze({'01':'GMM Superwoman','02':'No payment processor','03':'No static keys','04':'Sponsorship integration','05':'Superwoman','06':'GMM','07':'GMM','08':'GMM','09':'Superwoman','10':'Superwoman','11':'Superwoman','12':'GMM','13':'Superwoman','14':'GMM Superwoman','15':'Superwoman','16':'GMM Superwoman','17':'Superwoman','18':'GMM','19':'GMM','20':'GMM Superwoman','21':'GMM','22':'GMM Superwoman','23':'Superwoman','24':'GMM','25':'Superwoman','26':'Superwoman','27':'GMM Superwoman','28':'GMM','29':'Superwoman','30':'GMM Superwoman','31':'GMM Superwoman'});
const REGISTRY_STATE = Object.freeze({
  evidence_state: 'registered_not_externally_verified',
  configured: false, recognized: false, activated: false,
  externally_verified: false,
  missing: Object.freeze(['bound_evidence_not_supplied_to_registry']),
});
export const GMM_ARCHITECTURES = Object.freeze([
 ['01','GMM Superwoman architecture','capability-engine.js + station-imports.js'],['02','No payment processor','payment-engine.js'],['03','No static keys','rail-adapter.js'],['04','Sponsorship integration','sponsorship.js'],['05','Entity and account ownership','ownership.js'],['06','GMM internal accounts and account numbering','gmm-account-infrastructure.js + accounts.js'],['07','Immutable double-entry ledger','ledger.js'],['08','Payment intents and idempotency','transfers.js'],['09','Superwoman authorization, reservations and holds','authorization.js'],['10','Superwoman outbound execution and gateway','transfers.js + rail-adapter.js (Superwoman endpoint, GMM/Superwoman/Welcome rails)'],['11','Superwoman architecture — delivery, webhooks and lifecycle','Superwoman API deliveries + payouts/deliver (internal-external joined); webhooks.js'],['12','Reconciliation and balance verification','reconciliation.js'],['13','Superwoman delivery endpoint and Superwoman API security','station endpoint Superwoman delivery architecture (deliveries + payouts/deliver) + superwoman-routes.js + superwoman-auth.js']
].map(([id,name,module])=>Object.freeze({id,name,module,implementation:'source-module',group:'owner_13',counted_as_architecture:true,...REGISTRY_STATE,under:'Superwoman',category:SLOT_CATEGORIES[id],spaces:Object.freeze(['phone app','station endpoint','Superwoman API','architecture'])})));
export function assertArchitectureCoverage(){ if(GMM_ARCHITECTURES.length!==13 || new Set(GMM_ARCHITECTURES.map(x=>x.id)).size!==13) throw new Error('ARCHITECTURE_COVERAGE_INVALID'); return GMM_ARCHITECTURES; }

/** Four distinct video-derived implementation slots; intentionally not merged into owner slots 01–13. */
export const VIDEO_ARCHITECTURES = Object.freeze([
  {id:'14',name:'Ledger and Superwoman callback pipeline',module:'ledger.js + webhooks.js',implementation:'source-module'},
  {id:'15',name:'Workers money-in: 14 arms worldwide, 90/90, bring revenue back to GMM (15 mappings preserved, 1 converted to Welcome)',module:'station-imports.js WorkerMoneyInWire',implementation:'worker-intake-superwoman-bring-back-check-gmm-river-or-superwoman-decision-ledger-sweep-bound-evidence-only'},
  {id:'16',name:'Superwoman API integration, owner authentication and session security',module:'superwoman-routes.js + superwoman-auth.js',implementation:'source-controller-and-session-security'},
  {id:'17',name:'Superwoman Android dashboard and UI integration',module:'app/src/main (not in this repo)',implementation:'not_connected_in_this_repo'}
].map(x=>Object.freeze({...x,group:'video_4',counted_as_architecture:true,...REGISTRY_STATE,under:'Superwoman',category:SLOT_CATEGORIES[x.id],spaces:Object.freeze(['phone app','station endpoint','Superwoman API','architecture'])})));
export function assertVideoArchitectureCoverage(){ if(VIDEO_ARCHITECTURES.length!==4 || new Set(VIDEO_ARCHITECTURES.map(x=>x.id)).size!==4) throw new Error('VIDEO_ARCHITECTURE_COVERAGE_INVALID'); return VIDEO_ARCHITECTURES; }

/** Supplemental components under architectures 18-23 (owner slot doctrine,
 * 2026-12-14): routing, rail/settlement, Superwoman callback/status, link,
 * webhook secret, endpoint callback. Components, not counted architectures;
 * ids are component-* so they cannot collide with steel 18-23. */
export const GMM_SUPPLEMENTAL_ARCHITECTURES = Object.freeze([
  {id:'component-18',underArchitecture:'18',name:'GMM internal routing code (owner/source)',module:'superwoman-routes.js + station server.js',implementation:'source-module'},
  {id:'component-19',underArchitecture:'19',name:'Superwoman internal rail and settlement account',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'component-20',underArchitecture:'20',name:'Superwoman status registry',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'component-21',underArchitecture:'21',name:'Superwoman link and statement feed',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'component-22',underArchitecture:'22',name:'Webhook secret derivation (no static keys)',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'component-23',underArchitecture:'23',name:'Endpoint status callback',module:'station server.js',implementation:'source-module'}
].map(x=>Object.freeze({...x,group:'supplemental_components',counted_as_architecture:false,...REGISTRY_STATE,under:'Superwoman',category:SLOT_CATEGORIES[x.underArchitecture],spaces:Object.freeze(['phone app','station endpoint','Superwoman API','architecture'])})));
export function assertSupplementalArchitectureCoverage(){ if(GMM_SUPPLEMENTAL_ARCHITECTURES.length!==6 || new Set(GMM_SUPPLEMENTAL_ARCHITECTURES.map(x=>x.id)).size!==6) throw new Error('SUPPLEMENTAL_ARCHITECTURE_COVERAGE_INVALID'); return GMM_SUPPLEMENTAL_ARCHITECTURES; }

/** Supplemental slots 18-23 above are components under the counted
 * architectures, not counted architectures themselves. Lilith's counted
 * total is 31: owner 01-13 + video 14-17 + steel 18-30 + GMM 31.
 * The steel/GMM definitions previously lived only in station server.js;
 * they are placed here too so Superwoman (master control, API inside GMM)
 * carries all 31, dimensionally, in every space each one needs. */
export const STEEL_ARCHITECTURES = Object.freeze([
  {id:'18',key:'SUPERWOMAN_SELF_HEALING_AND_RECOVERY',name:'Self-Healing & Recovery',module:'station server.js GET /v1/steel/self-healing + recovery-worker.js',capability:'health checks, stalled-job detection, bounded backoff, durable checkpoints, post-recovery consistency',spaces:Object.freeze(['gmm-station','Superwoman API','ledger DB']),wired:'partial: recovery worker runs in API; station report is read-only'},
  {id:'19',key:'SUPERWOMAN_DEPENDENCY_INTELLIGENCE',name:'Dependency Intelligence',module:'station server.js GET /v1/steel/dependencies + architecture-manifest.js',capability:'dependency graph of all 31, missing/duplicate/orphan/circular detection, impact analysis',spaces:Object.freeze(['gmm-station','Superwoman API']),wired:'partial: graph served by station; API manifest now carries all 31'},
  {id:'20',key:'SUPERWOMAN_SECURITY_AND_THREAT_DEFENSE',name:'Security & Threat Defense',module:'superwoman-auth.js + station server.js GET /v1/steel/security',capability:'strong authentication, transaction authorization, secret redaction, input validation, rate limits',spaces:Object.freeze(['phone app','gmm-station','Superwoman API']),wired:'partial: owner auth/sessions/rate limits coded in API; station identity gate coded; external verification pending bound evidence'},
  {id:'21',key:'SUPERWOMAN_DATA_SYNCHRONIZATION',name:'Data Synchronization',module:'station server.js GET /v1/steel/synchronization + reconciliation.js',capability:'authoritative source per domain, idempotent events, stale/duplicate/conflict detection and quarantine',spaces:Object.freeze(['gmm-station','Superwoman API','ledger DB']),wired:'partial: reconciliation in API; station/API record sync is report-only'},
  {id:'22',key:'SUPERWOMAN_AUTONOMOUS_TESTING_AND_VERIFICATION',name:'Autonomous Testing & Verification',module:'station server.js GET /v1/steel/testing + architecture/tests + test/',capability:'unit/integration/contract/migration gates, financial ledger test gates, critical-defect release block',spaces:Object.freeze(['gmm-station','Superwoman API']),wired:'partial: test suites exist; no autonomous gate runs in production'},
  {id:'23',key:'SUPERWOMAN_TRANSACTION_CONTINUITY',name:'Transaction Continuity',module:'transfers.js + station server.js GET /v1/steel/transactions',capability:'created-validated-authorized-submitted-acknowledged-settled/rejected-reconciled lifecycle, stable ids, durable transitions',spaces:Object.freeze(['phone app','gmm-station','Superwoman API','ledger DB']),wired:'partial: transfer state machine coded; external settlement only on bound evidence'},
  {id:'24',key:'SUPERWOMAN_VERSION_AND_ROLLBACK',name:'Version & Rollback',module:'station server.js GET /v1/steel/version-rollback + migrations/',capability:'source/build/schema/config versioning, rollback points, migration compatibility, backup verify',spaces:Object.freeze(['gmm-station','Superwoman API','ledger DB']),wired:'partial: migrations versioned; backup/rollback evidence pending'},
  {id:'25',key:'SUPERWOMAN_INTEGRITY_GUARD',name:'Superwoman Integrity Guard',module:'station server.js GET /v1/steel/integrity + station-imports.js',capability:'baseline protection, 15-mapping preservation / 14 worker arms, source/dependency/API/schema/runtime scan, unapproved critical-change block',spaces:Object.freeze(['phone app','gmm-station','Superwoman API']),wired:'partial: station reports; no production change-block gate'},
  {id:'26',key:'SUPERWOMAN_IMMUNITY_AND_INTEGRITY_ENFORCER',name:'Superwoman Immunity & Integrity Enforcer',module:'station server.js GET /v1/steel/enforcer',capability:'no builder self-approval for high-risk changes, access separation, protected release controls, audit-alteration rejection',spaces:Object.freeze(['gmm-station','Superwoman API']),wired:'partial: report-only; enforcement is owner approval process'},
  {id:'27',key:'SUPERWOMAN_UNIVERSAL_ARCHITECTURE_COMPLETION_AND_FIT_ENGINE',name:'Universal Architecture Completion & Fit Engine',module:'station server.js GET /v1/steel/completion-fit + architecture-manifest.js',capability:'required component/interface inventory, missing/misplaced/duplicate detection, contract validation, safe internal wiring',spaces:Object.freeze(['gmm-station','Superwoman API']),wired:'partial: placement map + manifest; fit report is read-only'},
  {id:'28',key:'SUPERWOMAN_PERFORMANCE_ENGINE',name:'Performance Optimization',module:'station server.js GET /v1/steel/performance',capability:'startup/API/database/queue measurement, payload/cache/pool optimization, before/after benchmark evidence',spaces:Object.freeze(['phone app','gmm-station','Superwoman API','ledger DB']),wired:'partial: station measures its own steel routes only'},
  {id:'29',key:'SUPERWOMAN_DELIVERY_ASSURANCE',name:'Delivery Assurance',module:'transfers.js direct straight shot + station server.js GET /v1/steel/delivery-assurance',capability:'recipient validation, authorization, direct dispatch, bound delivery evidence, ledger reconciliation, receipt stamped last, unknown outcome surfaced',spaces:Object.freeze(['phone app','gmm-station','Superwoman API','ledger DB']),wired:'partial: dispatch/evidence/reconcile/receipt-last path coded; doors not recognized/activated without bound evidence'},
  {id:'30',key:'SUPERWOMAN_INTEGRATE_CONNECT_WIRE_ACTIVATE',name:'Integrate, Connect, Wire & Activate',module:'station server.js GET /v1/steel/integration-report + production-factory.js',capability:'discover/inventory, correct slot matching, contract mapping, service/client wiring, activate only after verification and approval',spaces:Object.freeze(['phone app','gmm-station','Superwoman API','ledger DB']),wired:'partial: production factory composes API; external activation evidence pending'}
].map(x=>Object.freeze({...x,group:'steel_13',implementation:'source-module',...REGISTRY_STATE,under:'Superwoman',category:SLOT_CATEGORIES[x.id],counted_as_architecture:true})));
export function assertSteelArchitectureCoverage(){ if(STEEL_ARCHITECTURES.length!==13 || new Set(STEEL_ARCHITECTURES.map(x=>x.id)).size!==13) throw new Error('STEEL_ARCHITECTURE_COVERAGE_INVALID'); return STEEL_ARCHITECTURES; }

export const GMM_IMPLEMENTATION_ARCHITECTURE = Object.freeze({
  id:'31',key:'GMM_IMPLEMENTATION_ARCHITECTURE',name:'Growth Mastery Minds (GMM) Implementation Architecture',
  module:'station server.js GET /v1/steel/institutional-implementation + superwoman-master-control.js',
  capability:'governance and preservation, implementation discovery/mapping, institutional integration status, verification evidence gates, execution policy, evidence-based activation, never simulate success',
  spaces:Object.freeze(['phone app','gmm-station','Superwoman API','ledger DB']),
  wired:'partial: Superwoman master control composes the API; station serves institutional report; external institution recognition is outside code',
  group:'growth_mastery_minds',implementation:'source-module',...REGISTRY_STATE,under:'Superwoman',category:SLOT_CATEGORIES['31'],counted_as_architecture:true
});

/** All 31 counted architectures under Superwoman master control. */
export const ALL_GMM_ARCHITECTURES = Object.freeze([...GMM_ARCHITECTURES, ...VIDEO_ARCHITECTURES, ...STEEL_ARCHITECTURES, GMM_IMPLEMENTATION_ARCHITECTURE]);
export function assertAllArchitectureCoverage(){
  if(ALL_GMM_ARCHITECTURES.length!==31 || new Set(ALL_GMM_ARCHITECTURES.map(x=>x.id)).size!==31) throw new Error('ALL_ARCHITECTURE_COVERAGE_INVALID');
  return ALL_GMM_ARCHITECTURES;
}
/** Placement summary Superwoman reports for every counted architecture. */
export function architecturePlacement(){
  return ALL_GMM_ARCHITECTURES.map(x=>Object.freeze({
    id:x.id, key:x.key ?? null, name:x.name, module:x.module, group:x.group,
    category:x.category ?? SLOT_CATEGORIES[x.id] ?? null,
    spaces:x.spaces ?? Object.freeze(['phone app','station endpoint','Superwoman API','architecture']),
    wired:x.wired ?? 'registered source module; runtime wiring not asserted by registry',
    evidence_state:x.evidence_state, configured:false, recognized:false,
    activated:false, externally_verified:false,
    under:'Superwoman', counted_as_architecture:true
  }));
}
/** Honest registry counts: 31 architectures; capabilities are counted
 * in bank-capabilities.js (120) and the Welcome/V27 module registry
 * (92) separately — never summed into a fake combined total. */
export function architectureRegistryReport(){
  assertAllArchitectureCoverage();
  return Object.freeze({
    architectures_total: ALL_GMM_ARCHITECTURES.length,
    groups: Object.freeze({
      owner_01_13: GMM_ARCHITECTURES.length,
      video_14_17: VIDEO_ARCHITECTURES.length,
      steel_18_30: STEEL_ARCHITECTURES.length,
      gmm_31: 1,
    }),
    supplemental_components_not_counted: GMM_SUPPLEMENTAL_ARCHITECTURES.length,
    rails: Object.freeze(['gmm','superwoman','welcome']),
    third_parties: false, static_keys: false, payment_processor: false,
    evidence_state: 'registered_not_externally_verified',
    activated: 0, recognized: 0,
  });
}
