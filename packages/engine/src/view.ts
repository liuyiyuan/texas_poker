import type { Card, HandState, PlayerState, SeatNo } from './types.ts';
import { seatOrder } from './hand.ts';

/**
 * 视角投影：唯一允许把牌局状态交给客户端/AI 的出口。
 * 硬约束：deck / deckIndex 永不出现在返回值里；他人底牌一律 null。
 */

export interface PlayerView {
  seat: SeatNo;
  id: string;
  isAI: boolean;
  stack: number;
  bet: number;
  contribution: number;
  status: PlayerState['status'];
  hole: Card[] | null;
  isTurn: boolean;
}

export interface HandView {
  handId: string;
  phase: HandState['phase'];
  street: HandState['street'];
  buttonSeat: SeatNo;
  sbSeat: SeatNo;
  bbSeat: SeatNo;
  board: Card[];
  pot: number;
  betToCall: number;
  minRaise: number;
  actingSeat: SeatNo | null;
  actionDeadline: number;
  players: PlayerView[];
  /** 摊牌揭示（仅 phase 为 DONE 且走到摊牌时有值） */
  reveals?: Array<{ seat: SeatNo; hole: Card[] }>;
}

export interface ViewOptions {
  /** 摊牌后为 true：由调用方在 hand.settled 之后广播结果时传入 */
  revealAll?: boolean;
}

export function view(state: HandState, viewerSeat: SeatNo | null, opts: ViewOptions = {}): HandView {
  const seats = seatOrder(state);
  const players: PlayerView[] = seats.map((seat) => {
    const p = state.players[seat];
    const canSee =
      opts.revealAll === true ||
      (viewerSeat !== null && p.seat === viewerSeat) ||
      p.hole.length === 0;
    return {
      seat: p.seat,
      id: p.id,
      isAI: p.isAI,
      stack: p.stack,
      bet: p.bet,
      contribution: p.contribution,
      status: p.status,
      hole: canSee ? p.hole.map((c) => ({ ...c })) : null,
      isTurn: state.actingSeat === seat,
    };
  });

  return {
    handId: state.handId,
    phase: state.phase,
    street: state.street,
    buttonSeat: state.buttonSeat,
    sbSeat: state.sbSeat,
    bbSeat: state.bbSeat,
    board: state.board.map((c) => ({ ...c })),
    pot: state.pot,
    betToCall: state.betToCall,
    minRaise: state.minRaise,
    actingSeat: state.actingSeat,
    actionDeadline: state.actionDeadline,
    players,
  };
}

/**
 * 给 AI 的输入：与真人视图严格同构（AI 不得读他人底牌 —— PRD §12 公平性要求）。
 */
export function aiView(state: HandState, aiSeat: SeatNo): HandView {
  return view(state, aiSeat);
}

/** 投影自检：返回泄漏项（为空表示安全）。revealed=true 表示本次是摊牌后广播。 */
export function auditView(view_: unknown, viewerSeat: SeatNo, revealed = false): string[] {
  const leaks: string[] = [];
  const json = JSON.stringify(view_);
  if (json.includes('"deck"')) leaks.push('deck leaked');
  if (json.includes('deckIndex')) leaks.push('deckIndex leaked');

  const v = view_ as HandView;
  for (const p of v.players ?? []) {
    if (p.seat !== viewerSeat && p.hole !== null && !revealed) {
      leaks.push(`hole leaked: seat ${p.seat}`);
    }
  }
  return leaks;
}
