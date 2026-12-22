import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreGroup } from './scoring.mjs';
import { __test } from './tuner-core.mjs';
const cfg={minWeight:8,maxRatio:3,restingWeight:4,gamma:.6,priorSamples:4,balanceScale:.35,balanceMinFactor:.6,balanceMaxFactor:1.4,lowBalanceUsd:1,warmupSuccesses:3,warmupMaxRatio:2,exponents:{quality:1,balance:1,price:1},metrics:{minSamples:5,weights:{ttft:0,firstText:0,duration:0,endToEnd:0,speed:0}},health:{minSamples:5,minSuccessRate:.75,failureStreak:3},feedback:{enabled:false,minSamples:40,strength:.3},expiring:{minUsd:.3,boostHours:24,boost:2},secondaryMax:1.25};
const good={n:100,ok:100,calls:100,okCount:100,samples:[],failures:0};
const empty={n:0,ok:0,calls:0,okCount:0,samples:[],failures:0};
const bad={...good,ok:0,okCount:0,failures:5};
function run({stats={poor:good,rich:good,new:empty},balance={poor:2,rich:100},credits={},rates={},unavailable=[],options={},shares={eligible:true,total:0,counts:new Map()}}={}){
 const group={members:Object.keys(stats).map(p=>p+'/model'),unavailable:new Set(unavailable.map(p=>p+'/model'))};
 const c={...cfg,...options,feedback:{...cfg.feedback,...options.feedback}};
 return scoreGroup(group,{usage:new Map(Object.entries(stats).map(([p,s])=>[p+'/model',s])),balances:new Map(Object.entries(balance)),credits:new Map(Object.entries(credits)),rates:new Map(Object.entries(rates)),expiring:[],cfg:c,shares});
}
const by=(rows,p)=>rows.find(r=>r.pid===p);
test('healthy rich site receives more weight than healthy poor site',()=>{
 const r=run();assert.ok(by(r,'rich').weight>by(r,'poor').weight);assert.equal(by(r,'rich').weight,24);
});
test('unobserved site receives minimum exploration rather than failed-site weight',()=>{
 const r=run();assert.equal(by(r,'new').weight,8);assert.equal(by(r,'new').resting,true);
});
test('low balance caps healthy site at minimum',()=>{
 const r=run({balance:{poor:.5,rich:100}});assert.equal(by(r,'poor').weight,8);assert.equal(by(r,'poor').lowBalance,true);
});
test('low balance never promotes an all-failed site',()=>{
 const r=run({stats:{poor:bad,rich:good},balance:{poor:.5,rich:100}});assert.equal(by(r,'poor').weight,4);assert.equal(by(r,'poor').resting,true);
});
test('low balance never promotes a failing streak',()=>{
 const r=run({stats:{poor:{...good,ok:97,okCount:97,failures:3},rich:good},balance:{poor:.5,rich:100}});assert.equal(by(r,'poor').weight,4);assert.equal(by(r,'poor').degraded,true);
});
test('unavailable site remains weight one even with rich balance',()=>{
 const r=run({unavailable:['rich']});assert.equal(by(r,'rich').weight,1);
});
test('one successful observation is capped during warmup',()=>{
 const r=run({stats:{poor:{...good,n:1,ok:1,calls:1,okCount:1},rich:good}});assert.ok(by(r,'poor').weight<=16);
});
test('feedback cannot lift warmup site above the evidence cap',()=>{
 const r=run({stats:{poor:{...good,n:1,ok:1,calls:1,okCount:1},rich:good},options:{feedback:{enabled:true}},shares:{eligible:true,total:60,counts:new Map([['poor/model',1],['rich/model',59]])}});assert.ok(by(r,'poor').weight<=16,`warmup got ${by(r,'poor').weight}`);
});
test('unavailable balance does not alter healthy balance reference',()=>{
 const a=run({stats:{poor:good,rich:good},balance:{poor:10,rich:100}});
 const b=run({stats:{poor:good,rich:good,offline:good},balance:{poor:10,rich:100,offline:1e12},unavailable:['offline']});
 assert.equal(by(a,'poor').balFactor,by(b,'poor').balFactor);assert.equal(by(a,'rich').balFactor,by(b,'rich').balFactor);
});
test('failed balance does not alter healthy balance reference',()=>{
 const a=run({stats:{poor:good,rich:good},balance:{poor:10,rich:100}});
 const b=run({stats:{poor:good,rich:good,broken:bad},balance:{poor:10,rich:100,broken:1e12}});
 assert.equal(by(a,'poor').balFactor,by(b,'poor').balFactor);assert.equal(by(a,'rich').balFactor,by(b,'rich').balFactor);
});
test('credits runway below the floor caps a healthy site at minimum weight',()=>{
 const credits={poor:{remaining:100,burnPerDay:200,runwayDays:.5},rich:{remaining:1000,burnPerDay:10,runwayDays:100}};
 const r=run({stats:{poor:good,rich:good},balance:{},credits});
 assert.equal(by(r,'poor').lowBalance,true);
 assert.equal(by(r,'poor').weight,8);
 assert.equal(by(r,'rich').lowBalance,false);
 assert.ok(by(r,'rich').weight>by(r,'poor').weight);
 assert.equal(by(r,'poor').creditRemaining,100);
 assert.equal(by(r,'poor').creditRunwayDays,.5);
});
test('credits under the explicit floor are low balance even with no burn',()=>{
 const r=run({stats:{poor:good,rich:good},balance:{},credits:{poor:{remaining:0,burnPerDay:0,runwayDays:Infinity},rich:{remaining:500,burnPerDay:0,runwayDays:Infinity}}});
 assert.equal(by(r,'poor').lowBalance,true);
 assert.equal(by(r,'poor').weight,8);
});
test('unknown credits stay neutral and never look low',()=>{
 const r=run({stats:{poor:good,rich:good},balance:{}});
 for(const x of r){assert.equal(x.balFactor,1);assert.equal(x.lowBalance,false);assert.equal(x.creditRemaining,null);}
});
test('credits low checks both ledgers without comparing them',()=>{
 const withUsd=run({stats:{poor:good,rich:good},balance:{poor:5,rich:100},credits:{poor:{remaining:1,burnPerDay:10,runwayDays:.1},rich:{remaining:1000,burnPerDay:1,runwayDays:1000}}});
 assert.equal(by(withUsd,'poor').balFactor<by(withUsd,'rich').balFactor,true);
 assert.equal(by(withUsd,'poor').lowBalance,true);
 // With no USD anywhere, the same runway signal still caps the poor site.
 const creditsOnly=run({stats:{poor:good,rich:good},balance:{},credits:{poor:{remaining:1,burnPerDay:10,runwayDays:.1},rich:{remaining:1000,burnPerDay:1,runwayDays:1000}}});
 assert.equal(by(creditsOnly,'poor').lowBalance,true);
 assert.ok(by(creditsOnly,'poor').balFactor<by(creditsOnly,'rich').balFactor);
});
test('manual rate reduces weight for an expensive plugin provider',()=>{
 const a=run({stats:{poor:good,rich:good},balance:{poor:50,rich:100},rates:{poor:1,rich:1}});
 const b=run({stats:{poor:good,rich:good},balance:{poor:50,rich:100},rates:{poor:10,rich:1}});
 assert.ok(by(b,'poor').weight<by(a,'poor').weight,`manual rate weight ${by(b,'poor').weight} vs ${by(a,'poor').weight}`);
});
test('parseCreditBalance reads Total credits and ignores stale snapshots',()=>{
 const now=Date.now();
 const at=new Date(now-60000).toISOString();
 const entry={readAt:at,quota:{provider:'workbuddy',windows:[
  {name:'Credits',unit:'credits',limit:500,amount:500},
  {name:'Extra credits',unit:'credits',limit:920,amount:528.74},
  {name:'Total credits',unit:'credits',limit:1420,amount:1028.74},
 ]}};
 assert.equal(__test.parseCreditBalance(entry,now),391.26);
 assert.equal(__test.parseCreditBalance(entry,now+2*3600_000),null);
 const usdNamed={readAt:at,quota:{provider:'x',windows:[{name:'Credits',unit:'usd',limit:10,amount:9}]}};
 assert.equal(__test.parseCreditBalance(usdNamed,now),null);
});
test('all unknown balances yield finite neutral financial factors',()=>{
 const r=run({balance:{}});for(const x of r){assert.equal(x.balFactor,1);assert.ok(Number.isFinite(x.weight));}
});
test('all empty members get equal bounded exploration',()=>{
 const r=run({stats:{poor:empty,rich:empty,new:empty},balance:{}});assert.deepEqual(r.map(x=>x.weight),[8,8,8]);
});
test('all failed members remain bounded failure weights',()=>{
 const r=run({stats:{poor:bad,rich:bad,new:bad},balance:{}});assert.deepEqual(r.map(x=>x.weight),[4,4,4]);
});
test('feedback ignores failed-member attempts in denominator',()=>{
 const base={stats:{poor:good,rich:good,broken:bad},balance:{},options:{feedback:{enabled:true}}};
 const counts=new Map([['poor/model',30],['rich/model',30]]);
 const a=run({...base,shares:{eligible:true,total:60,counts}});
 const b=run({...base,shares:{eligible:true,total:600,counts:new Map([...counts,['broken/model',540]])}});
 assert.deepEqual(a.map(x=>x.weight),b.map(x=>x.weight));
});
test('a stale failure burst no longer holds a healthy-rate site at probe weight',()=>{
 const now=Date.now();
 const r=run({stats:{poor:{...good,n:52,ok:41,calls:94,okCount:75,failures:11,successStreak:0,lastFailureAt:now-14*3600_000},rich:good}});
 assert.equal(by(r,'poor').degraded,false);
 assert.ok(by(r,'poor').weight>=8,`weight ${by(r,'poor').weight}`);
});
test('a recent failure burst still degrades',()=>{
 const now=Date.now();
 const r=run({stats:{poor:{...good,n:52,ok:41,calls:94,okCount:75,failures:3,successStreak:0,lastFailureAt:now-60_000},rich:good}});
 assert.equal(by(r,'poor').degraded,true);
 assert.equal(by(r,'poor').weight,4);
});
test('a low windowed rate stays degraded even after the streak is stale',()=>{
 const now=Date.now();
 const r=run({stats:{poor:{...good,n:6,ok:2,calls:11,okCount:4,failures:0,successStreak:0,lastFailureAt:now-22*3600_000},rich:good}});
 assert.equal(by(r,'poor').degraded,true);
 assert.equal(by(r,'poor').weight,4);
});
test('consecutive successes clear degradation without waiting for the window',()=>{
 const now=Date.now();
 const r=run({stats:{poor:{...good,n:6,ok:2,calls:11,okCount:4,failures:0,successStreak:3,lastFailureAt:now-22*3600_000},rich:good}});
 assert.equal(by(r,'poor').degraded,false);
 assert.ok(!by(r,'poor').resting);
 assert.ok(by(r,'poor').weight>=8,`weight ${by(r,'poor').weight}`);
});
test('a degraded probe weight climbs with each consecutive success',()=>{
 const now=Date.now();
 const mk=(s)=>({...good,n:6,ok:2,calls:11,okCount:4,failures:0,successStreak:s,lastFailureAt:now-22*3600_000});
 const w=(s)=>by(run({stats:{poor:mk(s),rich:good}}),'poor').weight;
 assert.equal(w(0),4);
 assert.ok(w(1)>w(0),`w1 ${w(1)}`);
 assert.ok(w(2)>w(1),`w2 ${w(2)}`);
 assert.ok(w(2)<8,`w2 ${w(2)}`);
});
test('usageStats tracks the trailing success streak and the last failure time',()=>{
 const t=(m)=>new Date(Date.now()-m*60000).toISOString();
 const rows=[
  {t:t(30),provider:'a',model:'m',status:502},
  {t:t(20),provider:'a',model:'m',status:200},
  {t:t(10),provider:'a',model:'m',status:200},
  {t:t(5),provider:'a',model:'m',status:403},
  {t:t(1),provider:'a',model:'m',status:200},
 ];
 const st=__test.usageStats(rows,{ids:new Set(['a']),alias:new Map()},24).get('a/m');
 assert.equal(st.successStreak,1);
 assert.equal(st.failures,0);
 assert.ok(st.lastFailureAt>0);
});
test('a group that suddenly lost a weighted member is held back one round',()=>{
 const g=__test.shrinkGuard({'a/m':8,'b/m':8},['a/m'],null);
 assert.equal(g.skip,true);
 assert.equal(g.watch,'b/m');
 const again=__test.shrinkGuard({'a/m':8,'b/m':8},['a/m'],g.watch);
 assert.equal(again.skip,false);
 assert.equal(again.watch,null);
});
test('a group whose members are all present is not held back',()=>{
 const g=__test.shrinkGuard({'a/m':8},['a/m','b/m'],null);
 assert.equal(g.skip,false);
 assert.equal(g.watch,null);
});
