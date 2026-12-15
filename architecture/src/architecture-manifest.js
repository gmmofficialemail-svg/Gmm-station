/** Executable ownership map for the owner's 13 required architectures. */
export const GMM_ARCHITECTURES = Object.freeze([
 ['01','GMM-owned Increase capability architecture','increase-capabilities.js'],['02','No payment processor','payment-engine.js'],['03','No static keys','rail-adapter.js'],['04','Sponsorship integration','sponsorship.js'],['05','Entity and account ownership','ownership.js'],['06','GMM internal accounts and account numbering','gmm-account-infrastructure.js + accounts.js'],['07','Immutable double-entry ledger','ledger.js'],['08','Payment intents and idempotency','transfers.js'],['09','Atomic authorization, reservations and holds','authorization.js'],['10','GMM-controlled outbound execution and rail gateway','transfers.js + rail-adapter.js (via GMM endpoint, Increase architecture)'],['11','Superwoman delivery architecture, webhooks and lifecycle','Superwoman API deliveries + payouts/deliver (internal-external joined); webhooks.js'],['12','Reconciliation and balance verification','reconciliation.js'],['13','Superwoman delivery endpoint and Superwoman API security','station endpoint Superwoman delivery architecture (deliveries + payouts/deliver) + Increase architecture (/v1/increase/*) + superwoman-routes.js + superwoman-auth.js']
].map(([id,name,module])=>Object.freeze({id,name,module,implementation:'source-module'})));
export function assertArchitectureCoverage(){ if(GMM_ARCHITECTURES.length!==13 || new Set(GMM_ARCHITECTURES.map(x=>x.id)).size!==13) throw new Error('ARCHITECTURE_COVERAGE_INVALID'); return GMM_ARCHITECTURES; }

/** Four distinct video-derived implementation slots; intentionally not merged into owner slots 01–13. */
export const VIDEO_ARCHITECTURES = Object.freeze([
  {id:'14',name:'Ledger and webhook evidence pipeline',module:'ledger.js + webhooks.js',implementation:'source-module'},
  {id:'15',name:'Fifteen station-to-ledger mapping preservation',module:'station-imports.js',implementation:'preservation-register; original mappings must be imported unchanged'},
  {id:'16',name:'Superwoman API integration, owner authentication and session security',module:'superwoman-routes.js + superwoman-auth.js',implementation:'source-controller-and-session-security'},
  {id:'17',name:'Superwoman Android dashboard and UI integration',module:'app/src/main',implementation:'native-client-source'}
].map(Object.freeze));
export function assertVideoArchitectureCoverage(){ if(VIDEO_ARCHITECTURES.length!==4 || new Set(VIDEO_ARCHITECTURES.map(x=>x.id)).size!==4) throw new Error('VIDEO_ARCHITECTURE_COVERAGE_INVALID'); return VIDEO_ARCHITECTURES; }

/** Supplemental slots 18-23 (owner slot doctrine, 2026-12-14): routing, rail/settlement,
 * evidence, institution link, webhook secret, endpoint callback. Total inventory = 23. */
export const GMM_SUPPLEMENTAL_ARCHITECTURES = Object.freeze([
  {id:'18',name:'GMM internal routing code (owner/source)',module:'superwoman-routes.js + station server.js',implementation:'source-module'},
  {id:'19',name:'GMM internal rail and settlement account',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'20',name:'Status evidence registry',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'21',name:'GMM link and statement feed',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'22',name:'Webhook secret derivation',module:'render-host-adapters.js',implementation:'source-module'},
  {id:'23',name:'Endpoint status callback',module:'station server.js',implementation:'source-module'}
].map(Object.freeze));
export function assertSupplementalArchitectureCoverage(){ if(GMM_SUPPLEMENTAL_ARCHITECTURES.length!==6 || new Set(GMM_SUPPLEMENTAL_ARCHITECTURES.map(x=>x.id)).size!==6) throw new Error('SUPPLEMENTAL_ARCHITECTURE_COVERAGE_INVALID'); return GMM_SUPPLEMENTAL_ARCHITECTURES; }
export const ALL_GMM_ARCHITECTURES = Object.freeze([...GMM_ARCHITECTURES, ...VIDEO_ARCHITECTURES, ...GMM_SUPPLEMENTAL_ARCHITECTURES]);
