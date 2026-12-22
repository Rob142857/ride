/* eslint-disable */
/* Offline copy and dropped-connection checks (Ride UI batch 2, 22 Dec 2026). Runs the real app-core.js and auth-controller.js with stubs; invented ids only. */
const assert = require('node:assert/strict');
const fs=require('fs'),vm=require('vm'),D=require('path').join(__dirname,'..','public','js')+require('path').sep;
function mk(getUser,seed={}){const data=new Map(Object.entries(seed));const L={};const log=[],toasts=[];let tick=null,noteTick=null;
const win={addEventListener(t,f){(L[t]??=[]).push(f)},removeEventListener(t,f){L[t]=(L[t]||[]).filter(x=>x!==f)},location:{reload(){log.push('RELOAD')}}};
const els={};const ctx={window:win,console,Date,JSON,setInterval:(f,ms)=>{if(ms===1000){noteTick=f;return 2}tick=f;return 1},clearInterval(id){if(id===2)noteTick=null;else if(id===1)tick=null},setTimeout(){},clearTimeout(){},
document:{addEventListener(){},getElementById:i=>els[i]||null,createElement:()=>{const s=new Set();return{classList:{add:x=>s.add(x),remove:x=>s.delete(x),has:x=>s.has(x)},setAttribute(){},appendChild(e){els[e.id]=e}}},body:{appendChild(e){els[e.id]=e}},querySelector:()=>null},
localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)},Storage:{clearTrips(){},setTripOrder(){}},
UI:{gate:false,clearToast(){log.push('CLEAR')},hideAuthGate(){this.gate=false},closeModal(){},showToast(m){toasts.push(m)},isLandingGateVisible:()=>false,showAuthGate(){this.gate=true},switchView(){}},API:{auth:{}}};
vm.createContext(ctx);vm.runInContext(fs.readFileSync(D+'app-core.js','utf8')+';globalThis.App=App;',ctx);vm.runInContext(fs.readFileSync(D+'auth-controller.js','utf8'),ctx);
const A=ctx.App;A.updateUserUI=()=>{};A._clearTripUI=function(){this.currentTrip=null};A.loadTripData=function(t){this.currentTrip=t;this._saveOfflineCopy(t)};
const st={mode:getUser};ctx.API.auth.getUser=async()=>{ // mirrors api.js: dispatches the event before rejecting
 if(st.mode==='net'){A.handleConnectionLost({kind:'network'});throw Object.assign(new Error('x'),{status:0})}
 if(st.mode===null){A.handleAuthExpired();return null} return {id:st.mode}};
return{A,ctx,data,st,els,log,toasts,tick:async()=>tick&&tick(),hasTick:()=>!!tick,note:n=>{for(let i=0;i<n;i++)noteTick&&noteTick()},hasNoteTick:()=>!!noteTick}}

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
s.ctx.document.visibilityState='visible';s.A.isRiding=true;s.note(60);assert.equal(said(),1,'ride screen: not used up');s.A.isRiding=false;s.note(1);assert.equal(said(),0,'goes away');assert.equal(s.hasNoteTick(),false,'timer stopped');
s.A.loadTripData({...big,id:'big3'});s.note(5);s.A.loadTripData({id:'small'});assert.equal(s.hasNoteTick(),false,'a saved trip stops the timer');s.A.loadTripData({...big,id:'big4'});s.note(10);assert.equal(said(),1,'a new note gets its own full time');
s.A._hideOfflineNote();assert.match(fs.readFileSync(D+'app-core.js','utf8'),/_clearTripUI\(\) \{[\s\S]{0,200}_hideOfflineNote\(\);[^\n]*\n\s*this\._noOfflineCopyTold = null;/);
// 14 losing signal: the top bar speaks, not the bottom message; signed out or riding, the bottom message still does; the start-up message gives way to the bar
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'t'});s.A.handleOnlineChange(false);assert.deepEqual(s.toasts,[]);assert.match(s.els.offlineBar.textContent,/^No connection.*map picture may be missing/);
s=mk('a');await s.A.checkAuth();s.A.isRiding=true;s.A.handleOnlineChange(false);assert.deepEqual(s.toasts,['You are offline']);
s=mk(null);await s.A.checkAuth();s.toasts.length=0;s.A.handleOnlineChange(false);assert.deepEqual(s.toasts,['You are offline']);assert.equal(s.els.offlineBar,undefined);
s=mk('net',{[K]:copy('a','t')});await s.A.checkAuth();await s.A._openOfflineCopy();assert.deepEqual(s.log,['CLEAR']);assert.match(s.els.offlineBar.textContent,/read-only.*map picture may be missing/);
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
// 12 offline, the worker serves the newest build of a script, not the older unversioned one; and falls back to that when it is all there is
{const store=new Map();const U=r=>typeof r==='string'?new URL(r,'https://x.test').href:r.url;const cache={put:async(r,v)=>{store.set(U(r),v)},match:async(r,o={})=>{const u=U(r),b=u.split('?')[0];for(const[k,v]of store)if(k===u||(o.ignoreSearch&&k.split('?')[0]===b))return v;}};
let onfetch;let net=true;const W={self:{location:{origin:'https://x.test'},addEventListener:(t,f)=>{if(t==='fetch')onfetch=f},skipWaiting(){},clients:{}},caches:{open:async()=>cache,match:cache.match},setInterval(){},URL,Map,Promise,fetch:async r=>{if(!net)throw new TypeError('offline');return{status:200,body:'new '+U(r),clone(){return this}}}};
vm.runInNewContext(fs.readFileSync(require('path').join(D,'..','sw.js'),'utf8'),W);
const ask=async url=>{let out;const waits=[];onfetch({request:{method:'GET',mode:'no-cors',url},respondWith:p=>{out=p},waitUntil:p=>waits.push(p)});const r=await out;await Promise.all(waits);return r&&r.body};
store.set('https://x.test/js/app-core.js',{body:'old'});await ask('https://x.test/js/app-core.js?v=2');net=false;
assert.equal(await ask('https://x.test/js/app-core.js?v=2'),'new https://x.test/js/app-core.js?v=2');assert.equal(await ask('https://x.test/js/app-core.js?v=3'),'old');}
// 15 a live update keeps the map library for offline, and still finishes when the library's host is down
for(const down of [false,true]){let poll;const held=[],told=[];let build='1';const W={self:{location:{origin:'https://x.test'},addEventListener(){},clients:{matchAll:async()=>[{postMessage:m=>told.push(m.type)}]}},caches:{keys:async()=>['ride-old'],delete:async()=>true,open:async()=>({addAll:async list=>{const urls=list.map(r=>r.url||r);if(down&&urls.some(u=>u.includes('unpkg')))throw new TypeError('down');held.push(...urls)}})},setInterval:f=>{poll=f},URL,Map,Promise,Request:function(u){this.url=u},fetch:async()=>({ok:true,json:async()=>({build})})};
vm.runInNewContext(fs.readFileSync(require('path').join(D,'..','sw.js'),'utf8'),W);await poll();build='2';await poll();
assert.equal(held.some(u=>u.includes('leaflet@1.9.4/dist/leaflet.js')),!down);assert.ok(held.includes('/js/app-core.js'));assert.deepEqual(told,['ride:update']);}
console.log('Offline copy checks passed (15 cases).');
})().catch(e=>{console.error(e);process.exitCode=1;});
