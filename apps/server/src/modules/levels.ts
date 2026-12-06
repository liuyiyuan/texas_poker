import type { TableLevelView } from '../shared/protocol.ts';

export interface TableLevel {
  id: string;
  name: string;
  smallBlind: number;
  bigBlind: number;
  minBuyIn: number;
  maxBuyIn: number;
  entryCoins: number;
  seatCount: number;
}

/** 与 db/seed.sql 的 table_levels 保持一致（PRD §5.3.2） */
export const TABLE_LEVELS: TableLevel[] = [
  { id: 'L1', name: '新手桌', smallBlind: 1_000, bigBlind: 2_000, minBuyIn: 80_000, maxBuyIn: 200_000, entryCoins: 0, seatCount: 6 },
  { id: 'L2', name: '初级桌', smallBlind: 5_000, bigBlind: 10_000, minBuyIn: 400_000, maxBuyIn: 1_000_000, entryCoins: 1_000_000, seatCount: 6 },
  { id: 'L3', name: '中级桌', smallBlind: 25_000, bigBlind: 50_000, minBuyIn: 2_000_000, maxBuyIn: 5_000_000, entryCoins: 5_000_000, seatCount: 6 },
  { id: 'L4', name: '高级桌', smallBlind: 100_000, bigBlind: 200_000, minBuyIn: 8_000_000, maxBuyIn: 20_000_000, entryCoins: 20_000_000, seatCount: 6 },
  { id: 'L5', name: '精英桌', smallBlind: 500_000, bigBlind: 1_000_000, minBuyIn: 40_000_000, maxBuyIn: 100_000_000, entryCoins: 100_000_000, seatCount: 6 },
  { id: 'L6', name: '大师桌', smallBlind: 2_500_000, bigBlind: 5_000_000, minBuyIn: 200_000_000, maxBuyIn: 500_000_000, entryCoins: 500_000_000, seatCount: 6 },
  { id: 'L7', name: '传奇桌', smallBlind: 10_000_000, bigBlind: 20_000_000, minBuyIn: 800_000_000, maxBuyIn: 2_000_000_000, entryCoins: 2_000_000_000, seatCount: 6 },
];

export function findLevel(levelId: string): TableLevel | null {
  return TABLE_LEVELS.find((l) => l.id === levelId) ?? null;
}

export function toLevelView(l: TableLevel): TableLevelView {
  return {
    id: l.id,
    name: l.name,
    smallBlind: String(l.smallBlind),
    bigBlind: String(l.bigBlind),
    minBuyIn: String(l.minBuyIn),
    maxBuyIn: String(l.maxBuyIn),
    entryCoins: String(l.entryCoins),
    seatCount: l.seatCount,
  };
}
