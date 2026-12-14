import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSavedChoice, sameChoice } from '../src/model-choice';

const custom = { provider: 'api', route: 'custom', model: 'alternate' } as const;
const daily = { provider: 'qoder', route: 'official', model: 'Efficient' } as const;

test('项目模型条目兼容旧版纯 Choice 与带 daily 快照的新格式', () => {
  assert.deepEqual(parseSavedChoice(custom), { choice: custom });
  assert.equal(parseSavedChoice(custom)?.daily, undefined, '旧条目没有 daily 快照');
  assert.deepEqual(parseSavedChoice({ choice: custom, daily }), { choice: custom, daily });
  assert.deepEqual(parseSavedChoice({ choice: custom, daily: null }), { choice: custom, daily: null });
  assert.deepEqual(parseSavedChoice({ choice: custom }), { choice: custom });
  assert.equal(parseSavedChoice({ choice: custom, daily: 'bad' })?.daily, null);
});

test('无效或损坏的项目模型条目不当作选择使用', () => {
  for (const value of [undefined, null, 'text', 42, [], {}, { choice: null }, { choice: { provider: 'api', route: 'x' } },
    { provider: 'unknown', route: 'x', model: 'm' }, { provider: 'api', route: 'x', model: 1 }]) {
    assert.equal(parseSavedChoice(value), undefined);
  }
});

test('日常角色比较只看通道、路由与模型，与字段顺序无关', () => {
  assert.equal(sameChoice(daily, { model: 'Efficient', route: 'official', provider: 'qoder' }), true);
  assert.equal(sameChoice(daily, { ...daily, model: 'Changed' }), false);
  assert.equal(sameChoice(daily, { ...daily, route: 'relay' }), false);
  assert.equal(sameChoice(daily, { provider: 'api', route: 'custom', model: 'alternate' }), false);
  assert.equal(sameChoice(null, undefined), true);
  assert.equal(sameChoice(null, daily), false);
  assert.equal(sameChoice(undefined, daily), false);
});
