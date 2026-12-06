import type { Card, Rank, Suit } from './types.ts';

export const SUITS: Suit[] = ['s', 'h', 'd', 'c'];
export const RANKS: Rank[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

const RANK_TO_CHAR: Record<number, string> = {
  2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
  10: 'T', 11: 'J', 12: 'Q', 13: 'K', 14: 'A',
};

const CHAR_TO_RANK: Record<string, Rank> = {
  '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
  T: 10, J: 11, Q: 12, K: 13, A: 14,
};

/** 'As' | 'Td' | '9h' -> Card */
export function parseCard(text: string): Card {
  if (text.length !== 2) throw new Error(`bad card: ${text}`);
  const r = CHAR_TO_RANK[text[0].toUpperCase()];
  const s = text[1].toLowerCase() as Suit;
  if (!r || !SUITS.includes(s)) throw new Error(`bad card: ${text}`);
  return { r, s };
}

export function parseCards(text: string): Card[] {
  return text
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(parseCard);
}

export function formatCard(c: Card): string {
  return `${RANK_TO_CHAR[c.r]}${c.s}`;
}

export function createDeck(): Card[] {
  const deck: Card[] = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ r, s });
  return deck;
}

/**
 * Fisher–Yates 洗牌。rng 由调用方注入（生产用 CSPRNG，测试用固定序列）。
 * 返回新数组，不修改入参。
 */
export function shuffle(deck: Card[], rng: () => number): Card[] {
  const out = [...deck];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out;
}

/** 确定性 RNG（仅测试用；生产由服务端传入 crypto 实现） */
export function seededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
