/**
 * 牌局引擎类型定义。
 * 硬约束（ADR-001）：本包不允许 import 任何 IO 依赖（db/redis/http/Date.now/Math.random），
 * 时间与随机数一律由调用方注入 —— 这样引擎可确定性重放，也能整体迁入独立游戏服。
 */

export type Suit = 's' | 'h' | 'd' | 'c';

/** 2..10 直接对应点数，J=11 Q=12 K=13 A=14 */
export type Rank = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14;

export interface Card {
  r: Rank;
  s: Suit;
}

export type SeatNo = number;

export type Street = 'PREFLOP' | 'FLOP' | 'TURN' | 'RIVER';

export type PlayerStatus = 'ACTIVE' | 'FOLDED' | 'ALLIN' | 'OUT';

export type Phase = 'IDLE' | 'POST_BLINDS' | 'DEAL_HOLE' | 'BETTING' | 'SHOWDOWN' | 'SETTLE' | 'DONE';

export type ActionType = 'fold' | 'check' | 'call' | 'raise' | 'allin';

export interface PlayerState {
  seat: SeatNo;
  id: string;
  isAI: boolean;
  /** 当前剩余筹码 */
  stack: number;
  /** 本下注轮已投入（每轮结束清零） */
  bet: number;
  /** 本手累计投入（边池分层依据，永不回退） */
  contribution: number;
  hole: Card[];
  status: PlayerStatus;
  /** 本轮是否已行动（盲注不算行动，BB 保留 option） */
  hasActed: boolean;
  /** 本手最后一次行动的事件序号，用于加注权判定 */
  lastActedSeq: number;
}

export interface PotLayer {
  index: number;
  kind: 'MAIN' | 'SIDE';
  amount: number;
  eligible: SeatNo[];
  /** 该层对应的投入区间 [from, to] */
  from: number;
  to: number;
}

export interface HandConfig {
  handId: string;
  tableId: string;
  buttonSeat: SeatNo;
  smallBlind: number;
  bigBlind: number;
  players: Array<{ seat: SeatNo; id: string; stack: number; isAI?: boolean }>;
  /** 测试用固定牌堆（52 张完整牌堆或至少够用）；给定时不再洗牌 */
  deckOverride?: Card[];
  startSeq?: number;
}

export interface HandState {
  handId: string;
  tableId: string;
  phase: Phase;
  street: Street;
  buttonSeat: SeatNo;
  sbSeat: SeatNo;
  bbSeat: SeatNo;
  smallBlind: number;
  bigBlind: number;
  players: Record<number, PlayerState>;
  deck: Card[];
  deckIndex: number;
  board: Card[];
  /** 当前总底池 = Σ contribution */
  pot: number;
  /** 当前跟注额（本轮最高注） */
  betToCall: number;
  /** 最小加注幅度 */
  minRaise: number;
  /** 最近一次"完整加注"的事件序号；short all-in 不更新（ADR-002） */
  lastFullRaiseSeq: number;
  actingSeat: SeatNo | null;
  /** 由调用方写入（引擎不读时钟） */
  actionDeadline: number;
  seq: number;
  initialStacks: Record<number, number>;
  pots: PotLayer[];
  history: HandEvent[];
}

export interface HandEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface EngineError {
  code: string;
  message: string;
  seat?: SeatNo;
}

export type Command =
  | { type: 'ACTION'; seat: SeatNo; action: ActionType; amount?: number; actionId?: string }
  | { type: 'TIMEOUT'; seat: SeatNo };

export interface ReduceResult {
  state: HandState;
  events: HandEvent[];
  error?: EngineError;
}

export interface LegalActions {
  actions: ActionType[];
  toCall: number;
  /** 允许的最小加注目标（total），无加注权时为 null */
  minRaiseTo: number | null;
  maxRaiseTo: number;
  canRaise: boolean;
  isAllInPossible: boolean;
}
