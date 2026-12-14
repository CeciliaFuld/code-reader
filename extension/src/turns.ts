import type { Conversation, Done, HistoryItem, PanelTurn } from './protocol';

// 对话分页只返回最新一页；已加载的较早轮次在重载后必须保留，否则旧题评分会被旧数据覆盖。
export function mergeLatestConversation(
  previous: Conversation | undefined | null,
  data: Conversation | null,
  pageSize: number,
): Conversation | null {
  if (!data) return data;
  if (!previous || previous.id !== data.id || previous.turns.length <= pageSize) return data;
  const ids = new Set(data.turns.map(turn => turn.id));
  const older = previous.turns.filter(turn => !ids.has(turn.id));
  if (!older.length) return data;
  return {
    ...data,
    turns: [...older, ...data.turns],
    hasMore: previous.hasMore ?? data.hasMore,
  };
}

// 服务端返回的旧页优先覆盖已存在的同 id 轮次（例如期间完成的评分），再按原顺序接回，避免重复与回退。
export function mergeOlderPage(current: Conversation, page: Conversation): Conversation {
  const fresh = new Map(page.turns.map(turn => [turn.id, turn]));
  const known = new Set(current.turns.map(turn => turn.id));
  const refreshed = current.turns.map(turn => fresh.get(turn.id) ?? turn);
  const older = page.turns.filter(turn => !known.has(turn.id));
  return {
    ...current,
    turns: [...older, ...refreshed],
    hasMore: page.hasMore,
    ...(page.turnCount !== undefined ? { turnCount: page.turnCount } : {}),
  };
}

// 把本轮最新结果写回已加载轮次；没有对应 id（例如新讲解尚未进入列表）时保持原样，等重载补齐。
export function patchConversationTurn(
  conversation: Conversation | null | undefined,
  ids: string[],
  patch: Partial<HistoryItem>,
): Conversation | null | undefined {
  if (!conversation || !ids.length) return conversation;
  const wanted = new Set(ids);
  let changed = false;
  const turns = conversation.turns.map(turn => {
    if (!wanted.has(turn.id)) return turn;
    changed = true;
    return { ...turn, ...patch };
  });
  return changed ? { ...conversation, turns } : conversation;
}

// 本轮终局字段合并回 operation.turn 对应轮次时使用的补丁。
// 讲解保持原 status 由重载更新；评分只更新评分字段，不改讲解本身的 status。
export function turnPatch(target: 'body' | 'feedback', turn: PanelTurn, done: Done): Partial<HistoryItem> {
  const patch: Partial<HistoryItem> = {};
  // 评分未完成且没有任何流式反馈时（例如等待确认阶段被取消），保留原反馈，避免把旧内容抹成空。
  const keepFeedback = target === 'feedback' && done.status !== 'completed' && !turn.feedback;
  if (turn.feedback !== undefined && !keepFeedback) patch.feedback = turn.feedback;
  if (turn.studentAnswer !== undefined) patch.studentAnswer = turn.studentAnswer;
  if (turn.answered !== undefined) patch.answered = turn.answered;
  if (turn.revealed !== undefined) patch.revealed = turn.revealed;
  if (turn.quiz !== undefined) patch.quiz = turn.quiz;
  if (turn.usage !== undefined) patch.usage = turn.usage;
  if (turn.gradeUsage !== undefined) patch.gradeUsage = turn.gradeUsage;
  if (target === 'feedback') {
    // 评分里 null 表示“已完成但未能判定”，不能退回上一次的 correct；缺字段时才保留现有值。
    patch.correct = done.correct !== undefined ? done.correct : turn.correct;
    patch.gradeStatus = done.status === 'completed' ? 'completed' : done.status === 'cancelled' ? 'cancelled' : 'failed';
    patch.answered = true;
    if (done.usage !== undefined) patch.gradeUsage = done.usage;
  } else {
    const correct = done.correct ?? turn.correct;
    if (correct !== undefined) patch.correct = correct;
    if (done.usage !== undefined) patch.usage = done.usage;
  }
  return patch;
}
