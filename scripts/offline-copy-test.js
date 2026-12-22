/* eslint-disable */
/* Offline copy and dropped-connection checks (Ride UI batch 2, 22 Dec 2026). Runs the real app-core.js and auth-controller.js with stubs; invented ids only. */
const assert = require('node:assert/strict');
const fs=require('fs'),vm=require('vm'),D=require('path').join(__dirname,'..','public','js')+require('path').sep;
function mk(getUser,seed={}){const data=new Map(Object.entries(seed));const L={};const log=[],toasts=[];let tick=null,noteTick=null;const covers=[];
const win={addEventListener(t,f){(L[t]??=[]).push(f)},removeEventListener(t,f){L[t]=(L[t]||[]).filter(x=>x!==f)},location:{reload(){log.push('RELOAD')}}};
const els={};const ctx={window:win,console,Date,JSON,setInterval:(f,ms)=>{if(ms===1000){noteTick=f;return 2}tick=f;return 1},clearInterval(id){if(id===2)noteTick=null;else if(id===1)tick=null},setTimeout(){},clearTimeout(){},
document:{addEventListener(){},getElementById:i=>els[i]||null,createElement:()=>{const s=new Set();return{classList:{add:x=>s.add(x),remove:x=>s.delete(x),has:x=>s.has(x)},setAttribute(){},appendChild(e){els[e.id]=e}}},body:{appendChild(e){els[e.id]=e}},querySelector:()=>null,querySelectorAll:()=>covers},
localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)},Storage:{clearTrips(){},setTripOrder(){}},
UI:{gate:false,clearToast(){log.push('CLEAR')},hideAuthGate(){this.gate=false},closeModal(){},showToast(m){toasts.push(m)},isLandingGateVisible:()=>false,showAuthGate(){this.gate=true},switchView(){}},API:{auth:{}}};
vm.createContext(ctx);vm.runInContext(fs.readFileSync(D+'app-core.js','utf8')+';globalThis.App=App;',ctx);vm.runInContext(fs.readFileSync(D+'auth-controller.js','utf8'),ctx);
const A=ctx.App;A.updateUserUI=()=>{};A._clearTripUI=function(){this.currentTrip=null};A.loadTripData=function(t){this.currentTrip=t;this._saveOfflineCopy(t)};
const st={mode:getUser};ctx.API.auth.getUser=async()=>{ // mirrors api.js: dispatches the event before rejecting
 if(st.mode==='net'){A.handleConnectionLost({kind:'network'});throw Object.assign(new Error('x'),{status:0})}
 if(st.mode===null){A.handleAuthExpired();return null} return {id:st.mode}};
return{A,ctx,data,st,els,log,toasts,covers,tick:async()=>tick&&tick(),hasTick:()=>!!tick,note:n=>{for(let i=0;i<n;i++)noteTick&&noteTick()},hasNoteTick:()=>!!noteTick}}

const copy=(u,t)=>JSON.stringify({userId:u,trip:{id:t}});const K='ride_offline_copy_v1';
(async()=>{let s;
// 1 waking the phone offline while signed in keeps the trip and shows no gate
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'t'});s.st.mode='net';await s.A.checkAuth();
assert.equal(s.ctx.UI.gate,false);assert.equal(s.A._authState,'AUTHENTICATED');assert.equal(s.A.currentTrip.id,'t');
// 2 offline start opens the saved copy read-only, with no gate, even after a failed recheck
s=mk('net',{[K]:copy('a','t')});await s.A.checkAuth();assert.equal(await s.A._openOfflineCopy(),true);assert.equal(s.ctx.UI.gate,false);
await s.tick();assert.equal(s.ctx.UI.gate,false);assert.equal(s.A.ensureEditable(),false);
// 3 server back: the page reloads, it does not stay read-only
s.st.mode='a';await s.tick();assert.deepEqual(s.log.filter(x=>x!=='CLEAR'),['RELOAD']);
// 4 a real expired session while the copy shows: copy removed, trip cleared, gate up
s=mk('net',{[K]:copy('a','t'),ride_last_user_id:'a'});await s.A.checkAuth();await s.A._openOfflineCopy();s.st.mode=null;await s.tick();
assert.equal(s.data.has(K),false);assert.equal(s.A.currentTrip,null);assert.equal(s.ctx.UI.gate,true);assert.equal(s.A._offlineReadOnly,false);
// 5 another user signing in never keeps the first user's copy
s=mk('net',{[K]:copy('a','A-private'),ride_last_user_id:'a'});await s.A.checkAuth();const d=Object.fromEntries(s.data);const b=mk('b',d);await b.A.checkAuth();
assert.equal(b.data.has(K),false);
// 6 a shared view never saves a copy
s=mk('a');await s.A.checkAuth();s.A.isSharedView=true;s.A.loadTripData({id:'someone-elses'});assert.equal(s.data.has(K),false);
// 7 session expiry after a drop hides the bar and stops the timer
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'t'});s.A.handleConnectionLost({kind:'network'});s.st.mode=null;await s.tick();
assert.equal(s.els.offlineBar.classList.has('show'),false);assert.equal(s.hasTick(),false);assert.equal(s.data.has(K),false);
// 8 a trip too big to save leaves no older trip as "last opened"
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'small'});const big={id:'big',x:'y'.repeat(1600000)};s.A.loadTripData(big);s.A.loadTripData(big);assert.equal(s.data.has(K),false);
const said=()=>s.els.offlineNote?.classList.has('show')?1:0;assert.equal(said(),1,'not silent');assert.match(s.els.offlineNote.textContent,/isn't saved for offline/);
s.els.offlineNote.classList.remove('show');s.A.loadTripData(big);assert.equal(said(),0,'said once for a trip');s.A.loadTripData({...big,id:'big2'});assert.equal(said(),1);s.A.loadTripData({id:'small'});assert.equal(said(),0,'gone when a trip is saved');
//   the same when the phone refuses to store it; and no word when it is saved
s=mk('a');await s.A.checkAuth();s.ctx.localStorage.setItem=()=>{throw new Error('QuotaExceededError')};s.A.loadTripData({id:'t'});assert.equal(said(),1);assert.equal(s.data.has(K),false);
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'t'});assert.equal(said(),0);
// 13 the note's ten seconds count only while it can be seen, and it always ends
s=mk('a');await s.A.checkAuth();s.A.loadTripData(big);s.note(10);assert.equal(said(),1,'still up after ten ticks');s.ctx.document.visibilityState='hidden';s.note(60);assert.equal(said(),1,'phone in a pocket: not used up');
s.ctx.document.visibilityState='visible';s.A.isRiding=true;s.note(60);assert.equal(said(),1,'ride screen: not used up');s.A.isRiding=false;s.covers.push({getClientRects:()=>[1]});s.note(60);assert.equal(said(),1,'under a dialog: not used up');s.covers[0]={getClientRects:()=>[]};s.note(1);assert.equal(said(),0,'goes away');assert.equal(s.hasNoteTick(),false,'timer stopped');
s.A.loadTripData({...big,id:'big3'});s.note(5);s.A.loadTripData({id:'small'});assert.equal(s.hasNoteTick(),false,'a saved trip stops the timer');s.A.loadTripData({...big,id:'big4'});s.note(10);assert.equal(said(),1,'a new note gets its own full time');
s.A._hideOfflineNote();assert.match(fs.readFileSync(D+'app-core.js','utf8'),/_clearTripUI\(\) \{[\s\S]{0,200}_hideOfflineNote\(\);[^\n]*\n\s*this\._noOfflineCopyTold = null;/);
// 14 losing signal: the top bar speaks, not the bottom message; signed out or riding, the bottom message still does; the start-up message gives way to the bar
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'t'});s.A.handleOnlineChange(false);assert.deepEqual(s.toasts,[]);assert.match(s.els.offlineBar.textContent,/^No connection.*Map pictures may be missing/);
s=mk('a');await s.A.checkAuth();s.A.isRiding=true;s.A.handleOnlineChange(false);assert.deepEqual(s.toasts,['You are offline']);
s=mk(null);await s.A.checkAuth();s.toasts.length=0;s.A.handleOnlineChange(false);assert.deepEqual(s.toasts,['You are offline']);assert.equal(s.els.offlineBar,undefined);
s=mk('net',{[K]:copy('a','t')});await s.A.checkAuth();await s.A._openOfflineCopy();assert.deepEqual(s.log,['CLEAR']);assert.match(s.els.offlineBar.textContent,/read-only.*Map pictures may be missing/);
// 10 a very long trip (63,000 points, route held three times) is saved, and comes back with every point and turn
const line=[];let la=-34.53859,ln=146.59335;for(let i=0;i<63000;i++){la=+(la+Math.sin(i/50)*0.0007).toFixed(5);ln=+(ln+Math.cos(i/70)*0.0009).toFixed(5);line.push({lng:ln,lat:la})}
const steps=[{index:0,text:'Go'},{index:62999,text:'Arrive'}],alt={coordinates:line,steps,distance:4741000,duration:223200},long={id:'long',name:'Long',waypoints:[{lat:1,lng:2}],route:alt,alternativeRoutes:[alt],alternative_routes:[alt],activeRouteIndex:0};
const whole=JSON.stringify(long);s=mk('a');await s.A.checkAuth();s.A.loadTripData(long);assert.ok(s.data.get(K)?.length<1500000,'saved and small');assert.equal(JSON.stringify(long),whole,'the open trip is not changed by saving it');
s=mk('net',{[K]:s.data.get(K)});await s.A.checkAuth();assert.equal(await s.A._openOfflineCopy(),true);
const back=JSON.parse(JSON.stringify(s.A.currentTrip.route));assert.deepEqual(back.coordinates.map(p=>[p.lng,p.lat]),line.map(p=>[p.lng,p.lat]));assert.deepEqual(back.steps,steps);assert.equal(back.distance,4741000);assert.equal('packed' in back,false);
//    also after a recalculation or a ride, when the page holds the routes again in working fields
const busy={...long,route:{...alt,_allAlternatives:[alt,alt],_cumulative:line.map((_,i)=>i),_total:1,_selectedIndex:0},alternatives:[alt],_allAlternatives:[alt]};s=mk('a');await s.A.checkAuth();s.A.loadTripData(busy);
assert.ok(s.data.get(K)?.length<1500000,'saved after a route change');assert.ok(busy._allAlternatives&&busy.route._cumulative,'working fields stay on the open trip');
// 11 no main route: the chosen alternative is the one kept; odd points (arrays, heights) are kept as they are
s=mk('a');await s.A.checkAuth();const odd={coordinates:[[1,2],{lat:1,lng:2,ele:5}]};s.A.loadTripData({id:'t',route:null,alternativeRoutes:[alt,odd],activeRouteIndex:1});
s=mk('net',{[K]:s.data.get(K)});await s.A.checkAuth();await s.A._openOfflineCopy();assert.deepEqual(JSON.parse(JSON.stringify(s.A.currentTrip.route)),odd);
// 9 the gate itself refuses to cover the copy, whoever calls it (closeModal of the login box calls it directly)
const uiSrc=fs.readFileSync(D+'ui.js','utf8');assert.match(uiSrc,/showAuthGate\(statusText = 'Signed out'\) \{\s*\/\/[^\n]*\n\s*if \(window\.App\?\._offlineReadOnly\) return;/);
// 12, 15 the worker, with a cache store that really stores and really deletes
function worker({caches=new Map(),site}){const abs=r=>new URL(typeof r==='string'?r:r.url,'https://x.test').href,bare=u=>u.split('?')[0],on={},told=[];let poll;
const find=(c,r,o={})=>{const u=abs(r);for(const[k,v]of c)if(k===u||(o.ignoreSearch&&bare(k)===bare(u)))return v.clone()};
const store={keys:async()=>[...caches.keys()],has:async n=>caches.has(n),delete:async n=>caches.delete(n),
 match:async(r,o={})=>{for(const[n,c]of caches)if(!o.cacheName||o.cacheName===n){const f=find(c,r,o);if(f)return f}},
 open:async n=>{if(!caches.has(n))caches.set(n,new Map());const c=caches.get(n);return{keys:async()=>[...c.keys()].map(url=>({url})),match:async(r,o)=>find(c,r,o),delete:async r=>c.delete(abs(r)),put:async(r,v)=>{c.set(abs(r),v)}}}};
const W={self:{location:{origin:'https://x.test'},addEventListener:(t,f)=>{on[t]=f},skipWaiting(){},clients:{claim:async()=>{},matchAll:async()=>[{postMessage:m=>told.push(m.build)}]}},caches:store,setInterval:f=>{poll=f},setTimeout,URL,Map,Set,Date,Promise,Response,Headers,Request:function(u){this.url=u},
fetch:async r=>{const u=abs(r);if(u.endsWith('/api/_build')){if(site.down)throw new TypeError('offline');return Response.json({build:site.build})}
 if(u.startsWith('https://unpkg.com')){if(site.down||site.libraryDown)throw new TypeError('down');return new Response('library',{headers:{'content-type':'text/javascript'}})}
 if(--site.left<0)site.down=true;if(site.down)throw new TypeError('offline');const page=/test\/(index\.html)?$/.test(u);
 return new Response(page?`<script src="js/a.js?v=${site.build}"></script>`:`${bare(u)} ${site.build}`,{headers:{'content-type':page?'text/html; charset=utf-8':'text/plain'}})}};
vm.runInNewContext(fs.readFileSync(require('path').join(D,'..','sw.js'),'utf8'),W);
const run=async(t,e={})=>{const waits=[];let out;on[t]({...e,waitUntil:p=>waits.push(p),respondWith:p=>{out=p}});const r=await out;await Promise.all(waits);return r&&(r.type==='error'?'error':await r.text())};
return{caches,told,poll:()=>poll(),install:()=>run('install'),activate:()=>run('activate'),ask:(url,mode='no-cors')=>run('fetch',{request:{method:'GET',mode,url:abs(url)}})}}
const fresh=()=>({build:'1',left:Infinity,down:false,libraryDown:false}),LIB='https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const setsOf=w=>[...w.caches.keys()].filter(n=>/-set-/.test(n)),later=()=>new Promise(r=>{setTimeout(r,2)});
{// 12 no signal: a page gets scripts of its own build or none; a cache from before version 20 still serves what it has
let site=fresh(),w=worker({site});await w.install();await w.activate();site.build='2';assert.match(await w.ask('/js/app-core.js?v=2'),/ 2$/);site.down=true;
assert.match(await w.ask('/js/app-core.js?v=1'),/ 1$/);assert.match(await w.ask('/js/app-core.js?v=2'),/ 2$/,'an exact copy is kept');assert.equal(await w.ask('/js/map.js?v=3'),'error','never another build');assert.match(await w.ask('/?openTrip=t','navigate'),/v=1/);
const old=new Map([['ride-v19',new Map([['https://x.test/js/app-core.js',new Response('old')],['https://x.test/index.html',new Response('old page')]])]]);site=fresh();site.down=true;w=worker({caches:old,site});
assert.equal(await w.ask('/js/app-core.js?v=9'),'old');assert.equal(await w.ask('/?openTrip=t','navigate'),'old page');}
{// 15 an update is all or nothing: cut anywhere, the old app stays whole and the next try finishes
for(const left of [0,1,10,46,47]){const site=fresh(),w=worker({site});await w.install();await w.activate();const[first]=setsOf(w);const size=w.caches.get(first).size;await later();Object.assign(site,{build:'2',left});await w.poll();
if(site.down){assert.deepEqual(setsOf(w),[first],'cut at '+left);assert.equal(w.caches.get(first).size,size);assert.match(await w.ask('/js/map.js?v=1'),/ 1$/);assert.equal(await w.ask(LIB),'library');assert.deepEqual(w.told,[]);}
Object.assign(site,{down:false,left:Infinity});await w.poll();assert.equal(setsOf(w).length,1);site.down=true;assert.match(await w.ask('/js/map.js?v=2'),/ 2$/);assert.match(await w.ask('/','navigate'),/v=2/);assert.deepEqual(w.told,['2']);}
//    the library's host down: the copy in hand is used; without one the old app stays; a missing one is stored on the next request
let site=fresh(),w=worker({site});await w.install();await w.activate();await later();Object.assign(site,{build:'2',libraryDown:true});await w.poll();assert.deepEqual(w.told,['2']);assert.equal(await w.ask(LIB),'library');
for(const c of w.caches.values())c.delete(LIB);await later();site.build='3';await w.poll();assert.deepEqual(w.told,['2']);site.libraryDown=false;await w.ask(LIB);site.libraryDown=true;assert.equal(await w.ask(LIB),'library');
//    the new set removed during install, no signal to fetch it again: version 19 stays; a newer version's cache is never removed
site=fresh();const v19=new Map([['https://x.test/index.html',new Response('old page')]]);w=worker({caches:new Map([['ride-v19',v19],['ride-v99-set-1',new Map()]]),site});await w.install();for(const n of setsOf(w))if(!n.includes('v99'))w.caches.delete(n);
site.down=true;await w.activate();assert.equal(await w.ask('/','navigate'),'old page');site.down=false;await w.poll();assert.equal(w.caches.has('ride-v19'),false);assert.equal(w.caches.has('ride-v99-set-1'),true);}
console.log('Offline copy checks passed (15 cases).');
})().catch(e=>{console.error(e);process.exitCode=1;});
