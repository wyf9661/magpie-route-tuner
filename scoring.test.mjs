import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreGroup } from './scoring.mjs';
const cfg={minWeight:8,maxRatio:3,restingWeight:4,gamma:.6,priorSamples:4,balanceScale:.35,balanceMinFactor:.6,balanceMaxFactor:1.4,lowBalanceUsd:1,warmupSuccesses:3,warmupMaxRatio:2,exponents:{quality:1,balance:1,price:1},metrics:{minSamples:5,weights:{ttft:0,firstText:0,duration:0,endToEnd:0,speed:0}},health:{minSamples:5,minSuccessRate:.75,failureStreak:3},feedback:{enabled:false,minSamples:40,strength:.3},expiring:{minUsd:.3,boostHours:24,boost:2},secondaryMax:1.25};
const good={n:100,ok:100,calls:100,okCount:100,samples:[],failures:0};
const empty={n:0,ok:0,calls:0,okCount:0,samples:[],failures:0};
const bad={...good,ok:0,okCount:0,failures:5};
function run({stats={poor:good,rich:good,new:empty},balance={poor:2,rich:100},unavailable=[],options={},shares={eligible:true,total:0,counts:new Map()}}={}){
 const group={members:Object.keys(stats).map(p=>p+'/model'),unavailable:new Set(unavailable.map(p=>p+'/model'))};
 const c={...cfg,...options,feedback:{...cfg.feedback,...options.feedback}};
 return scoreGroup(group,{usage:new Map(Object.entries(stats).map(([p,s])=>[p+'/model',s])),balances:new Map(Object.entries(balance)),rates:new Map(),expiring:[],cfg:c,shares});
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
