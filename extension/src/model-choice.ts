import type { Choice } from './protocol';

// 项目自定义模型条目：带保存时的日常角色快照，用于判断管理器是否改过日常角色。
// 旧版本直接保存 Choice，没有 daily 快照。
export type SavedModelChoice = { choice: Choice; daily?: Choice | null };

export function isChoiceLike(value: unknown): value is Choice {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (item.provider === 'qoder' || item.provider === 'deepseek' || item.provider === 'api' || item.provider === 'workbuddy') &&
    typeof item.route === 'string' && typeof item.model === 'string';
}

export function parseSavedChoice(value: unknown): SavedModelChoice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>;
  if ('choice' in item) {
    if (!isChoiceLike(item.choice)) return undefined;
    if (!('daily' in item)) return { choice: item.choice };
    return { choice: item.choice, daily: isChoiceLike(item.daily) ? item.daily : null };
  }
  if (isChoiceLike(value)) return { choice: value };
  return undefined;
}

export function sameChoice(a: Choice | null | undefined, b: Choice | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.provider === b.provider && a.route === b.route && a.model === b.model;
}
