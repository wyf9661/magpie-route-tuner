import assert from 'node:assert/strict';
import test from 'node:test';
import { groupNeedsChange, withDefaults } from './tuner-core.mjs';

test('groupNeedsChange: 新组（现状空）→ 要动', () => {
  assert.equal(groupNeedsChange({ members: [] }, { models: ['a/m1', 'b/m2'] }), true);
});

test('groupNeedsChange: 成员/routing/stays 全同 → 不动', () => {
  const cur = { members: ['a/m1', 'b/m2'], routing: 'weight', stays: 'turn' };
  const spec = { models: ['a/m1', 'b/m2'], routing: 'weight', stays: 'turn' };
  assert.equal(groupNeedsChange(cur, spec), false);
});

test('groupNeedsChange: 成员变 → 要动', () => {
  const cur = { members: ['a/m1'], routing: 'weight' };
  assert.equal(groupNeedsChange(cur, { models: ['a/m1', 'b/m2'], routing: 'weight' }), true);
});

test('groupNeedsChange: 成员顺序变 → 要动', () => {
  const cur = { members: ['a/m1', 'b/m2'] };
  assert.equal(groupNeedsChange(cur, { models: ['b/m2', 'a/m1'] }), true);
});

test('groupNeedsChange: routing 变 → 要动', () => {
  const cur = { members: ['a/m1'], routing: 'weight' };
  assert.equal(groupNeedsChange(cur, { models: ['a/m1'], routing: 'order' }), true);
});

test('groupNeedsChange: spec 没声明 routing/stays → 只看成员', () => {
  const cur = { members: ['a/m1'], routing: 'weight', stays: 'turn' };
  assert.equal(groupNeedsChange(cur, { models: ['a/m1'] }), false);
});

test('groupNeedsChange: 空 models → 不动', () => {
  assert.equal(groupNeedsChange({ members: [] }, { models: [] }), false);
});

test('withDefaults: manage 默认 { groups:{}, aliases:{}, patterns:{} }，可被 config 覆盖', () => {
  const d = withDefaults(null);
  assert.deepEqual(d.manage, { groups: {}, aliases: {}, patterns: {} });
  const c = withDefaults({ manage: { groups: { g1: { models: ['a/m1'] } } } });
  assert.deepEqual(c.manage.groups, { g1: { models: ['a/m1'] } });
  assert.deepEqual(c.manage.aliases, {});
  assert.deepEqual(c.manage.patterns, {});
});
test('groupNeedsChange: 只比命名成员，pattern 匹配到的不算成员表差异',()=>{
 const cur={members:['a/m1','a/m2'],matched:['a/m2'],namedMembers:['a/m1'],routing:'weight'};
 assert.equal(groupNeedsChange(cur,{models:['a/m1'],routing:'weight'}),false);
 assert.equal(groupNeedsChange(cur,{models:['a/m1','a/m3'],routing:'weight'}),true);
});
