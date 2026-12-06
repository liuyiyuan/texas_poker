/** 前端视图类型：与 @poker/protocol 对齐的浏览器侧最小集（避免运行时依赖 zod） */

export interface CardT {
  r: number;
  s: string;
}

export interface SeatRow {
  seat: number;
  userId: string | null;
  nickname: string;
  isAI: boolean;
  stack: number;
  bet: number;
  status: string;
  hole: CardT[] | null;
  isTurn: boolean;
  aiStyle?: string | null;
  aiStyleLabel?: string | null;
}

export interface HandInfo {
  handId: string;
  street: string;
  board: CardT[];
  pot: number;
  betToCall: number;
  actingSeat: number | null;
  deadline: number;
}

export interface TableSnapshot {
  id: string;
  levelId: string;
  smallBlind: number;
  bigBlind: number;
  seats: SeatRow[];
  status: string;
}

export interface UserInfo {
  id: string;
  nickname: string;
  avatar: string | null;
  isGuest: boolean;
  locale: string;
  coins: string;
  createdAt: string;
}

export interface CoinStatusT {
  balance: string;
  giftClaimed: boolean;
  checkinClaimed: boolean;
  streak: number;
  nextResetAt: string;
}

export interface LevelT {
  id: string;
  name: string;
  smallBlind: string;
  bigBlind: string;
  minBuyIn: string;
  maxBuyIn: string;
  entryCoins: string;
  seatCount: number;
}

export interface ActionRequiredT {
  seat: number;
  handId: string;
  actions: string[];
  toCall: number;
  minRaiseTo: number | null;
  maxRaiseTo: number;
  deadline: number;
}

export interface SettleT {
  handId: string;
  reason: string;
  potTotal: number;
  deltas: Record<string, number>;
  finalStacks: Record<string, number>;
}
