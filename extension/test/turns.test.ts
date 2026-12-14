import assert from 'node:assert/strict';
import test from 'node:test';
import type { Conversation, Done, HistoryItem, PanelTurn } from '../src/protocol';
import { mergeLatestConversation, mergeOlderPage, patchConversationTurn, turnPatch } from '../src/turns';

const choice = { provider: 'qoder', route: 'official', model: 'Efficient' } as const;

function turn(id: string, extra: Partial<HistoryItem> = {}): HistoryItem {
  return {
    id, conversationId: 'conv', root: 'C:/proj', path: 'a.ts', startLine: 1, endLine: 1,
    body: 'answer ' + id, quiz: null, feedback: null, choice, status: 'completed', ...extra,
  };
}

function conversation(turns: HistoryItem[], hasMore = false, id = 'conv'): Conversation {
  return { id, root: 'C:/proj', path: 'a.ts', title: 'a.ts', archived: false, draft: '', updated: '', turns, hasMore };
}

function ids(turns: HistoryItem[]) {
  return turns.map(item => item.id);
}

test('重载合并保留已加载的较早轮次及其最新评分', () => {
  const all = Array.from({ length: 35 }, (_, index) => turn('t' + (index + 1)));
  const previous = conversation(all, false);
  const patched = patchConversationTurn(previous, ['t3'], {
    feedback: '新反馈', correct: true, gradeStatus: 'completed', gradeUsage: { credits: 1 },
  })!;
  const merged = mergeLatestConversation(patched, conversation(all.slice(5), true), 30)!;
  assert.deepEqual(ids(merged.turns), ids(all), '较早的 5 轮回到列表前部且顺序不变');
  assert.equal(merged.turns[2].feedback, '新反馈');
  assert.equal(merged.turns[2].correct, true);
  assert.equal(merged.turns[2].gradeStatus, 'completed');
  assert.deepEqual(merged.turns[2].gradeUsage, { credits: 1 });
  assert.equal(merged.hasMore, false, '已加载全部较早轮次时沿用本地 hasMore');
});

test('有旧轮次已加载时来了新轮次，合并仍保留滑出最新一页的轮次', () => {
  const all = Array.from({ length: 35 }, (_, index) => turn('t' + (index + 1)));
  const previous = conversation(all, false);
  const patched = patchConversationTurn(previous, ['t3'], { feedback: '早期题目的反馈' })!;
  const incoming = conversation([...all.slice(6), turn('t36')], true);
  const merged = mergeLatestConversation(patched, incoming, 30)!;
  assert.deepEqual(ids(merged.turns), [...ids(all), 't36']);
  assert.equal(merged.turns[2].feedback, '早期题目的反馈');
  assert.equal(merged.hasMore, false);
});

test('只加载了部分较早轮次时 hasMore 沿用本地状态', () => {
  const all = Array.from({ length: 61 }, (_, index) => turn('t' + (index + 1)));
  const previous = conversation(all.slice(20, 60), true);
  const incoming = conversation(all.slice(31), true);
  const merged = mergeLatestConversation(previous, incoming, 30)!;
  assert.deepEqual(ids(merged.turns), ids(all.slice(20)));
  assert.equal(merged.hasMore, true);
});

test('未加载较早轮次、不同对话或空响应时直接采用服务端数据', () => {
  const recent = Array.from({ length: 30 }, (_, index) => turn('t' + (index + 11)));
  const data = conversation(recent, true);
  assert.equal(mergeLatestConversation(conversation(recent, false), data, 30), data);
  assert.equal(mergeLatestConversation(conversation([turn('x')], false, 'other'), data, 30), data);
  assert.equal(mergeLatestConversation(conversation(recent, false), null, 30), null);
});

test('加载较早页刷新已存在轮次且不重复、不改变现有顺序', () => {
  const all = Array.from({ length: 9 }, (_, index) => turn('t' + (index + 1)));
  const current = conversation(all.slice(4), true);
  const page = conversation([
    ...all.slice(0, 5),
    { ...all[5], feedback: '重新评分后的反馈', gradeStatus: 'completed' as const },
  ], true);
  const merged = mergeOlderPage(current, page);
  assert.deepEqual(ids(merged.turns), ids(all));
  assert.equal(merged.turns[5].feedback, '重新评分后的反馈', '同 id 用服务端新数据覆盖');
  assert.equal(merged.turns[5].gradeStatus, 'completed');
  assert.equal(merged.hasMore, true);
});

test('加载较早页按服务端 hasMore 与轮次数收尾', () => {
  const all = Array.from({ length: 35 }, (_, index) => turn('t' + (index + 1)));
  const current = { ...conversation(all.slice(5), true), turnCount: 40 };
  const page = { ...conversation(all.slice(0, 5), false), turnCount: 35 };
  const merged = mergeOlderPage(current, page);
  assert.deepEqual(ids(merged.turns), ids(all));
  assert.equal(merged.hasMore, false);
  assert.equal(merged.turnCount, 35);
});

test('按 id 写回轮次字段，未匹配时不改动对话', () => {
  const base = conversation([turn('t1'), turn('t2')]);
  assert.equal(patchConversationTurn(base, ['nope'], { feedback: 'x' }), base);
  assert.equal(patchConversationTurn(null, ['t1'], { feedback: 'x' }), null);
  const patched = patchConversationTurn(base, ['t2'], { feedback: '反馈' })!;
  assert.equal(patched.turns[0], base.turns[0]);
  assert.equal(patched.turns[1].feedback, '反馈');
  assert.equal(base.turns[1].feedback, null, '不修改原对象');
  assert.equal(patched.id, base.id);
});

test('评分终局补丁写回反馈、判定、评分状态与用量，不改讲解状态', () => {
  const item: PanelTurn = {
    ...turn('t3'), quiz: { question: 'Q?', concepts: [] }, feedback: '模型反馈', studentAnswer: '我的答案',
    answered: true, revealed: true, correct: false, gradeStatus: 'running',
  };
  const done: Done = { status: 'completed', correct: true, usage: { credits: 2, cost: 0.1, currency: 'USD' }, conversationId: 'conv' };
  const patch = turnPatch('feedback', item, done);
  assert.equal(patch.feedback, '模型反馈');
  assert.equal(patch.correct, true);
  assert.equal(patch.gradeStatus, 'completed');
  assert.deepEqual(patch.gradeUsage, { credits: 2, cost: 0.1, currency: 'USD' });
  assert.equal(patch.studentAnswer, '我的答案');
  assert.equal(patch.answered, true);
  assert.equal(patch.revealed, true);
  assert.equal('status' in patch, false, '讲解状态保持 completed 由重载更新');
});

test('评分取消/失败标记对应状态，未返回 correct 时保留旧值，null 表示未能判定', () => {
  const item: PanelTurn = { ...turn('t3'), quiz: { question: 'Q?', concepts: [] }, feedback: '部分反馈', studentAnswer: '答案', answered: true, correct: true };
  assert.equal(turnPatch('feedback', item, { status: 'cancelled' }).gradeStatus, 'cancelled');
  assert.equal(turnPatch('feedback', item, { status: 'failed' }).gradeStatus, 'failed');
  assert.equal(turnPatch('feedback', item, { status: 'failed' }).correct, true, 'done 未给出 correct 时保留现有值');
  assert.equal(turnPatch('feedback', item, { status: 'completed', correct: null }).correct, null, 'null 视为未能判定，不沿用上次正确');
  assert.equal(turnPatch('feedback', item, { status: 'cancelled' }).feedback, '部分反馈', '已流式收到的部分反馈保留');
  assert.equal('feedback' in turnPatch('feedback', { ...item, feedback: '' }, { status: 'cancelled' }), false, '取消且无流式反馈时不覆盖原反馈');
});

test('讲解终局补丁写回用量并保持 status 由重载更新', () => {
  const item: PanelTurn = { ...turn('t4'), body: '完整讲解', feedback: null, answered: undefined, revealed: undefined, usage: undefined };
  const usage = { inputTokens: 100, outputTokens: 50, cost: 0.2, currency: 'USD' };
  const patch = turnPatch('body', { ...item, usage }, { status: 'completed', correct: null, usage });
  assert.deepEqual(patch.usage, usage);
  assert.equal('gradeStatus' in patch, false);
  assert.equal('status' in patch, false);
  assert.equal('correct' in patch, false, '讲解 done.correct 为 null 时不写回判定');
  assert.equal(patch.feedback, null);
});
