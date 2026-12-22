/* eslint-disable */
/* Offline copy and dropped-connection checks (Ride UI batch 2, 22 Dec 2026). Runs the real app-core.js and auth-controller.js with stubs; invented ids only. */
const assert = require('node:assert/strict');
const fs=require('fs'),vm=require('vm'),D=require('path').join(__dirname,'..','public','js')+require('path').sep;
function mk(getUser,seed={}){const data=new Map(Object.entries(seed));const L={};const log=[];let tick=null;
const win={addEventListener(t,f){(L[t]??=[]).push(f)},removeEventListener(t,f){L[t]=(L[t]||[]).filter(x=>x!==f)},location:{reload(){log.push('RELOAD')}}};
const els={};const ctx={window:win,console,Date,JSON,setInterval:f=>{tick=f;return 1},clearInterval(){tick=null},setTimeout(){},clearTimeout(){},
document:{addEventListener(){},getElementById:i=>els[i]||null,createElement:()=>{const s=new Set();return{classList:{add:x=>s.add(x),remove:x=>s.delete(x),has:x=>s.has(x)},setAttribute(){}}},body:{appendChild(e){els[e.id]=e}},querySelector:()=>null},
localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)},Storage:{clearTrips(){},setTripOrder(){}},
UI:{gate:false,hideAuthGate(){this.gate=false},closeModal(){},showToast(){},isLandingGateVisible:()=>false,showAuthGate(){this.gate=true},switchView(){}},API:{auth:{}}};
vm.createContext(ctx);vm.runInContext(fs.readFileSync(D+'app-core.js','utf8')+';globalThis.App=App;',ctx);vm.runInContext(fs.readFileSync(D+'auth-controller.js','utf8'),ctx);
const A=ctx.App;A.updateUserUI=()=>{};A._clearTripUI=function(){this.currentTrip=null};A.loadTripData=function(t){this.currentTrip=t;this._saveOfflineCopy(t)};
const st={mode:getUser};ctx.API.auth.getUser=async()=>{ // mirrors api.js: dispatches the event before rejecting
 if(st.mode==='net'){A.handleConnectionLost({kind:'network'});throw Object.assign(new Error('x'),{status:0})}
 if(st.mode===null){A.handleAuthExpired();return null} return {id:st.mode}};
return{A,ctx,data,st,els,log,tick:async()=>tick&&tick(),hasTick:()=>!!tick}}

const copy=(u,t)=>JSON.stringify({userId:u,trip:{id:t}});const K='ride_offline_copy_v1';
(async()=>{let s;
// 1 waking the phone offline while signed in keeps the trip and shows no gate
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'t'});s.st.mode='net';await s.A.checkAuth();
assert.equal(s.ctx.UI.gate,false);assert.equal(s.A._authState,'AUTHENTICATED');assert.equal(s.A.currentTrip.id,'t');
// 2 offline start opens the saved copy read-only, with no gate, even after a failed recheck
s=mk('net',{[K]:copy('a','t')});await s.A.checkAuth();assert.equal(await s.A._openOfflineCopy(),true);assert.equal(s.ctx.UI.gate,false);
await s.tick();assert.equal(s.ctx.UI.gate,false);assert.equal(s.A.ensureEditable(),false);
// 3 server back: the page reloads, it does not stay read-only
s.st.mode='a';await s.tick();assert.deepEqual(s.log,['RELOAD']);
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
s=mk('a');await s.A.checkAuth();s.A.loadTripData({id:'small'});s.A.loadTripData({id:'big',x:'y'.repeat(1600000)});assert.equal(s.data.has(K),false);
// 10 a very long trip (63,000 points, route held three times) is saved, and comes back with every point and turn
const line=[];let la=-34.53859,ln=146.59335;for(let i=0;i<63000;i++){la=+(la+Math.sin(i/50)*0.0007).toFixed(5);ln=+(ln+Math.cos(i/70)*0.0009).toFixed(5);line.push({lng:ln,lat:la})}
const steps=[{index:0,text:'Go'},{index:62999,text:'Arrive'}],alt={coordinates:line,steps,distance:4741000,duration:223200},long={id:'long',name:'Long',waypoints:[{lat:1,lng:2}],route:alt,alternativeRoutes:[alt],alternative_routes:[alt],activeRouteIndex:0};
const whole=JSON.stringify(long);s=mk('a');await s.A.checkAuth();s.A.loadTripData(long);assert.ok(s.data.get(K)?.length<1500000,'saved and small');assert.equal(JSON.stringify(long),whole,'the open trip is not changed by saving it');
s=mk('net',{[K]:s.data.get(K)});await s.A.checkAuth();assert.equal(await s.A._openOfflineCopy(),true);
const back=JSON.parse(JSON.stringify(s.A.currentTrip.route));assert.deepEqual(back.coordinates.map(p=>[p.lng,p.lat]),line.map(p=>[p.lng,p.lat]));assert.deepEqual(back.steps,steps);assert.equal(back.distance,4741000);assert.equal('packed' in back,false);
// 11 no main route: the chosen alternative is the one kept; odd points (arrays, heights) are kept as they are
s=mk('a');await s.A.checkAuth();const odd={coordinates:[[1,2],{lat:1,lng:2,ele:5}]};s.A.loadTripData({id:'t',route:null,alternativeRoutes:[alt,odd],activeRouteIndex:1});
s=mk('net',{[K]:s.data.get(K)});await s.A.checkAuth();await s.A._openOfflineCopy();assert.deepEqual(JSON.parse(JSON.stringify(s.A.currentTrip.route)),odd);
// 9 the gate itself refuses to cover the copy, whoever calls it (closeModal of the login box calls it directly)
const uiSrc=fs.readFileSync(D+'ui.js','utf8');assert.match(uiSrc,/showAuthGate\(statusText = 'Signed out'\) \{\s*\/\/[^\n]*\n\s*if \(window\.App\?\._offlineReadOnly\) return;/);
console.log('Offline copy checks passed (11 cases).');
})().catch(e=>{console.error(e);process.exitCode=1;});
