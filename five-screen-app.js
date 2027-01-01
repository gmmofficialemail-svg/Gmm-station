'use strict';
/*
 * Her exact 5-screen app, inside the station (v55).
 *
 * Layout is the 5-screen fintech layout she supplied, nothing added
 * to the screens: Banking, Cash Card, $ keypad, Investing, Activity,
 * with her sheet/modal component. Sparkle chrome silver and glossy
 * black (her colors), not the example green. PIN entry is her sheet
 * with a tap keypad on launch: PIN, not sign-in, and no keyboard
 * field to fight with. Everything is wired to her money inside:
 * pin-unlock issues numbers inside masked, dashboard-v35 carries the
 * real Welcome/GMM balances, masked numbers, card slots, activity
 * and investing arms, saved people come from blueprint/contacts,
 * Pay posts routing + full account in the same page and the same
 * request to welcome-send-out (Welcome rail), Request posts to
 * blueprint/requests. No demo people, no invented balances, no
 * builder/body/blocker words on the front. A send is shown exactly
 * as the station answers; landed is claimed only when the response
 * itself says destination credited / settled.
 */
function fiveScreenAppHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<title>GMM</title>
<style>
  :root{
    --bg:#070708;--surface:#101013;--surface-2:#1a1a1f;
    --border:rgba(255,255,255,.14);--text:#f4f4f7;--muted:#9a9ca8;
    --chrome:#e8e9ee;--chrome-ink:#050505;--danger:#ff5c5c;
  }
  *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
  html,body{height:100%}
  body{margin:0;min-height:100dvh;display:flex;justify-content:center;
    background:radial-gradient(circle at 12% 8%,rgba(255,255,255,.9) 0 2px,transparent 3px),
      radial-gradient(circle at 86% 14%,rgba(255,255,255,.85) 0 2px,transparent 3px),
      radial-gradient(circle at 70% 78%,rgba(255,255,255,.8) 0 2px,transparent 3px),
      linear-gradient(180deg,#17171c,#050505 55%,#000);
    color:var(--text);
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
  .phone{width:100%;max-width:430px;min-height:100dvh;background:var(--bg);
    display:flex;flex-direction:column;overflow:hidden;position:relative}
  @media(min-width:480px){.phone{max-height:100dvh;border-left:1px solid var(--border);
    border-right:1px solid var(--border)}}
  header{padding:18px 20px 10px;display:flex;align-items:center;
    justify-content:space-between}
  header h1{margin:0;font-size:20px;font-weight:700}
  .avatar-btn{width:34px;height:34px;border-radius:999px;
    border:1px solid var(--border);
    background:conic-gradient(from 200deg,#ffffff,#b7bbc7,#ffffff,#7d818e,#ffffff);
    color:#050505;font-weight:800;font-size:11px;cursor:pointer}
  main{flex:1;overflow-y:auto;padding:8px 20px 16px;display:flex;
    flex-direction:column}
  .screen{display:none;flex:1;flex-direction:column}
  .screen.active{display:flex}
  .tabular{font-variant-numeric:tabular-nums}
  .balance-amount{font-size:36px;font-weight:800;margin:12px 0 2px;
    background:linear-gradient(180deg,#ffffff 0%,#ffffff 34%,#aeb2bf 50%,#ffffff 66%,#7d818e 100%);
    -webkit-background-clip:text;background-clip:text;color:transparent}
  .muted{color:var(--muted);font-size:13px}
  .pill-row{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:18px 0}
  .btn{border:none;border-radius:999px;padding:12px 16px;font-weight:700;
    font-size:14px;cursor:pointer}
  .btn-secondary{background:var(--surface-2);color:var(--text);
    border:1px solid var(--border)}
  .btn-chrome{background:linear-gradient(180deg,#ffffff,#c9ccd6 55%,#eef0f5);
    color:var(--chrome-ink);box-shadow:inset 0 1px 0 #fff,0 8px 18px rgba(0,0,0,.45)}
  .route-card{margin:12px 0 4px;padding:14px;border:1px solid var(--border);border-radius:16px;background:linear-gradient(145deg,#17171c,#09090b)}
  .route-title{font-size:12px;color:var(--muted);margin-bottom:8px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
  .route-flow{font-size:13px;line-height:1.7;font-weight:650}
  .route-flow span{color:var(--chrome)}
  .route-note{font-size:11px;color:var(--muted);margin-top:6px}
  .list{border-top:1px solid var(--border)}
  .list-row{width:100%;background:none;border:none;
    border-bottom:1px solid var(--border);color:var(--text);
    padding:14px 2px;display:flex;justify-content:space-between;
    align-items:center;font-size:14px;cursor:pointer;text-align:left}
  .list-row small{color:var(--muted);margin-right:8px}
  .card-stage{margin:14px 0 18px;border-radius:22px;padding:22px;
    aspect-ratio:1.58/1;position:relative;overflow:hidden;
    background:radial-gradient(circle at 18% 22%,rgba(255,255,255,.95) 0 2px,transparent 4px),
      radial-gradient(circle at 78% 30%,rgba(255,255,255,.9) 0 2px,transparent 4px),
      radial-gradient(circle at 58% 82%,rgba(255,255,255,.85) 0 2px,transparent 4px),
      linear-gradient(145deg,#2e2e36 0%,#050505 42%,#23232a 68%,#000 100%);
    border:1px solid rgba(255,255,255,.35);
    box-shadow:0 24px 50px rgba(0,0,0,.5),inset 0 2px 2px rgba(255,255,255,.65);
    display:flex;flex-direction:column;justify-content:space-between;
    transition:opacity .2s,filter .2s}
  .card-stage:before{content:"";position:absolute;inset:0;pointer-events:none;
    background:linear-gradient(112deg,transparent 24%,rgba(255,255,255,.42) 46%,rgba(255,255,255,.08) 54%,transparent 70%);
    animation:chromeshine 5s ease-in-out infinite}
  @keyframes chromeshine{0%,100%{transform:translateX(-18%)}50%{transform:translateX(18%)}}
  .card-stage.theme-1{background:radial-gradient(circle at 82% 24%,rgba(255,255,255,.9) 0 2px,transparent 4px),
    linear-gradient(135deg,#f4f4f7 0%,#b7bbc7 45%,#7d818e 100%);color:#050505}
  .card-stage.theme-2{background:radial-gradient(circle at 24% 76%,rgba(255,255,255,.95) 0 2px,transparent 4px),
    radial-gradient(circle at 88% 18%,rgba(255,255,255,.9) 0 2px,transparent 4px),
    linear-gradient(160deg,#000 0%,#26262c 55%,#050505 100%)}
  .card-stage.frozen{opacity:.55;filter:grayscale(.75)}
  .card-top{display:flex;justify-content:space-between;align-items:center;
    font-size:12px;position:relative}
  .badge{padding:4px 10px;border-radius:999px;background:rgba(0,0,0,.45);
    border:1px solid var(--border);color:var(--text)}
  .card-num{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;
    letter-spacing:.16em;font-size:15px;position:relative}
  .dots{display:flex;justify-content:center;gap:6px;margin-bottom:14px}
  .dot{width:7px;height:7px;border-radius:999px;background:var(--surface-2);
    border:1px solid var(--border);padding:0;cursor:pointer}
  .dot.active{width:20px;background:linear-gradient(90deg,#ffffff,#9fa3b0)}
  .card-actions{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;
    margin-bottom:14px}
  .mini-btn{background:var(--surface);border:1px solid var(--border);
    color:var(--text);border-radius:14px;padding:11px 6px;font-size:12px;
    font-weight:600;cursor:pointer}
  .recipient-bar{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;
    margin-top:6px;min-height:30px}
  .chip{padding:6px 12px;border-radius:999px;font-size:12px;
    background:var(--surface);border:1px solid var(--border);
    color:var(--muted);cursor:pointer}
  .chip.active{background:linear-gradient(180deg,#ffffff,#c9ccd6);
    border-color:#ffffff;color:#050505;font-weight:700}
  .keypad-display{text-align:center;font-size:52px;font-weight:800;
    margin:18px 0 6px}
  .note-input{width:100%;background:var(--surface);
    border:1px solid var(--border);border-radius:12px;padding:9px 12px;
    color:var(--text);font-size:13px;text-align:center}
  .keypad-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;
    margin:auto 0 12px}
  .key{background:none;border:none;color:var(--text);font-size:24px;
    font-weight:600;padding:13px 0;border-radius:14px;cursor:pointer}
  .key:active{background:var(--surface-2)}
  .status-msg{text-align:center;font-size:12px;color:var(--chrome);
    min-height:18px;margin-bottom:8px}
  .seg{display:flex;gap:8px;margin:8px 0 14px}
  .seg button{flex:1;padding:9px;border-radius:999px;
    border:1px solid var(--border);background:var(--surface);
    color:var(--muted);font-weight:600;font-size:12px;cursor:pointer}
  .seg button.active{background:linear-gradient(180deg,#ffffff,#c9ccd6);
    color:#050505;border-color:#ffffff}
  .asset-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .asset-card{background:var(--surface);border:1px solid var(--border);
    border-radius:18px;padding:14px;text-align:left;color:var(--text);
    cursor:pointer}
  .asset-card .sym{font-weight:800;font-size:15px}
  .asset-card .chg{color:var(--chrome);font-size:13px;font-weight:700;
    margin-top:10px}
  .asset-card .chg.down{color:var(--muted)}
  .filters{display:flex;gap:6px;overflow-x:auto;padding-bottom:8px;
    margin-bottom:6px}
  .tx-row{display:flex;justify-content:space-between;align-items:center;
    padding:12px 2px;border-bottom:1px solid var(--border);font-size:14px}
  .tx-sub{font-size:12px;color:var(--muted)}
  .tx-amt.pos{color:var(--chrome);font-weight:700}
  .tx-amt.neg{color:var(--text);font-weight:600}
  nav{display:grid;grid-template-columns:repeat(5,1fr);background:#050505;
    border-top:1px solid var(--border);
    padding:10px 6px calc(14px + env(safe-area-inset-bottom))}
  .nav-btn{background:none;border:none;color:var(--muted);font-size:11px;
    font-weight:600;display:flex;flex-direction:column;align-items:center;
    gap:3px;cursor:pointer}
  .nav-btn span.ico{font-size:16px}
  .nav-btn.active{color:#ffffff}
  .sheet-backdrop{position:absolute;inset:0;background:rgba(0,0,0,.65);
    display:none;align-items:flex-end;z-index:20}
  .sheet-backdrop.open{display:flex}
  .sheet{width:100%;background:var(--surface);
    border-top:1px solid var(--border);border-radius:26px 26px 0 0;
    padding:20px;max-height:92%;overflow-y:auto}
  .sheet h3{margin:0 0 10px;font-size:16px}
  .sheet label{display:block;font-size:12px;color:var(--muted);
    margin:10px 0 4px;font-weight:600}
  .sheet input{width:100%;padding:11px 12px;border-radius:12px;
    border:1px solid var(--border);background:var(--bg);color:var(--text);
    font-size:16px;margin-bottom:4px}
  .sheet-row{display:flex;gap:8px;margin-top:12px}
  .sheet-row .btn{flex:1}
  .sheet-status{font-size:13px;color:var(--chrome);min-height:18px;
    margin-top:10px;white-space:pre-wrap;word-break:break-word}
  .pin-dots{display:flex;justify-content:center;gap:12px;margin:16px 0 6px}
  .pin-dot{width:13px;height:13px;border-radius:999px;
    border:1px solid var(--border);background:var(--surface-2)}
  .pin-dot.filled{background:linear-gradient(180deg,#ffffff,#9fa3b0)}
  .save-row{display:flex;align-items:center;gap:8px;font-size:13px;
    color:var(--muted);margin-top:10px}
  .save-row input{width:auto;margin:0}
</style>
</head>
<body>
<div class="phone">
  <header>
    <h1 id="header-title">Banking</h1>
    <button class="avatar-btn" id="reset-btn" title="Reset">RST</button>
  </header>
  <main>
    <section class="screen active" data-screen="banking">
      <div class="balance-amount tabular" id="balance-display">Load to show</div>
      <div class="muted">Cash balance</div>
      <div class="route-card" aria-label="Outgoing money path">\n        <div class="route-title">Outgoing money path</div>\n        <div class="route-flow">GMM <span>→</span> Superwoman <span>→</span> Welcome / Sterling Bank <span>→</span> Receiving destination</div>\n        <div class="route-note">Welcome is the external source bank. A transfer is complete only when the destination confirms credit.</div>\n      </div>
      <div class="pill-row">
        <button class="btn btn-secondary" id="open-add-cash">Add cash</button>
        <button class="btn btn-secondary" id="open-cash-out">Cash out</button>
      </div>
      <div class="list">
        <button class="list-row" id="row-deposits">
          <span>Deposits &amp; transfers</span><span><small id="acct-count">2 accounts</small>›</span>
        </button>
        <button class="list-row" id="row-limits">
          <span>Limits</span><span><small>$1M/send</small>›</span>
        </button>
        <button class="list-row" id="row-linked">
          <span>Linked banks</span><span><small id="linked-bank-label">Welcome</small>›</span>
        </button>
      </div>
    </section>
    <section class="screen" data-screen="card">
      <div class="card-stage" id="card-stage">
        <div class="card-top">
          <span id="card-theme-name">Obsidian Glow</span>
          <span class="badge" id="card-status">Active</span>
        </div>
        <div>
          <div class="card-num" id="card-number">•••• •••• •••• ••••</div>
          <div class="muted" style="margin-top:6px;display:flex;justify-content:space-between;position:relative">
            <span id="card-exp">EXP ••/••</span>
            <span id="card-limit-label">Limit $1,000/day</span>
          </div>
        </div>
      </div>
      <div class="dots" id="card-dots">
        <button class="dot active" data-theme="0" aria-label="Card style 1"></button>
        <button class="dot" data-theme="1" aria-label="Card style 2"></button>
        <button class="dot" data-theme="2" aria-label="Card style 3"></button>
      </div>
      <div class="card-actions">
        <button class="mini-btn" id="freeze-btn">Lock card</button>
        <button class="mini-btn" id="reveal-btn">Show details</button>
        <button class="mini-btn" id="limit-btn">Set limit</button>
      </div>
      <div class="muted" style="margin-bottom:14px">Meet the Cash Card — instant boosts and live spending controls.</div>
      <button class="btn btn-chrome" id="cycle-theme-btn" style="margin-top:auto">Cycle Card Style</button>
    </section>
    <section class="screen" data-screen="keypad">
      <div class="recipient-bar" id="recipients"></div>
      <div class="keypad-display tabular" id="kp-display">$0</div>
      <input class="note-input" id="kp-note" placeholder="Add a note (optional)">
      <div class="keypad-grid" id="kp-grid">
        <button class="key" data-k="1">1</button>
        <button class="key" data-k="2">2</button>
        <button class="key" data-k="3">3</button>
        <button class="key" data-k="4">4</button>
        <button class="key" data-k="5">5</button>
        <button class="key" data-k="6">6</button>
        <button class="key" data-k="7">7</button>
        <button class="key" data-k="8">8</button>
        <button class="key" data-k="9">9</button>
        <button class="key" data-k=".">.</button>
        <button class="key" data-k="0">0</button>
        <button class="key" data-k="back">⌫</button>
      </div>
      <div class="status-msg" id="kp-status"></div>
      <div class="pill-row" style="margin:0">
        <button class="btn btn-secondary" id="req-btn">Request</button>
        <button class="btn btn-chrome" id="pay-btn">Pay</button>
      </div>
    </section>
    <section class="screen" data-screen="invest">
      <div class="seg" id="invest-seg">
        <button data-seg="collecting" class="active">Collecting</button>
        <button data-seg="resting">Resting</button>
      </div>
      <div class="asset-grid" id="asset-grid"></div>
    </section>
    <section class="screen" data-screen="activity">
      <div class="filters" id="activity-filters">
        <button class="chip active" data-filter="all">All</button>
        <button class="chip" data-filter="sent">Sent</button>
        <button class="chip" data-filter="received">Received</button>
      </div>
      <div id="activity-list"></div>
    </section>
  </main>
  <nav id="bottom-nav">
    <button class="nav-btn active" data-nav="banking"><span class="ico">⌂</span>Banking</button>
    <button class="nav-btn" data-nav="card"><span class="ico">▭</span>Card</button>
    <button class="nav-btn" data-nav="keypad"><span class="ico">$</span>Pay</button>
    <button class="nav-btn" data-nav="invest"><span class="ico">↗</span>Investing</button>
    <button class="nav-btn" data-nav="activity"><span class="ico">≡</span>Activity</button>
  </nav>
  <div class="sheet-backdrop" id="sheet-backdrop">
    <div class="sheet" id="sheet"></div>
  </div>
</div>
<script>
(function(){
'use strict';
var TITLES={banking:'Banking',card:'Cash Card',keypad:'Pay',
  invest:'Investing',activity:'Activity'};
var THEMES=['Obsidian Glow','Chrome Silver','Sparkle Black'];
var state={token:'',dash:null,people:[],amount:'',recipient:'',
  theme:0,frozen:false,limit:1000,seg:'collecting',filter:'all',
  pin:'',payKey:'',payFingerprint:''};
function el(id){return document.getElementById(id);}
function esc(x){return String(x==null?'':x).replace(/[&<>"']/g,
  function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;',
  '"':'&quot;',"'":'&#39;'}[c];});}
function money(m){return m===null||m===undefined?'—':
  '$'+(m/100).toLocaleString('en-US',{minimumFractionDigits:2});}
function headers(){return {'Content-Type':'application/json',
  'Authorization':'Bearer '+state.token};}
function showScreen(name){
  var screens=document.querySelectorAll('.screen');
  for(var i=0;i<screens.length;i++)
    screens[i].classList.toggle('active',
      screens[i].getAttribute('data-screen')===name);
  var navs=document.querySelectorAll('.nav-btn');
  for(var j=0;j<navs.length;j++)
    navs[j].classList.toggle('active',
      navs[j].getAttribute('data-nav')===name);
  el('header-title').textContent=TITLES[name]||'Banking';
}
el('bottom-nav').addEventListener('click',function(e){
  var b=e.target.closest('[data-nav]');
  if(b)showScreen(b.getAttribute('data-nav'));
});
function openSheet(html){el('sheet').innerHTML=html;
  el('sheet-backdrop').classList.add('open');}
function closeSheet(){el('sheet-backdrop').classList.remove('open');
  el('sheet').innerHTML='';}
el('sheet-backdrop').addEventListener('click',function(e){
  if(e.target===el('sheet-backdrop')&&state.token)closeSheet();
});
function sheetStatus(text){var s=el('sheet-status');
  if(s)s.textContent=text;}
function infoSheet(title,bodyHtml){
  openSheet('<h3>'+esc(title)+'</h3>'+bodyHtml+
    '<div class="sheet-row"><button class="btn btn-chrome" '+
    'id="sheet-done">Done</button></div>');
  el('sheet-done').onclick=closeSheet;
}
function maskedNumbers(n){
  if(!n||!n.numbers_entered)return 'Account numbers inside your app';
  return 'Routing ****'+esc(n.routing_last4||'')+
    ' · Account ****'+esc(n.account_last4||'');
}
function welcomeNumbers(){return state.dash&&state.dash.balances&&
  state.dash.balances.welcome?state.dash.balances.welcome.numbers:null;}
function gmmNumbers(){return state.dash&&state.dash.balances&&
  state.dash.balances.gmm_checking?
  state.dash.balances.gmm_checking.numbers:null;}
function renderBanking(){
  if(!state.dash)return;
  var w=state.dash.balances.welcome;
  el('balance-display').textContent=money(w.balance_minor);
  var n=welcomeNumbers();
  el('linked-bank-label').textContent='Welcome'+
    (n&&n.account_last4?' ••'+n.account_last4:'');
}
function cardSlots(){
  var w=state.dash&&state.dash.wallet&&state.dash.wallet.cards;
  return (w&&w.slots)||[];
}
function renderCard(){
  var slots=cardSlots();
  var slot=slots[state.theme]||slots[0]||{};
  el('card-theme-name').textContent=THEMES[state.theme];
  el('card-stage').className='card-stage theme-'+state.theme+
    (state.frozen?' frozen':'');
  el('card-status').textContent=state.frozen?'Locked':'Active';
  el('freeze-btn').textContent=state.frozen?'Unlock card':'Lock card';
  el('card-number').textContent='•••• •••• •••• '+
    (slot.card_last4||'••••');
  el('card-exp').textContent='EXP '+(slot.expiry||'••/••');
  el('card-limit-label').textContent='Limit $'+
    state.limit.toLocaleString('en-US')+'/day';
  var dots=document.querySelectorAll('#card-dots .dot');
  for(var i=0;i<dots.length;i++)
    dots[i].classList.toggle('active',i===state.theme);
}
function renderPeople(){
  var bar=el('recipients');
  bar.innerHTML='';
  state.people.forEach(function(c){
    var name=c.name||c.recipient_name||'Saved person';
    var b=document.createElement('button');
    b.className='chip'+(state.recipient===name?' active':'');
    b.textContent=name;
    b.onclick=function(){state.recipient=name;renderPeople();};
    bar.appendChild(b);
  });
}
function amountMinor(){
  var v=parseFloat(state.amount||'0');
  return isFinite(v)?Math.round(v*100):0;
}
function renderAmount(){
  el('kp-display').textContent='$'+(state.amount||'0');
}
el('kp-grid').addEventListener('click',function(e){
  var b=e.target.closest('[data-k]');
  if(!b)return;
  var k=b.getAttribute('data-k');
  if(k==='back')state.amount=state.amount.slice(0,-1);
  else if(k==='.'){if(state.amount.indexOf('.')<0)
    state.amount=(state.amount||'0')+'.';}
  else{
    var parts=state.amount.split('.');
    if(parts[1]!==undefined&&parts[1].length>=2)return;
    if(state.amount.replace('.','').length>=9)return;
    state.amount=(state.amount==='0'?'':state.amount)+k;
  }
  renderAmount();
});
function renderInvesting(){
  var grid=el('asset-grid');
  var inv=state.dash&&state.dash.investing;
  var arms=(inv&&inv.arms)||[];
  var names=(inv&&inv.names)||[];
  var rows=arms.map(function(a,i){
    return {name:names[i]||('Station '+(i+1)),phase:a.phase,
      minutes:a.minutes_until_next_phase};
  }).filter(function(r){return r.phase===state.seg;});
  grid.innerHTML=rows.length?rows.map(function(r){
    return '<button class="asset-card"><div class="sym">'+
      esc(r.name)+'</div><div class="chg'+
      (r.phase==='resting'?' down':'')+'">'+
      (r.phase==='collecting'?'Collecting':'Resting')+
      (r.minutes!=null?' · '+esc(r.minutes)+' min':'')+
      '</div></button>';
  }).join(''):'<div class="muted">Enter your PIN to load.</div>';
  var segs=document.querySelectorAll('#invest-seg button');
  for(var i=0;i<segs.length;i++)
    segs[i].classList.toggle('active',
      segs[i].getAttribute('data-seg')===state.seg);
}
el('invest-seg').addEventListener('click',function(e){
  var b=e.target.closest('[data-seg]');
  if(!b)return;
  state.seg=b.getAttribute('data-seg');
  renderInvesting();
});
function isReceived(a){
  var s=String(a.capability||a.blueprint_kind||'').toLowerCase();
  return s.indexOf('request')>=0||s.indexOf('receive')>=0||
    s.indexOf('deposit')>=0||s.indexOf('inbound')>=0;
}
function renderActivity(){
  var list=el('activity-list');
  var recent=(state.dash&&state.dash.activity&&
    state.dash.activity.recent)||[];
  var rows=recent.filter(function(a){
    if(state.filter==='sent')return !isReceived(a);
    if(state.filter==='received')return isReceived(a);
    return true;
  });
  list.innerHTML=rows.length?rows.map(function(a){
    var received=isReceived(a);
    return '<div class="tx-row"><div><div>'+
      esc(a.recipient_name||a.capability||a.rail||'Record')+
      (a.destination_last4?' ****'+esc(a.destination_last4):'')+
      '</div><div class="tx-sub">'+esc(a.status||'')+'</div></div>'+
      '<div class="tx-amt '+(received?'pos':'neg')+'">'+
      (received?'+':'−')+money(a.amount_minor)+'</div></div>';
  }).join(''):'<div class="muted">No activity yet.</div>';
  var chips=document.querySelectorAll('#activity-filters .chip');
  for(var i=0;i<chips.length;i++)
    chips[i].classList.toggle('active',
      chips[i].getAttribute('data-filter')===state.filter);
}
el('activity-filters').addEventListener('click',function(e){
  var b=e.target.closest('[data-filter]');
  if(!b)return;
  state.filter=b.getAttribute('data-filter');
  renderActivity();
});
async function loadAll(){
  var r=await fetch('/v1/superwoman/dashboard-v35',
    {headers:headers()});
  var j=await r.json().catch(function(){return {};});
  if(!r.ok)throw new Error(j.message||'Could not load your app');
  state.dash=j;
  try{
    var pr=await fetch('/v1/superwoman/blueprint/contacts',
      {headers:headers()});
    var pj=await pr.json().catch(function(){return {};});
    state.people=pj.records||pj.contacts||pj.items||[];
  }catch(e){state.people=[];}
  renderBanking();renderCard();renderPeople();
  renderInvesting();renderActivity();
}
function pinSheet(message){
  state.pin='';
  var keys=['1','2','3','4','5','6','7','8','9','','0','back'];
  openSheet('<h3>PIN</h3>'+
    '<div class="muted">Enter PIN</div>'+
    '<div class="pin-dots" id="pin-dots"></div>'+
    '<div class="keypad-grid" id="pin-grid" style="margin:8px 0">'+
    keys.map(function(k){
      if(!k)return '<span></span>';
      return '<button class="key" data-pin="'+k+'">'+
        (k==='back'?'⌫':k)+'</button>';
    }).join('')+'</div>'+
    '<div class="sheet-status" id="sheet-status">'+
    esc(message||'')+'</div>'+
    '<div class="sheet-row"><button class="btn btn-chrome" '+
    'id="pin-unlock-btn">Unlock</button></div>');
  function dots(){
    var n=Math.max(4,state.pin.length);
    var html='';
    for(var i=0;i<n;i++)
      html+='<span class="pin-dot'+
        (i<state.pin.length?' filled':'')+'"></span>';
    el('pin-dots').innerHTML=html;
  }
  dots();
  el('pin-grid').addEventListener('click',function(e){
    var b=e.target.closest('[data-pin]');
    if(!b)return;
    var k=b.getAttribute('data-pin');
    if(k==='back')state.pin=state.pin.slice(0,-1);
    else if(state.pin.length<12)state.pin+=k;
    dots();
  });
  el('pin-unlock-btn').onclick=async function(){
    if(!state.pin){sheetStatus('Enter PIN');return;}
    sheetStatus('Unlocking…');
    try{
      var r=await fetch('/v1/superwoman/pin-unlock',{method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({pin:state.pin})});
      var j=await r.json().catch(function(){return {};});
      state.pin='';
      if(!r.ok||!j.session_token)
        throw new Error(j.message||'PIN not accepted');
      state.token=j.session_token;
      await loadAll();
      closeSheet();
      showScreen('banking');
    }catch(err){pinSheet(err.message);}
  };
}
function freshKey(){return 'gmm-send-'+Date.now()+'-'+
  Math.random().toString(36).slice(2,10);}
function payFingerprint(amount,name,routing,account){
  var raw=amount+'|'+name.toLowerCase()+'|'+routing+'|'+account;
  var h=0;for(var i=0;i<raw.length;i++){h=((h<<5)-h+raw.charCodeAt(i))|0;}
  return 'fp'+(h>>>0).toString(36)+'-'+raw.length;
}
function paySheet(){
  if(!state.token){pinSheet('');return;}
  if(!state.payKey)state.payKey=freshKey();
  openSheet('<h3>Pay</h3>'+
    '<div class="muted">Outgoing route: GMM → Superwoman → Welcome / Sterling Bank → receiving destination. Welcome is the external source bank.</div>'+
    '<label>Amount</label><input id="pay-amount" inputmode="decimal" '+
    'value="'+esc(state.amount||'')+'" placeholder="0.00">'+
    '<label>Receiving station</label><select id="pay-destination">'+
    '<option value="external_bank_account">External bank account</option>'+
    '<option value="venmo_direct_deposit" selected>Venmo receiving station — Venmo balance (default)</option>'+
    '</select>'+
    '<div class="muted">Venmo is the default receiving station. The Welcome transfer is addressed to the Direct Deposit details Venmo provides so the intended destination is your Venmo balance. No manual Add Money step is part of this GMM route. This is not a debit-card credit or a Venmo-handle payout.</div>'+
    '<label>Recipient / account name</label><input id="pay-name" '+
    'value="'+esc(state.recipient||'')+'" placeholder="Name on receiving account">'+
    '<label>Receiving routing number</label><input id="pay-routing" '+
    'inputmode="numeric" autocomplete="off" placeholder="Routing number">'+
    '<label>Account number</label><input id="pay-account" '+
    'type="password" inputmode="numeric" autocomplete="off" '+
    'placeholder="Account">'+
    '<label>Note</label><input id="pay-note" value="'+
    esc(el('kp-note').value||'')+'" placeholder="Add a note (optional)">'+
    '<div class="save-row"><input type="checkbox" id="pay-save">'+
    '<span>Save this person</span></div>'+
    '<div class="sheet-status" id="sheet-status"></div>'+
    '<div class="sheet-row"><button class="btn btn-secondary" '+
    'id="pay-cancel">Cancel</button>'+
    '<button class="btn btn-chrome" id="pay-send">Send now</button></div>');
  el('pay-cancel').onclick=closeSheet;
  el('pay-send').onclick=async function(){
    var amount=Math.round(parseFloat(el('pay-amount').value||'0')*100);
    var name=el('pay-name').value.trim();
    var routing=el('pay-routing').value.trim();
    var account=el('pay-account').value.trim();
    if(!amount||amount<1){sheetStatus('Enter an amount.');return;}
    if(!name){sheetStatus('Enter who it goes to.');return;}
    if(!routing||!account){
      sheetStatus('Routing and account go in here, same page.');return;}
    var fingerprint=payFingerprint(amount,name,routing,account);
    if(state.payFingerprint&&state.payFingerprint!==fingerprint)
      state.payKey=freshKey();
    if(!state.payKey)state.payKey=freshKey();
    state.payFingerprint=fingerprint;
    var destKind=el('pay-destination').value;
    if(destKind!=='venmo_direct_deposit'&&destKind!=='external_bank_account'){
      sheetStatus('Choose a valid receiving station.');return;
    }
    sheetStatus('Sending…');
    try{
      if(el('pay-save').checked){
        await fetch('/v1/superwoman/blueprint/contacts',
          {method:'POST',headers:headers(),
          body:JSON.stringify({name:name,recipient_name:name})})
          .catch(function(){});
      }
      var r=await fetch('/v1/superwoman/welcome-send-out',
        {method:'POST',headers:headers(),
        body:JSON.stringify({superwoman_authorized:true,
          amount_minor:amount,recipient_name:name,
          routing_number:routing,account_number:account,
          destination_kind:destKind,account_type:'checking',
          note:el('pay-note').value||'',
          idempotency_key:state.payKey})});
      var j=await r.json().catch(function(){return {};});
      el('pay-account').value='';
      var landed=j.destination_credited===true||
        j.external_settled===true||j.settled===true;
      var line=(j.message||j.status||j.error||('HTTP '+r.status));
      if(j.reference)line+=' · '+j.reference;
      sheetStatus(landed?line:line+
        ' — not landed outside until the destination credits it.');
      var terminal=landed||/failed|released|returned|canceled|cancelled/.test(String(j.status||''));
      if(terminal){state.payKey='';state.payFingerprint='';}
      if(r.ok)await loadAll().catch(function(){});
    }catch(err){
      el('pay-account').value='';
      sheetStatus('Send failed: '+err.message);
    }
  };
}
function requestSheet(){
  if(!state.token){pinSheet('');return;}
  openSheet('<h3>Request</h3>'+
    '<label>Amount</label><input id="req-amount" inputmode="decimal" '+
    'value="'+esc(state.amount||'')+'" placeholder="0.00">'+
    '<label>From</label><input id="req-name" value="'+
    esc(state.recipient||'')+'" placeholder="Name">'+
    '<label>Contact</label><input id="req-contact" '+
    'placeholder="Email or handle">'+
    '<label>Note</label><input id="req-note" value="'+
    esc(el('kp-note').value||'')+'" placeholder="Add a note (optional)">'+
    '<div class="sheet-status" id="sheet-status"></div>'+
    '<div class="sheet-row"><button class="btn btn-secondary" '+
    'id="req-cancel">Cancel</button>'+
    '<button class="btn btn-chrome" id="req-send">Request</button></div>');
  el('req-cancel').onclick=closeSheet;
  el('req-send').onclick=async function(){
    var amount=Math.round(parseFloat(el('req-amount').value||'0')*100);
    if(!amount||amount<1){sheetStatus('Enter an amount.');return;}
    sheetStatus('Requesting…');
    try{
      var r=await fetch('/v1/superwoman/blueprint/requests',
        {method:'POST',headers:headers(),
        body:JSON.stringify({superwoman_authorized:true,
          idempotency_key:freshKey(),
          counterparty_name:el('req-name').value.trim(),
          contact:el('req-contact').value.trim(),
          amount_minor:amount,note:el('req-note').value||''})});
      var j=await r.json().catch(function(){return {};});
      sheetStatus(j.message||j.status||j.error||('HTTP '+r.status));
      if(r.ok)await loadAll().catch(function(){});
    }catch(err){sheetStatus('Request failed: '+err.message);}
  };
}
el('pay-btn').onclick=paySheet;
el('req-btn').onclick=requestSheet;
el('open-cash-out').onclick=paySheet;
el('open-add-cash').onclick=function(){
  infoSheet('Add cash','<div class="muted">Direct deposit into '+
    'Welcome to Any and Everything Banking</div>'+
    '<p>'+maskedNumbers(welcomeNumbers())+'</p>');
};
el('row-deposits').onclick=function(){
  infoSheet('Deposits & transfers',
    '<p>Welcome<br><span class="muted">'+
    maskedNumbers(welcomeNumbers())+'</span></p>'+
    '<p>GMM Checking<br><span class="muted">'+
    maskedNumbers(gmmNumbers())+'</span></p>');
};
el('row-limits').onclick=function(){
  infoSheet('Limits','<p class="muted">$1,000,000 per send, '+
    'up to your Welcome balance.</p>');
};
el('row-linked').onclick=function(){
  infoSheet('Linked banks','<p>Welcome '+
    '<span class="muted">'+maskedNumbers(welcomeNumbers())+
    '</span></p>');
};
el('freeze-btn').onclick=function(){
  state.frozen=!state.frozen;renderCard();
};
el('reveal-btn').onclick=function(){
  var slot=cardSlots()[state.theme]||{};
  infoSheet('Cash Card','<p>•••• •••• •••• '+
    esc(slot.card_last4||'••••')+'</p>'+
    '<p class="muted">EXP '+esc(slot.expiry||'••/••')+
    ' · Limit $'+state.limit.toLocaleString('en-US')+'/day</p>');
};
el('limit-btn').onclick=function(){
  openSheet('<h3>Set limit</h3>'+
    '<label>Daily limit</label><input id="limit-input" '+
    'inputmode="numeric" value="'+state.limit+'">'+
    '<div class="sheet-row"><button class="btn btn-secondary" '+
    'id="limit-cancel">Cancel</button>'+
    '<button class="btn btn-chrome" id="limit-save">Save</button></div>');
  el('limit-cancel').onclick=closeSheet;
  el('limit-save').onclick=function(){
    var v=parseInt(el('limit-input').value,10);
    if(v>0)state.limit=v;
    renderCard();closeSheet();
  };
};
function setTheme(i){state.theme=((i%3)+3)%3;renderCard();}
el('cycle-theme-btn').onclick=function(){setTheme(state.theme+1);};
el('card-dots').addEventListener('click',function(e){
  var b=e.target.closest('[data-theme]');
  if(b)setTheme(parseInt(b.getAttribute('data-theme'),10));
});
el('reset-btn').onclick=function(){
  state.amount='';state.recipient='';renderAmount();renderPeople();
  el('kp-note').value='';el('kp-status').textContent='';
  if(state.token)loadAll().catch(function(){});
};
renderAmount();renderCard();renderInvesting();renderActivity();
pinSheet('');
})();
</script>
</body>
</html>`;
}

module.exports = { fiveScreenAppHtml };
