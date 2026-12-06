import type { Card } from './types.ts';

/**
 * 牌力：
 * 8 同花顺 / 7 四条 / 6 葫芦 / 5 同花 / 4 顺子 / 3 三条 / 2 两对 / 1 一对 / 0 高牌
 */
export const HAND_CATEGORY_NAMES = [
  'high_card',
  'pair',
  'two_pair',
  'three_of_a_kind',
  'straight',
  'flush',
  'full_house',
  'four_of_a_kind',
  'straight_flush',
] as const;

export interface HandRank {
  /** 0..8 */
  category: number;
  /** 用于同类别比较的点数序列，降序 */
  ranks: number[];
  /** i18n key，如 hand.pair */
  nameKey: string;
}

function makeRank(category: number, ranks: number[]): HandRank {
  return { category, ranks, nameKey: `hand.${HAND_CATEGORY_NAMES[category]}` };
}

/** 评估恰好 5 张牌 */
export function evaluate5(cards: Card[]): HandRank {
  if (cards.length !== 5) throw new Error('evaluate5 requires 5 cards');

  const ranks = cards.map((c) => c.r).sort((a, b) => b - a);
  const isFlush = cards.every((c) => c.s === cards[0].s);

  const counts = new Map<number, number>();
  for (const r of ranks) counts.set(r, (counts.get(r) ?? 0) + 1);

  // 先按数量降序，再按点数降序：groups[0] 是主牌型
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const uniq = [...counts.keys()].sort((a, b) => b - a);

  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
    else if (uniq[0] === 14 && uniq[1] === 5) straightHigh = 5; // A-5 轮子顺
  }

  if (isFlush && straightHigh > 0) return makeRank(8, [straightHigh]);
  if (groups[0][1] === 4) return makeRank(7, [groups[0][0], groups[1][0]]);
  if (groups[0][1] === 3 && groups[1][1] === 2) return makeRank(6, [groups[0][0], groups[1][0]]);
  if (isFlush) return makeRank(5, uniq);
  if (straightHigh > 0) return makeRank(4, [straightHigh]);
  if (groups[0][1] === 3) {
    return makeRank(3, [groups[0][0], groups[1][0], groups[2][0]]);
  }
  if (groups[0][1] === 2 && groups[1][1] === 2) {
    return makeRank(2, [groups[0][0], groups[1][0], groups[2][0]]);
  }
  if (groups[0][1] === 2) {
    return makeRank(1, [groups[0][0], groups[1][0], groups[2][0], groups[3][0]]);
  }
  return makeRank(0, uniq);
}

/** 比较两个牌力：>0 表示 a 更强 */
export function compareHands(a: HandRank, b: HandRank): number {
  if (a.category !== b.category) return a.category - b.category;
  const n = Math.max(a.ranks.length, b.ranks.length);
  for (let i = 0; i < n; i++) {
    const ra = a.ranks[i] ?? 0;
    const rb = b.ranks[i] ?? 0;
    if (ra !== rb) return ra - rb;
  }
  return 0;
}

/** 从 5~7 张牌里取最强 5 张（21 组合暴力枚举，实测足够快） */
export function evaluate7(cards: Card[]): HandRank {
  const n = cards.length;
  if (n < 5 || n > 7) throw new Error('evaluate7 requires 5..7 cards');
  if (n === 5) return evaluate5(cards);

  let best: HandRank | null = null;
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            const h = evaluate5([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (best === null || compareHands(h, best) > 0) best = h;
          }
        }
      }
    }
  }
  return best as HandRank;
}

/** 便于日志/测试的可读文本（不用于 UI，UI 用 nameKey + ranks 本地化） */
export function describeHand(h: HandRank): string {
  return `${HAND_CATEGORY_NAMES[h.category]}(${h.ranks.join(',')})`;
}
