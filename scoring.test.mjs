import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreGroup } from './scoring.mjs';
import { __test } from './tuner-core.mjs';
const cfg={minWeight:8,maxRatio:3,restingWeight:4,gamma:.6,priorSamples:4,balanceScale:.35,balanceMinFactor:.6,balanceMaxFactor:1.4,lowBalanceUsd:1,warmupSuccesses:3,warmupMaxRatio:2,exponents:{quality:1,balance:1,price:1},metrics:{minSamples:5,weights:{ttft:0,firstText:0,duration:0,endToEnd:0,speed:0}},health:{minSamples:5,minSuccessRate:.75,failureStreak:3},feedback:{enabled:false,minSamples:40,strength:.3},exploration:{enabled:false,minShare:.1,minChoices:3},expiring:{minUsd:.3,boostHours:24,hardHours:2,priorityShare:0,boost:2},secondaryMax:1.25};
const good={n:100,ok:100,calls:100,okCount:100,samples:[],failures:0};
const empty={n:0,ok:0,calls:0,okCount:0,samples:[],failures:0};
const bad={...good,ok:0,okCount:0,failures:5};
function run({stats={poor:good,rich:good,new:empty},balance={poor:2,rich:100},credits={},rates={},unavailable=[],expiring=[],options={},shares={eligible:true,total:0,counts:new Map()}}={}){
 const group={members:Object.keys(stats).map(p=>p+'/model'),unavailable:new Set(unavailable.map(p=>p+'/model'))};
 const c={...cfg,...options,feedback:{...cfg.feedback,...options.feedback},expiring:{...cfg.expiring,...options.expiring},exploration:{...cfg.exploration,...options.exploration}};
 return scoreGroup(group,{usage:new Map(Object.entries(stats).map(([p,s])=>[p+'/model',s])),balances:new Map(Object.entries(balance)),credits:new Map(Object.entries(credits)),rates:new Map(Object.entries(rates)),expiring,cfg:c,shares});
}
const by=(rows,p)=>rows.find(r=>r.pid===p);
test('healthy rich site receives more weight than healthy poor site',()=>{
 const r=run();assert.ok(by(r,'rich').weight>by(r,'poor').weight);assert.equal(by(r,'rich').weight,24);
});
test('unobserved site receives probeWeight exploration rather than failed-site weight',()=>{
 const r=run();assert.equal(by(r,'new').weight,2);assert.equal(by(r,'new').state,'probing');assert.equal(by(r,'new').resting,true);
});
test('a new member receives a natural exploration share without violating the healthy floor',()=>{
 const r=run({options:{exploration:{enabled:true,minShare:.1,minChoices:3}}});
 const total=r.reduce((sum,x)=>sum+x.weight,0);
 assert.equal(by(r,'new').weight,2);
 assert.ok(by(r,'new').weight/total>=.1);
 assert.ok(by(r,'poor').weight>=8);
 assert.ok(by(r,'rich').weight>=8);
 assert.ok(by(r,'rich').weight<=24);
});
test('healthy near-expiry quota gets a bounded share while unhealthy quota is not promoted',()=>{
 const now=Date.now();
 const expiring=[{providerId:'exp',usd:1,available:1,stopUsd:.02,costKnown:true,expiresAt:now+3600000}];
 const stats={exp:good,a:good,b:good,c:good,d:good};
 const rows=run({stats,balance:{},expiring,options:{expiring:{priorityShare:.3}},});
 const byPid=Object.fromEntries(rows.map(r=>[r.pid,r]));
 const total=rows.reduce((sum,r)=>sum+r.weight,0);
 assert.equal(byPid.exp.expiringPriority,true);
 assert.ok(byPid.exp.weight/total>=.3);
 for(const p of ['a','b','c','d']) assert.ok(byPid[p].weight>=8);
 const failing=run({stats:{...stats,exp:bad},balance:{},expiring,options:{expiring:{priorityShare:.3}}});
 const badRow=by(failing,'exp');
 assert.equal(badRow.state,'degraded');
 assert.equal(badRow.expiringPriority,false);
 assert.equal(badRow.weight,4);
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
test('the default failure streak degrades after two fresh independent failures, but not one',()=>{
 const now=Date.now();
 const cfg=__test.withDefaults({});
 const make=(n)=>({n:0,ok:0,calls:n,okCount:0,failures:n,successStreak:0,lastFailureAt:now,
  events:Array.from({length:n},(_,i)=>({t:now-(n-i)*1000,ok:false}))});
 const score=stats=>scoreGroup({members:['poor/model','rich/model'],unavailable:new Set()},{
  usage:new Map([['poor/model',stats],['rich/model',good]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],cfg,now,
 });
 assert.notEqual(by(score(make(1)),'poor').state,'degraded');
 assert.equal(by(score(make(2)),'poor').state,'degraded');
});

test('fresh consecutive failures degrade a new site before the normal sample floor',()=>{
 const now=Date.now();
 const failing={n:3,ok:0,calls:3,okCount:0,failures:3,successStreak:0,lastFailureAt:now,events:[
  {t:now-2000,ok:false},{t:now-1000,ok:false},{t:now,ok:false},
 ]};
 const r=scoreGroup({members:['poor/model','rich/model'],unavailable:new Set()},{
  usage:new Map([['poor/model',failing],['rich/model',good]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],cfg:{...cfg,health:{...cfg.health,minSuccessRate:0}},now,
 });
 assert.equal(by(r,'poor').state,'degraded');
 assert.equal(by(r,'poor').weight,1);
 assert.equal(by(r,'poor').reason,'degraded:health');
});
test('early degraded failure needs the configured success streak before leaving probe weight',()=>{
 const now=Date.now();
 const make=(streak, results)=>({n:results.length,ok:results.filter(x=>x).length,calls:results.length,okCount:results.filter(x=>x).length,
  failures:results.filter(x=>!x).length,successStreak:streak,lastFailureAt:now,
  events:results.map((ok,index)=>({t:now-(results.length-index)*1000,ok}))});
 const poor=good;
 const r1=scoreGroup({members:['poor/model','rich/model'],unavailable:new Set()},{
  usage:new Map([['poor/model',make(1,[false,false,false,true])],['rich/model',poor]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],cfg:{...cfg,health:{...cfg.health,minSuccessRate:0}},now,
 });
 assert.equal(by(r1,'poor').state,'recovering');
 assert.ok(by(r1,'poor').weight < 8);
 const r3=scoreGroup({members:['poor/model','rich/model'],unavailable:new Set()},{
  usage:new Map([['poor/model',make(3,[false,false,false,true,true,true])],['rich/model',poor]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],cfg:{...cfg,health:{...cfg.health,minSuccessRate:0}},now,
 });
 assert.equal(by(r3,'poor').state,'healthy');
 assert.ok(by(r3,'poor').weight>=8);
 const loneFailure=make(1,[false,true]);
 const isolated=scoreGroup({members:['poor/model','rich/model'],unavailable:new Set()},{
  usage:new Map([['poor/model',loneFailure],['rich/model',poor]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],
  cfg:{...cfg,warmupSuccesses:1,health:{...cfg.health,minSamples:8,minSuccessRate:0}},now,
 });
 assert.equal(by(isolated,'poor').state,'healthy');
});
test('invalid failure streak values use the safe default threshold',()=>{
 const now=Date.now();
 const oneFailure={n:1,ok:0,calls:1,okCount:0,failures:1,successStreak:0,lastFailureAt:now,events:[{t:now,ok:false}]};
 for (const invalid of [null,'',false,0]) {
  assert.equal(__test.withDefaults({health:{failureStreak:invalid}}).health.failureStreak,2);
  const rows=scoreGroup({members:['poor/model','rich/model'],unavailable:new Set()},{
   usage:new Map([['poor/model',oneFailure],['rich/model',good]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],
   cfg:{...cfg,warmupSuccesses:1,health:{...cfg.health,failureStreak:invalid,minSamples:8,minSuccessRate:0}},now,
  });
  assert.notEqual(by(rows,'poor').state,'degraded',`invalid value ${String(invalid)} lowered failure threshold`);
 }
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
 const r=run({stats:{poor:empty,rich:empty,new:empty},balance:{}});assert.deepEqual(r.map(x=>x.weight),[2,2,2]);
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
 assert.equal(by(r,'poor').weight,1);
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
test('a group stays guarded across transient member gaps and releases only after a confirmed deletion',()=>{
 const prev={'a/m':8,'b/m':8};
 const appliedAt=new Date(Date.now()-10000).toISOString();
 const noDeletion=__test.shrinkGuard(prev,['a/m'],null,new Map(),new Set(['a','b']),appliedAt);
 assert.equal(noDeletion.skip,true);
 assert.equal(noDeletion.watch,'b/m');
 const stillMissing=__test.shrinkGuard(prev,['a/m'],noDeletion.watch,new Map(),new Set(['a','b']),appliedAt);
 assert.equal(stillMissing.skip,true);
 assert.equal(stillMissing.watch,'b/m');
 const staleTombstone=new Map([['b',new Date(Date.parse(appliedAt)-1000).toISOString()]]);
 assert.equal(__test.shrinkGuard(prev,['a/m'],stillMissing.watch,staleTombstone,new Set(['a']),appliedAt).skip,true);
 const confirmedDeletion=new Map([['b',new Date().toISOString()]]);
 const genuinelyDeleted=__test.shrinkGuard(prev,['a/m'],stillMissing.watch,confirmedDeletion,new Set(['a']),appliedAt);
 assert.equal(genuinelyDeleted.skip,false);
 assert.equal(genuinelyDeleted.watch,null);
 const returned=__test.shrinkGuard(prev,['a/m'],stillMissing.watch,confirmedDeletion,new Set(['a','b']),appliedAt);
 assert.equal(returned.skip,true);
 assert.equal(returned.watch,'b/m');
});
test('a group whose members are all present is not held back',()=>{
 const g=__test.shrinkGuard({'a/m':8},['a/m','b/m'],null);
 assert.equal(g.skip,false);
 assert.equal(g.watch,null);
});

test('parseGroupsCli keeps annotated members whose note has a middle dot',()=>{
 const line='  DeepSeek V4.1 Flash   auto/deepseek-v4.1-flash   weight · stays turn   caic-metapi/deepseek-v4.1-flash · gugugaga/deepseek-v4.1-flash (not served: not exposed · magpie provider models gugugaga +deepseek-v4.1-flash) · agentrouter/deepseek-v4.1-flash';
 const [g]=__test.parseGroupsCli(line);
 assert.deepEqual(g.members,['caic-metapi/deepseek-v4.1-flash','gugugaga/deepseek-v4.1-flash','agentrouter/deepseek-v4.1-flash']);
 assert.equal(g.unavailable.has('gugugaga/deepseek-v4.1-flash'),true);
 assert.equal(g.unavailable.has('agentrouter/deepseek-v4.1-flash'),false);
});
test('parseGroupsCli keeps members whose note names an off site',()=>{
 const line='  GPT-6.1 Sol   auto/gpt-6.1-sol   weight · stays turn   openminds/gpt-6.1-sol (not served: Sub2API · openminds.one is off) · good/gpt-6.1-sol';
 const [g]=__test.parseGroupsCli(line);
 assert.deepEqual(g.members,['openminds/gpt-6.1-sol','good/gpt-6.1-sol']);
 assert.equal(g.unavailable.has('openminds/gpt-6.1-sol'),true);
});
test('staleMembers finds members a live provider no longer lists, skipping annotated and unknown ones',()=>{
 const now=Date.now();
 const served=new Map([
  ['agentrouter',{models:new Set(['gemini-4-carbon']),ready:true,off:false,fetched:now-60000,source:'plugin'}],
  ['gugugaga',{models:new Set(['deepseek-v4.1-flash']),ready:true,off:false,fetched:now-60000,source:'plugin'}],
  ['offsite',{models:new Set(['x']),ready:true,off:true,fetched:now-60000,source:'state'}],
  ['old',{models:new Set(['y']),ready:true,off:false,fetched:now-48*3600_000,source:'state'}],
 ]);
 const group={members:['agentrouter/deepseek-v4.1-flash','agentrouter/gemini-4-carbon','agentrouter/old-model:low','gugugaga/deepseek-v4.1-flash','gugugaga/deepseek-v4.1-flash:high','offsite/z','old/y','unknown/m','group/other'],unavailable:new Set(['gugugaga/deepseek-v4.1-flash'])};
 const out=__test.staleMembers(group,served,now,24*3600_000);
 assert.deepEqual(out.map(s=>s.member),['agentrouter/deepseek-v4.1-flash','agentrouter/old-model:low']);
});
test('stalePruneDecision waits for a second round before pruning and expires an old sighting',()=>{
 const t0=1000000;
 const first=__test.stalePruneDecision(undefined,[{member:'a/m'}],t0);
 assert.deepEqual(first.prune,[]);
 assert.deepEqual(first.watch.members,['a/m']);
 const second=__test.stalePruneDecision(first.watch,[{member:'a/m'},{member:'b/n'}],t0+60000);
 assert.deepEqual(second.prune,['a/m']);
 assert.deepEqual(second.watch.members,['a/m','b/n']);
 const clean=__test.stalePruneDecision(second.watch,[],t0+120000);
 assert.deepEqual(clean.prune,[]);
 assert.deepEqual(clean.watch.members,[]);
 // 隔了超过 maxGapMs 的旧 watch 不算「连续两轮」
 const stale=__test.stalePruneDecision(second.watch,[{member:'a/m'}],t0+60*60_000);
 assert.deepEqual(stale.prune,[]);
 assert.deepEqual(stale.watch.members,['a/m']);
});
test('memberModelOf strips stacked :effort and :fast suffixes',()=>{
 assert.deepEqual(__test.memberModelOf('codex/gpt-6.1-sol:high:fast'),{pid:'codex',model:'gpt-6.1-sol',full:'gpt-6.1-sol:high:fast'});
 assert.deepEqual(__test.memberModelOf('p/deepseek-r1:free'),{pid:'p',model:'deepseek-r1:free',full:'deepseek-r1:free'});
 assert.deepEqual(__test.memberModelOf('p/m:low+high'),{pid:'p',model:'m',full:'m:low+high'});
});
test('staleMembers treats picks, plugin-listed models and case variants as still served',()=>{
 const now=Date.now();
 const statePath='/tmp/rt-served-test-'+process.pid+'.json';
 return (async()=>{
  const {writeFile,rm}=await import('node:fs/promises');
  await writeFile(statePath,JSON.stringify({providers:{providers:[
   {id:'agentrouter',models:['old-model'],ready:true,off:false,fetched:new Date(now-60000).toISOString()},
   {id:'codex',models:['gpt-6.1-sol'],ready:true,off:false,fetched:new Date(now-60000).toISOString()},
   {id:'picked',models:['listed-model'],ready:true,off:false,fetched:new Date(now-60000).toISOString()},
  ]}}));
  try {
   const served=await __test.loadServedModels({stateCache:statePath});
   // plugin listing is merged even a little stale: allow via extra list (paths.pluginProviders not given here)
   const g1={members:['agentrouter/old-model','agentrouter/deepseek-v4.1-flash','agentrouter/new-listed'],unavailable:new Set()};
   const served2=new Map(served);
   served2.get('agentrouter').extra.add('new-listed');
   served2.get('agentrouter').extraLower.add('new-listed');
   const out=__test.staleMembers(g1,served2,now,24*3600_000);
   assert.deepEqual(out.map(s=>s.member),['agentrouter/deepseek-v4.1-flash']);
   const codex={members:['codex/GPT-6.1-Sol','codex/gpt-6.1-sol:high:fast'],unavailable:new Set()};
   assert.deepEqual(__test.staleMembers(codex,served,now,24*3600_000),[]);
  } finally { await rm(statePath,{force:true}); }
 })();
});
test('loadServedModels reads the page state, picks and the plugin listing as a veto',async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'rt-served-'));
 try {
  const statePath=join(dir,'providers-state.json');
  const plugPath=join(dir,'plugin-providers.json');
  const provPath=join(dir,'providers.json');
  const now=new Date().toISOString();
  await writeFile(statePath,JSON.stringify({providers:{providers:[
   {id:'agentrouter',models:['old-model'],ready:true,off:false,fetched:now},
   {id:'builtin',models:[{id:'m1'}],ready:true,off:false,fetched:now},
  ]}}));
  await writeFile(plugPath,JSON.stringify([{id:'agentrouter',models:[{id:'gemini-4-carbon'}]}]));
  await writeFile(provPath,JSON.stringify({providers:[{id:'builtin',models:['pick-me']}]}));
  const map=await __test.loadServedModels({stateCache:statePath,pluginProviders:plugPath,providers:provPath});
  assert.deepEqual([...map.get('agentrouter').models],['old-model']);
  assert.equal(map.get('agentrouter').extra.has('gemini-4-carbon'),true);
  assert.equal(map.get('builtin').models.has('m1'),true);
  assert.equal(map.get('builtin').extra.has('pick-me'),true);
  // 旧 fetched 的 provider 不参与判定
  const old=await __test.staleMembers({members:['builtin/m1'],unavailable:new Set()},map,Date.parse(now)+48*3600_000,24*3600_000);
  assert.deepEqual(old,[]);
 } finally { await rm(dir,{recursive:true,force:true}); }
});

test('loadServedModels marks a fresh plugin list failure with no endpoint',async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'rt-endpoint-'));
 try {
  const now=new Date().toISOString();
  const statePath=join(dir,'providers-state.json');
  await writeFile(statePath,JSON.stringify({providers:{providers:[
   {id:'broken-plugin',models:[{id:'gpt-test',on:true}],ready:true,off:false,fetched:now,
    chat:'',responses:'',anthropic:'',listError:'model list failed'},
   {id:'empty-broken-plugin',models:[],ready:true,off:false,fetched:now,
    chat:'',responses:'',anthropic:'',listError:'model list failed'},
  ]}}));
  const served=await __test.loadServedModels({stateCache:statePath});
  assert.equal(served.get('broken-plugin').endpointUnavailable,true);
  assert.equal(served.get('empty-broken-plugin').endpointUnavailable,true);
 } finally { await rm(dir,{recursive:true,force:true}); }
});

test('staleMembers never prunes endpointless or picked models on unverified catalogs', () => {
  const now = Date.now();
  const served=new Map([['broken-plugin',{
   models:new Set(['gpt-test']),modelsLower:new Set(['gpt-test']),on:new Set(['gpt-test']),
   ready:true,off:false,fetched:now,extra:new Set(['gpt-test']),extraLower:new Set(['gpt-test']),
   endpointUnavailable:true,listError:true,
  }]]);
  assert.deepEqual(__test.staleMembers({members:['broken-plugin/gpt-test'],unavailable:new Set()},served,now),[]);
});

test('staleMembers never prunes a member from an empty endpointless plugin list',()=>{
  const now=Date.now();
  const served=new Map([['empty-broken-plugin',{
   models:new Set(),modelsLower:new Set(),on:new Set(),ready:true,off:false,fetched:now,
   extra:new Set(['gpt-test']),extraLower:new Set(['gpt-test']),endpointUnavailable:true,listError:true,
  }]]);
  assert.deepEqual(__test.staleMembers({members:['empty-broken-plugin/gpt-test'],unavailable:new Set()},served,now),[]);
});

test('missingServedMembers does not re-add an endpointless plugin provider',()=>{
 const now=Date.now();
 const served=new Map([['broken-plugin',{
  models:new Set(['gpt-test']),modelsLower:new Set(['gpt-test']),on:new Set(['gpt-test']),
  ready:true,off:false,fetched:now,extra:new Set(),extraLower:new Set(),endpointUnavailable:true,
 }],['healthy-plugin',{
  models:new Set(['gpt-test']),modelsLower:new Set(['gpt-test']),on:new Set(['gpt-test']),
  ready:true,off:false,fetched:now,extra:new Set(),extraLower:new Set(),endpointUnavailable:false,
 }]]);
 const out=__test.missingServedMembers({members:['existing/gpt-test']},served,now);
 assert.deepEqual(out.map(x=>x.member),['healthy-plugin/gpt-test']);
});

test('a list error with a configured endpoint is not treated as endpointless',async()=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const dir=await mkdtemp(join(tmpdir(),'rt-endpoint-ok-'));
 try {
  const now=new Date().toISOString();
  const statePath=join(dir,'providers-state.json');
  await writeFile(statePath,JSON.stringify({providers:{providers:[
   {id:'recovering-plugin',models:[{id:'gpt-test',on:true}],ready:true,off:false,fetched:now,
    chat:'',responses:'plugin://recovering-plugin/v1',anthropic:'',listError:'stale list warning'},
   {id:'decide-plugin',models:[{id:'judge',on:true}],ready:true,off:false,fetched:now,
    chat:'',responses:'',anthropic:'',decide:'plugin://decide-plugin/v1',listError:'stale list warning'},
  ]}}));
  const served=await __test.loadServedModels({stateCache:statePath});
  assert.equal(served.get('recovering-plugin').endpointUnavailable,false);
  assert.equal(served.get('decide-plugin').endpointUnavailable,false);
 } finally { await rm(dir,{recursive:true,force:true}); }
});

test('sameModelId matches magpie auto-group merging',()=>{
 assert.equal(__test.sameModelId('anthropic/claude-sonnet-5'),'claude-sonnet-5');
 assert.equal(__test.sameModelId('claude-opus-5.5'),'claude-opus-5-5');
 assert.equal(__test.sameModelId('claude-opus-5-5-20260801'),'claude-opus-5-5');
 assert.equal(__test.sameModelId('deepseek-v4p1'),'deepseek-v4-1');
 assert.equal(__test.sameModelId('deepseek-v4-1-flash-260910'),'deepseek-v4-1-flash');
 assert.equal(__test.sameModelId('GPT-6 Sol'),'gpt-6-sol');
 assert.equal(__test.sameModelId('models/gemini-3-pro@20260101'),'gemini-3-pro');
 assert.equal(__test.sameModelId('qwen3-2507'),'qwen3-2507');
 assert.equal(__test.sameModelId('gpt-4o-2024-08-06'),'gpt-4o-2024-08-06');
});
test('missingServedMembers lists providers exposing the group model but absent from the group',()=>{
 const now=Date.now();
 const mk=(on,extra={})=>({models:new Set(on.length?on:['x']),modelsLower:new Set(on.map(s=>s.toLowerCase())),on:new Set(on),ready:true,off:false,fetched:now,extra:new Set(),extraLower:new Set(),...extra});
 const served=new Map([
  ['caic-metapi',mk(['gpt-6-sol'])],
  ['xingchi',mk(['gpt-6-sol','other'])],
  ['keyruo',mk(['gpt-6-sol'])],
  ['unexposed',mk([])],
  ['offprov',mk(['gpt-6-sol'],{off:true})],
  ['oldprov',mk(['gpt-6-sol'],{fetched:now-48*3600_000})],
 ]);
 const group={members:['caic-metapi/gpt-6-sol','agentrouter/gpt-6-sol']};
 const out=__test.missingServedMembers(group,served,now,24*3600_000);
 assert.deepEqual(out.map(s=>s.member).sort(),['keyruo/gpt-6-sol','xingchi/gpt-6-sol']);
 // 拼写不同也能归到同一个组
 const served2=new Map([['a',mk(['Claude-Opus-5.5'])] ]);
 const out2=__test.missingServedMembers({members:['b/claude-opus-5-5']},served2,now,24*3600_000);
 assert.deepEqual(out2.map(s=>s.member),['a/Claude-Opus-5.5']);
 // 组里混着两种模型键时不乱补
 const out3=__test.missingServedMembers({members:['a/m1','b/m2']},served2,now,24*3600_000);
 assert.deepEqual(out3,[]);
});
test('watchDecision confirms only members seen in two consecutive rounds within the gap',()=>{
 const t0=500000;
 const first=__test.watchDecision(undefined,[{member:'p/m'}],t0);
 assert.deepEqual(first.ready,[]);
 const second=__test.watchDecision(first.watch,[{member:'p/m'}],t0+60000);
 assert.deepEqual(second.ready,['p/m']);
 const late=__test.watchDecision(first.watch,[{member:'p/m'}],t0+40*60_000);
 assert.deepEqual(late.ready,[]);
});

test('parseGroupLive / parseGroupsCli handle space-containing model ids and group patterns',()=>{
 const live=__test.parseGroupLive(`  deepseek-v4.1-flash  auto/deepseek-v4.1-flash
  routing   weight
  stays     turn
  models    1 relay/GPT-6 Sol  Relay · GPT-6 Sol · weight 8
            2 caic-metapi/deepseek-v4.1-flash  CAIC-Metapi · DeepSeek V4.1 Flash · weight 13
  patterns  re:[^/]+/deepseek-v4[.]1-flash(-1214)?  7 models
            */grok-4.6  matches nothing now
`);
 assert.deepEqual(live.members,['relay/GPT-6 Sol','caic-metapi/deepseek-v4.1-flash']);
 assert.equal(live.weights['relay/GPT-6 Sol'],8);
 assert.deepEqual(live.patterns,['re:[^/]+/deepseek-v4[.]1-flash(-1214)?','*/grok-4.6']);
 const cli=__test.parseGroupsCli(`  deepseek-v4.1-flash  auto/deepseek-v4.1-flash  weight  relay/GPT-6 Sol · 996mir2/deepseek-v4.1-flash-1214 (not served: X is off) · re:[^/]+/deepseek-v4[.]1-flash(-1214)? (7)`);
 assert.equal(cli.length,1);
 assert.deepEqual(cli[0].members,['relay/GPT-6 Sol','996mir2/deepseek-v4.1-flash-1214']);
 assert.deepEqual(cli[0].patterns,['re:[^/]+/deepseek-v4[.]1-flash(-1214)?']);
 assert.ok(cli[0].unavailable.has('996mir2/deepseek-v4.1-flash-1214'));
});

test('patternMatches mirrors magpie glob and re: membership rules',()=>{
 assert.equal(__test.patternMatches('re:.*/(deepseek-flash|deepseek-v4[.]1-flash(-1017|-1214)?)$','996mir2/deepseek-v4.1-flash-1214'),true);
 assert.equal(__test.patternMatches('re:.*/(deepseek-flash|deepseek-v4[.]1-flash(-1017|-1214)?)$','sub2api-kunyou/deepseek-ai/DeepSeek-V4.1-Flash-1017'),true);
 assert.equal(__test.patternMatches('re:.*/(deepseek-flash|deepseek-v4[.]1-flash(-1017|-1214)?)$','sub2api-nbapi-moyuhut-top/deepseek-flash'),true);
 assert.equal(__test.patternMatches('re:.*/(deepseek-flash|deepseek-v4[.]1-flash(-1017|-1214)?)$','sub2api-kunyou/deepseek-v4.1-flash-1214-free'),false);
 assert.equal(__test.patternMatches('*/grok-4.6','igrok/grok-4.6'),true);
 assert.equal(__test.patternMatches('*/grok-4.6','igrok/grok-4.7'),false);
});

test('missingServedMembers ignores nested group/ members',()=>{
 const now=Date.now();
 const mk=(on)=>({models:new Set(on),modelsLower:new Set(on.map(s=>s.toLowerCase())),on:new Set(on),ready:true,off:false,fetched:now,extra:new Set(),extraLower:new Set()});
 const served=new Map([['a',mk(['gpt-6-sol'])],['b',mk(['gpt-6-sol'])]]);
 const out=__test.missingServedMembers({members:['a/gpt-6-sol','group/auto-gpt-6-sol']},served,now,24*3600_000);
 assert.deepEqual(out.map(s=>s.member),['b/gpt-6-sol']);
});

test('watchDecision backs off when models+= failed',()=>{
 const t0=500000;
 const failed=__test.watchDecision(undefined,[{member:'p/m'}],t0,30*60_000,30*60_000);
 assert.deepEqual(failed.ready,[]);
 const w={...failed.watch,failedAt:t0};
 assert.equal(__test.watchDecision(w,[{member:'p/m'}],t0+10*60_000,30*60_000,30*60_000).cooling,true);
 const after=__test.watchDecision(w,[{member:'p/m'}],t0+31*60_000,30*60_000,30*60_000);
 assert.equal(after.cooling,undefined);
 assert.deepEqual(after.ready,[]); // 冷却后需重新两轮确认
});

test('sameModelId does not fold U+FEFF / U+000B / U+2028 / U+2029',()=>{
 assert.equal(__test.sameModelId('gpt-6\ufeffsol'),'gpt-6\ufeffsol');
 assert.equal(__test.sameModelId('gpt-6\u000bsol'),'gpt-6\u000bsol');
 assert.equal(__test.sameModelId('gpt-6\u2028sol'),'gpt-6\u2028sol');
});

test('parseGroupLive: 单数 "1 model"、by pattern 标记与命名成员区分',()=>{
 const live=__test.parseGroupLive(`  deepseek-v4.1-flash  auto/deepseek-v4.1-flash
  routing   weight
  stays     turn
  models    1 caic-metapi/deepseek-v4.1-flash  CAIC · weight 13
            2 996mir2/deepseek-v4.1-flash-1214  996mir2 · weight 1 · by pattern
  patterns  re:.*/deepseek-v4[.]1-flash(-1214)?  1 model
            igrok/*  matches nothing now
`);
 assert.deepEqual(live.members,['caic-metapi/deepseek-v4.1-flash','996mir2/deepseek-v4.1-flash-1214']);
 assert.deepEqual(live.matched,['996mir2/deepseek-v4.1-flash-1214']);
 assert.deepEqual(live.namedMembers,['caic-metapi/deepseek-v4.1-flash']);
 assert.equal(live.weights['996mir2/deepseek-v4.1-flash-1214'],1);
 assert.deepEqual(live.patterns,['re:.*/deepseek-v4[.]1-flash(-1214)?','igrok/*']);
});

test('parseGroupsCli: 含 * 的 glob（不以 * 开头）与 free: 识别为 pattern',()=>{
 const [g]=__test.parseGroupsCli('  x  auto/deepseek-v4.1-flash  weight  caic-metapi/deepseek-v4.1-flash · igrok/* (3) · free:openrouter/*:free (2) · */grok-4.6 (matches nothing now)');
 assert.deepEqual(g.members,['caic-metapi/deepseek-v4.1-flash']);
 assert.deepEqual(g.patterns,['igrok/*','free:openrouter/*:free','*/grok-4.6']);
	assert.equal(__test.patternMatches('igrok/*','igrok/deepseek-v4.1-flash'),true);
	assert.equal(__test.patternMatches('re:(?-i)OpenRouter/.*:FREE','openrouter/x:free'),false);
	assert.equal(__test.patternMatches('re:(?-i)OpenRouter/.*:FREE','OpenRouter/x:FREE'),true);
	assert.equal(__test.patternMatches('re:(?!.*flash).*glm.*','igrok/glm-5.3-flash'),false);
	assert.equal(__test.patternMatches('re:(unclosed','igrok/glm'),true); // 读不懂的保守 true
});

test('usageStats and config use one 24h half-life, including invalid overrides', () => {
  const index = { ids: new Set(['a']), alias: new Map() };
  const rows = [{ t: new Date(Date.now() - 24 * 3600_000).toISOString(), provider: 'a', model: 'm', status: 200 }];
  const mass = (...hours) => __test.usageStats(rows, index, ...hours).get('a/m').n;
  assert.ok(Math.abs(mass() - 0.5) < 0.0001);
  for (const halfLifeHours of [undefined, null, 0, -1, 'bad', Infinity]) {
    const cfg = __test.withDefaults({ windowHours: 24, halfLifeHours });
    assert.equal(cfg.halfLifeHours, 24);
    assert.ok(Math.abs(mass(cfg.halfLifeHours) - 0.5) < 0.0001);
  }
  assert.ok(Math.abs(mass(__test.withDefaults({ halfLifeHours: 6 }).halfLifeHours) - 0.0625) < 0.0001);
});

test('parseGroupLive keeps space-containing patterns and cleans magpie/ prefixes', () => {
  const live = __test.parseGroupLive(`  deepseek  auto/deepseek
  routing   weight
  stays     turn
  models    1 relay/GPT-6 Sol  Relay · weight 8
  patterns  re:^relay/GPT-6 Sol.*  1 model
            free:magpie/relay/GPT-6 Sol*  2 models
            magpie/re:^x/y .*  matches nothing now
            2 foo/bar*  1 model
`);
  assert.deepEqual(live.members, ['relay/GPT-6 Sol']);
  assert.deepEqual(live.patterns, [
    're:^relay/GPT-6 Sol.*',
    'free:relay/GPT-6 Sol*',
    're:^x/y .*',
    '2 foo/bar*',
  ]);
  assert.equal(__test.cleanPattern('magpie/re:^a b.*'), 're:^a b.*');
  assert.equal(__test.cleanPattern('free:magpie/a b*'), 'free:a b*');
  assert.equal(__test.cleanPattern('magpie/free:magpie/a b*'), 'free:a b*');
  assert.equal(__test.cleanPattern('not-a-pattern'), null);
  assert.equal(__test.cleanPattern('  '), '');
});

test('parseGroupsCli keeps space-containing patterns and cleans magpie/ prefixes', () => {
  const [g] = __test.parseGroupsCli('  x  auto/g  weight  a/m · re:^relay/GPT-6 Sol.* (2) · magpie/free:a b* (1)');
  assert.deepEqual(g.members, ['a/m']);
  assert.deepEqual(g.patterns, ['re:^relay/GPT-6 Sol.*', 'free:a b*']);
});

test('parseGroupLive parses decimal weights without truncating them', () => {
  const live = __test.parseGroupLive(`  deepseek  auto/deepseek
  routing   weight
  stays     turn
  models    1 relay/GPT-6 Sol  Relay · weight 8.5
            2 caic-metapi/deepseek-v4.1-flash  CAIC · weight 12.25 · by pattern
            3 foo/bar  Foo · weight 1.5
`);
  assert.deepEqual(live.members, [
    'relay/GPT-6 Sol',
    'caic-metapi/deepseek-v4.1-flash',
    'foo/bar',
  ]);
  assert.deepEqual(live.weights, {
    'relay/GPT-6 Sol': 8.5,
    'caic-metapi/deepseek-v4.1-flash': 12.25,
    'foo/bar': 1.5,
  });
});

test('degraded site inside probe backoff drops to weight one, then probes again',()=>{
 const recent={...good,ok:90,okCount:90,failures:5,successStreak:0,lastFailureAt:Date.now()-60_000};
 const r1=run({stats:{poor:recent,rich:good}});
 assert.equal(by(r1,'poor').degraded,true);assert.equal(by(r1,'poor').weight,1);
 assert.equal(by(r1,'poor').probeBackoffMinutes,20);
 const old={...recent,lastFailureAt:Date.now()-30*60_000};
 const r2=run({stats:{poor:old,rich:good}});
 assert.equal(by(r2,'poor').weight,4);
 const recovering={...recent,successStreak:1};
 const r3=run({stats:{poor:recovering,rich:good}});
 assert.ok(by(r3,'poor').weight>1);
});

test('routing defaults preserve cache affinity and bounded exploration/expiry shares',()=>{
 const d=__test.withDefaults({});
 assert.equal(d.stays,'auto');
 assert.deepEqual(d.exploration,{enabled:true,minShare:.1,minChoices:3});
 assert.equal(d.expiring.priorityShare,.2);
 const explicit=__test.withDefaults({stays:'turn',exploration:{enabled:false,minShare:9,minChoices:0},expiring:{priorityShare:9}});
 assert.equal(explicit.stays,'turn');
 assert.deepEqual(explicit.exploration,{enabled:false,minShare:.5,minChoices:3});
 assert.equal(explicit.expiring.priorityShare,.5);
});

test('probeWeight defaults to 2 and is configured as an integer within 1..minWeight',()=>{
 const d=__test.withDefaults({});
 assert.equal(d.probeWeight,2);
 assert.equal(__test.withDefaults({probeWeight:1,minWeight:8}).probeWeight,1);
 assert.equal(__test.withDefaults({probeWeight:7,minWeight:8}).probeWeight,7);
 assert.equal(__test.withDefaults({probeWeight:99,minWeight:8}).probeWeight,8);
 assert.equal(__test.withDefaults({probeWeight:0,minWeight:8}).probeWeight,1);
 assert.equal(__test.withDefaults({probeWeight:3.6,minWeight:8}).probeWeight,4);
 assert.equal(__test.withDefaults({probeWeight:2,minWeight:4}).probeWeight,2);
});

test('new members probe at 2 then ramp 2 -> 4 -> 6 -> healthy 8',()=>{
 const mk=(k)=>({n:k,ok:k,calls:k,okCount:k,samples:[],failures:0});
 const one=run({stats:{poor:mk(1),rich:good},balance:{}});
 const two=run({stats:{poor:mk(2),rich:good},balance:{}});
 const three=run({stats:{poor:mk(3),rich:good},balance:{}});
 assert.equal(by(one,'poor').weight,4);
 assert.equal(by(one,'poor').state,'probing');
 assert.equal(by(two,'poor').weight,6);
 assert.equal(by(two,'poor').state,'probing');
 assert.equal(by(three,'poor').state,'healthy');
 assert.ok(by(three,'poor').weight>=8,`weight ${by(three,'poor').weight}`);
 const zero=run({stats:{poor:empty,rich:good},balance:{}});
 assert.equal(by(zero,'poor').weight,2);
 assert.equal(by(zero,'poor').state,'probing');
});

test('degraded members keep restingWeight 4 separate from unknown probe weight 2',()=>{
 const degraded={...good,ok:90,okCount:90,failures:5,successStreak:0,lastFailureAt:Date.now()-30*60_000};
 const r=run({stats:{poor:degraded,rich:good},balance:{}});
 assert.equal(by(r,'poor').state,'degraded');
 assert.equal(by(r,'poor').weight,4);
 assert.notEqual(by(r,'poor').weight,2);
});

test('warmup and recovery count independent choices instead of sticky follow-up successes',()=>{
 const now=Date.now();
 const warm={n:12,ok:12,calls:12,okCount:12,successStreak:12,failures:0,
  independentCalls:2,independentOkCount:2,independentFailures:0,independentSuccessStreak:2,
  independentEvents:[{t:now-2000,ok:true},{t:now-1000,ok:true}],
  events:Array.from({length:12},(_,i)=>({t:now-12000+i*1000,ok:true}))};
 const rows=scoreGroup({members:['new/model','healthy/model'],unavailable:new Set()},{
  usage:new Map([['new/model',warm],['healthy/model',{...good,independentCalls:20,independentOkCount:20,independentSuccessStreak:20}]]),
  balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],cfg:{...cfg,exploration:{enabled:false}},now,
 });
 assert.equal(by(rows,'new').state,'probing');
 assert.equal(by(rows,'new').weight,6);
 assert.equal(by(rows,'new').evidence.successes,12);
 assert.equal(by(rows,'new').evidence.independentSuccesses,2);
 const recoverySince=now-5000;
 const recovering=scoreGroup({members:['new/model','healthy/model'],unavailable:new Set()},{
  usage:new Map([['new/model',{...warm,independentCalls:4,independentOkCount:4,independentSuccessStreak:4,
    independentEvents:[{t:now-4000,ok:true},{t:now-3000,ok:true},{t:now-2000,ok:false},{t:now-1000,ok:true}],
    events:[{t:now-4000,ok:true,independent:true},{t:now-3000,ok:true,independent:true},{t:now-2000,ok:false,independent:false},{t:now-1000,ok:true,independent:true}]}],
   ['healthy/model',{...good,independentCalls:20,independentOkCount:20,independentSuccessStreak:20}]]),
  balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],cfg:{...cfg,exploration:{enabled:false}},now,
  recoverySince:new Map([['new/model',{since:recoverySince,kind:'recovered'}]]),
 });
 assert.equal(by(recovering,'new').state,'recovering');
 assert.equal(by(recovering,'new').recoverySuccessStreak,1);
});

test('sticky successes cannot clear a fresh failure burst before three independent recoveries',()=>{
 const now=Date.now();
 const cfg=__test.withDefaults({exploration:{enabled:false}});
 const priorFailures=[{t:now-4000,ok:false,independent:true},{t:now-3000,ok:false,independent:true}];
 const pending={n:3,ok:1,calls:3,okCount:1,samples:[],failures:0,successStreak:1,lastFailureAt:now-3000,
  independentCalls:2,independentOkCount:0,independentFailures:2,independentSuccessStreak:0,
  independentEvents:priorFailures,events:[...priorFailures,{t:now-1000,ok:true,independent:false}]};
 const score=stats=>scoreGroup({members:['poor/model','rich/model'],unavailable:new Set()},{
  usage:new Map([['poor/model',stats],['rich/model',good]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],cfg,now,
 });
 const stillDegraded=by(score(pending),'poor');
 assert.equal(stillDegraded.state,'degraded');
 assert.equal(stillDegraded.weight,1);
 const recoveryEvents=[
  ...pending.events,
  {t:now-700,ok:true,independent:true},
  {t:now-500,ok:true,independent:true},
  {t:now-300,ok:true,independent:true},
 ];
 const recovered=by(score({...pending,n:6,ok:4,calls:6,okCount:4,successStreak:4,
  independentCalls:5,independentOkCount:3,independentSuccessStreak:3,
  independentEvents:[...priorFailures,{t:now-700,ok:true},{t:now-500,ok:true},{t:now-300,ok:true}],events:recoveryEvents}), 'poor');
 assert.equal(recovered.state,'healthy');
 assert.equal(recovered.recoverySuccessStreak,3);
});

test('availability recovery requires three post-recovery successes and ignores old history',()=>{
 const now=Date.now();
 const events=[{t:now-90000,ok:true},{t:now-80000,ok:true},{t:now-70000,ok:true}];
 const base={...good,calls:3,okCount:3,events,samples:[]};
 const score=(st,since)=>scoreGroup({members:['poor/model'],unavailable:new Set()},{
  usage:new Map([['poor/model',st]]),balances:new Map(),credits:new Map(),rates:new Map(),expiring:[],
  cfg:{...cfg,probeWeight:2},now,
  recoverySince:new Map([['poor/model',{since,kind:'recovered'}]]),
 });
 const r0=by(score({...base,successStreak:3},now-1000),'poor');
 assert.equal(r0.state,'recovering');
 assert.equal(r0.weight,2);
 assert.equal(r0.recoverySuccessStreak,0);
 const one=score({...base,successStreak:4,events:[...events,{t:now-500,ok:true}]},now-1000);
 assert.equal(by(one,'poor').weight,4);
 const two=score({...base,successStreak:5,events:[...events,{t:now-500,ok:true},{t:now-400,ok:true}]},now-1000);
 assert.equal(by(two,'poor').weight,6);
 const three=score({...base,successStreak:6,events:[...events,{t:now-500,ok:true},{t:now-400,ok:true},{t:now-300,ok:true}]},now-1000);
 assert.equal(by(three,'poor').state,'healthy');
 assert.ok(by(three,'poor').weight>=8,`weight ${by(three,'poor').weight}`);
});
