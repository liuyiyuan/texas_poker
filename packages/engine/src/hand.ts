import type {
  ActionType,
  Card,
  Command,
  EngineError,
  HandConfig,
  HandEvent,
  HandState,
  LegalActions,
  PlayerState,
  ReduceResult,
  SeatNo,
} from './types.ts';
import { createDeck, shuffle } from './cards.ts';
import { evaluate7, type HandRank } from './evaluator.ts';
import { allocatePots, buildPots, type Award, type PotEntry } from './sidepot.ts';

const MAX_STEPS = 40;

function err(code: string, message: string, seat?: SeatNo): EngineError {
  return { code, message, seat };
}

/** 已占用座位（升序） */
export function seatOrder(s: HandState): SeatNo[] {
  return Object.keys(s.players)
    .map((k) => Number(k))
    .filter((seat) => s.players[seat].status !== 'OUT')
    .sort((a, b) => a - b);
}

/** 从 from 起（含）顺时针找一个已占用座位 */
function nextOccupied(seats: SeatNo[], from: SeatNo): SeatNo {
  const sorted = [...seats].sort((a, b) => a - b);
  for (const seat of sorted) if (seat >= from) return seat;
  return sorted[0];
}

function orderFromButton(s: HandState): SeatNo[] {
  const seats = seatOrder(s);
  const idx = seats.indexOf(s.buttonSeat);
  if (idx === -1) return seats;
  return [...seats.slice(idx + 1), ...seats.slice(0, idx + 1)];
}

function livePlayers(s: HandState): PlayerState[] {
  return seatOrder(s)
    .map((seat) => s.players[seat])
    .filter((p) => p.status === 'ACTIVE' || p.status === 'ALLIN');
}

function actablePlayers(s: HandState): PlayerState[] {
  return livePlayers(s).filter((p) => p.status === 'ACTIVE' && p.stack > 0);
}

/** 还需要行动的玩家：未行动过（BB option），或已被加注超过 */
function needsToAct(p: PlayerState, s: HandState): boolean {
  return p.status === 'ACTIVE' && p.stack > 0 && (!p.hasActed || p.bet < s.betToCall);
}

function moveChips(p: PlayerState, amount: number): void {
  p.stack -= amount;
  p.bet += amount;
  p.contribution += amount;
}

// ---------------------------------------------------------------------------
// 开局
// ---------------------------------------------------------------------------

export function startHand(cfg: HandConfig, rng: () => number = Math.random): ReduceResult {
  const events: HandEvent[] = [];
  let seq = cfg.startSeq ?? 0;
  const push = (type: string, payload: Record<string, unknown>): number => {
    seq += 1;
    events.push({ seq, type, payload });
    return seq;
  };

  const players: Record<number, PlayerState> = {};
  for (const p of cfg.players) {
    if (p.stack <= 0) continue;
    players[p.seat] = {
      seat: p.seat,
      id: p.id,
      isAI: p.isAI ?? false,
      stack: p.stack,
      bet: 0,
      contribution: 0,
      hole: [],
      status: 'ACTIVE',
      hasActed: false,
      lastActedSeq: 0,
    };
  }

  const seats = Object.keys(players).map(Number).sort((a, b) => a - b);
  const state: HandState = {
    handId: cfg.handId,
    tableId: cfg.tableId,
    phase: 'IDLE',
    street: 'PREFLOP',
    buttonSeat: cfg.buttonSeat,
    sbSeat: -1,
    bbSeat: -1,
    smallBlind: cfg.smallBlind,
    bigBlind: cfg.bigBlind,
    players,
    deck: [],
    deckIndex: 0,
    board: [],
    pot: 0,
    betToCall: cfg.bigBlind,
    minRaise: cfg.bigBlind,
    lastFullRaiseSeq: 0,
    actingSeat: null,
    actionDeadline: 0,
    seq,
    initialStacks: {},
    pots: [],
    history: [],
  };

  if (seats.length < 2) {
    state.phase = 'DONE';
    return { state, events, error: err('HANDS_NEED_TWO_PLAYERS', '有效玩家不足 2 人') };
  }

  const buttonSeat = seats.includes(cfg.buttonSeat)
    ? cfg.buttonSeat
    : nextOccupied(seats, cfg.buttonSeat);
  const btnIdx = seats.indexOf(buttonSeat);
  const isHeadsUp = seats.length === 2;

  // 单挑：按钮位下小盲；3 人以上：按钮下家小盲
  const sbSeat = isHeadsUp ? buttonSeat : seats[(btnIdx + 1) % seats.length];
  const bbSeat = isHeadsUp ? seats[(btnIdx + 1) % seats.length] : seats[(btnIdx + 2) % seats.length];

  const deck = cfg.deckOverride ? [...cfg.deckOverride] : shuffle(createDeck(), rng);
  if (deck.length < seats.length * 2 + 8) {
    throw new Error(`牌堆不足: ${deck.length}`);
  }

  state.buttonSeat = buttonSeat;
  state.sbSeat = sbSeat;
  state.bbSeat = bbSeat;
  state.deck = deck;
  state.initialStacks = Object.fromEntries(seats.map((s) => [s, players[s].stack]));

  push('hand.started', {
    handId: cfg.handId,
    buttonSeat,
    sbSeat,
    bbSeat,
    smallBlind: cfg.smallBlind,
    bigBlind: cfg.bigBlind,
    stacks: state.initialStacks,
  });

  // 下盲注（短筹码自动全下）
  for (const [seat, blind] of [
    [sbSeat, cfg.smallBlind],
    [bbSeat, cfg.bigBlind],
  ] as Array<[number, number]>) {
    const p = players[seat];
    const amount = Math.min(blind, p.stack);
    moveChips(p, amount);
    if (p.stack === 0) p.status = 'ALLIN';
    push('blind.posted', { seat, amount, allIn: p.status === 'ALLIN', blind: seat === sbSeat ? 'SB' : 'BB' });
  }

  state.pot = seats.reduce((sum, seat) => sum + players[seat].contribution, 0);
  // betToCall 取名义大盲；短码 BB 的下注不足额按名义值处理（M1 简化，见 docs/detail-design.md §3）
  state.betToCall = cfg.bigBlind;
  state.minRaise = cfg.bigBlind;

  // 发底牌：从 SB 起顺时针，两轮
  const dealOrder: number[] = [];
  const sbIdx = seats.indexOf(sbSeat);
  for (let i = 0; i < seats.length; i++) dealOrder.push(seats[(sbIdx + i) % seats.length]);
  for (let round = 0; round < 2; round++) {
    for (const seat of dealOrder) {
      players[seat].hole.push(deck[state.deckIndex++]);
    }
  }
  for (const seat of seats) {
    // 事件中不带牌面：底牌只存在于 state，由 view() 按视角投影
    push('hole.dealt', { seat, count: 2 });
  }

  state.phase = 'BETTING';
  state.street = 'PREFLOP';
  state.lastFullRaiseSeq = seq;
  state.actingSeat = bbSeat; // 先定位到大盲，advance 会从其后找第一个待行动者
  advance(state, push);

  state.seq = seq;
  state.history.push(...events);
  return { state, events };
}

// ---------------------------------------------------------------------------
// 命令入口
// ---------------------------------------------------------------------------

export function applyCommand(state: HandState, cmd: Command): ReduceResult {
  if (state.phase === 'DONE') {
    return { state, events: [], error: err('HAND_OVER', '本手已结束') };
  }

  const s = structuredClone(state);
  const events: HandEvent[] = [];
  let seq = s.seq;
  const push = (type: string, payload: Record<string, unknown>): number => {
    seq += 1;
    events.push({ seq, type, payload });
    return seq;
  };

  if (cmd.type !== 'ACTION' && cmd.type !== 'TIMEOUT') {
    return { state, events: [], error: err('BAD_COMMAND', '未知命令') };
  }

  if (s.phase !== 'BETTING' || s.actingSeat !== cmd.seat) {
    return { state, events: [], error: err('NOT_YOUR_TURN', '未轮到该玩家行动', cmd.seat) };
  }

  const p = s.players[cmd.seat];
  if (!p || p.status !== 'ACTIVE' || p.stack <= 0) {
    return { state, events: [], error: err('NOT_ACTING', '该玩家不在可行动状态', cmd.seat) };
  }

  let action: ActionType;
  let amount: number | undefined;
  if (cmd.type === 'TIMEOUT') {
    // 能过牌则过牌，否则弃牌（FR-GAME-11）
    action = p.bet === s.betToCall ? 'check' : 'fold';
  } else {
    action = cmd.action;
    amount = cmd.amount;
    if (cmd.action === 'raise' && (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0)) {
      return { state, events: [], error: err('ILLEGAL_AMOUNT', '加注额非法', cmd.seat) };
    }
  }

  const actionError = applyAction(s, p, action, amount, push);
  if (actionError) return { state, events: [], error: actionError };

  advance(s, push);

  s.seq = seq;
  s.history.push(...events);
  return { state: s, events };
}

// ---------------------------------------------------------------------------
// 动作应用
// ---------------------------------------------------------------------------

function applyAction(
  s: HandState,
  p: PlayerState,
  action: ActionType,
  amount: number | undefined,
  push: (type: string, payload: Record<string, unknown>) => number,
): EngineError | null {
  const toCall = Math.max(0, s.betToCall - p.bet);
  const maxTo = p.bet + p.stack;

  switch (action) {
    case 'fold': {
      p.status = 'FOLDED';
      p.hasActed = true;
      const eSeq = push('action.taken', { seat: p.seat, action, pot: s.pot, stack: p.stack });
      p.lastActedSeq = eSeq;
      return null;
    }

    case 'check': {
      if (p.bet !== s.betToCall) return err('ILLEGAL_ACTION', '有未跟注额，不能过牌', p.seat);
      p.hasActed = true;
      const eSeq = push('action.taken', { seat: p.seat, action, pot: s.pot, stack: p.stack });
      p.lastActedSeq = eSeq;
      return null;
    }

    case 'call': {
      if (toCall <= 0) return err('NOTHING_TO_CALL', '当前无需跟注', p.seat);
      const pay = Math.min(toCall, p.stack);
      moveChips(p, pay);
      s.pot += pay;
      if (p.stack === 0) p.status = 'ALLIN';
      p.hasActed = true;
      const eSeq = push('action.taken', {
        seat: p.seat,
        action,
        amount: pay,
        allIn: p.status === 'ALLIN',
        pot: s.pot,
        stack: p.stack,
      });
      p.lastActedSeq = eSeq;
      return null;
    }

    case 'raise':
    case 'allin': {
      const target = action === 'allin' ? maxTo : (amount as number);

      if (target > maxTo) return err('ILLEGAL_AMOUNT', '超出持有筹码', p.seat);

      // 全下但不足跟注额 → 视为"跟注全下"
      if (target <= s.betToCall) {
        if (action === 'raise') return err('ILLEGAL_AMOUNT', '加注额必须高于当前跟注额', p.seat);
        const pay = p.stack;
        moveChips(p, pay);
        s.pot += pay;
        p.status = 'ALLIN';
        p.hasActed = true;
        const eSeq0 = push('action.taken', {
          seat: p.seat,
          action: 'call',
          amount: pay,
          allIn: true,
          pot: s.pot,
          stack: p.stack,
        });
        p.lastActedSeq = eSeq0;
        return null;
      }

      // 加注权：short all-in 不重开（ADR-002）
      if (p.lastActedSeq > s.lastFullRaiseSeq) {
        return err('NO_RAISE_RIGHT', '当前没有加注权（仅可跟注或弃牌）', p.seat);
      }

      const raiseSize = target - s.betToCall;
      const isAllIn = target === maxTo;
      if (raiseSize < s.minRaise && !isAllIn) {
        return err('ILLEGAL_AMOUNT', `最小加注到 ${s.betToCall + s.minRaise}`, p.seat);
      }

      const pay = target - p.bet;
      moveChips(p, pay);
      s.pot += pay;
      if (p.stack === 0) p.status = 'ALLIN';
      p.bet = target;
      s.betToCall = target;

      const isFullRaise = raiseSize >= s.minRaise;
      if (isFullRaise) s.minRaise = raiseSize;

      p.hasActed = true;
      const eSeq = push('action.taken', {
        seat: p.seat,
        action: action === 'allin' ? 'allin' : 'raise',
        amount: target,
        allIn: p.status === 'ALLIN',
        fullRaise: isFullRaise,
        pot: s.pot,
        stack: p.stack,
        betToCall: s.betToCall,
      });
      p.lastActedSeq = eSeq;
      if (isFullRaise) s.lastFullRaiseSeq = eSeq;
      return null;
    }

    default:
      return err('BAD_ACTION', '未知动作', p.seat);
  }
}

// ---------------------------------------------------------------------------
// 推进：下注轮 → 下一条街 → 摊牌 / 结算
// ---------------------------------------------------------------------------

function nextPendingSeat(s: HandState, from: SeatNo, pending: Set<SeatNo>): SeatNo | null {
  const seats = seatOrder(s);
  if (seats.length === 0) return null;
  const idx = seats.indexOf(from);
  const start = idx === -1 ? -1 : idx;
  for (let i = 1; i <= seats.length; i++) {
    const seat = seats[(start + i) % seats.length];
    if (pending.has(seat)) return seat;
  }
  return null;
}

function collectBets(s: HandState): void {
  for (const seat of seatOrder(s)) {
    const p = s.players[seat];
    p.bet = 0;
    p.hasActed = false;
  }
  s.betToCall = 0;
  s.minRaise = s.bigBlind;
  s.lastFullRaiseSeq = s.seq;
}

function dealNextStreet(s: HandState, push: (t: string, p: Record<string, unknown>) => number): void {
  const next = s.street === 'PREFLOP' ? 'FLOP' : s.street === 'FLOP' ? 'TURN' : 'RIVER';
  s.deckIndex += 1; // burn
  const count = next === 'FLOP' ? 3 : 1;
  const cards: Card[] = s.deck.slice(s.deckIndex, s.deckIndex + count);
  if (cards.length < count) throw new Error('牌堆不足，无法发公共牌');
  s.deckIndex += count;
  s.board.push(...cards);
  s.street = next;
  push('street.advanced', { street: next, board: s.board.map((c) => `${c.r}${c.s}`) });
}

function advance(s: HandState, push: (t: string, p: Record<string, unknown>) => number): void {
  for (let step = 0; step < MAX_STEPS; step++) {
    const live = livePlayers(s);

    // 只剩一人（其余全弃牌）→ 立即结算，不发剩余公共牌（FR-GAME-14）
    if (live.length <= 1) {
      settle(s, push, live.length === 1 ? 'LAST_PLAYER' : 'CANCELLED', {});
      return;
    }

    const actable = actablePlayers(s);
    const pending = new Set<SeatNo>();
    for (const p of actable) if (needsToAct(p, s)) pending.add(p.seat);

    if (pending.size > 0) {
      const seat = nextPendingSeat(s, s.actingSeat ?? s.buttonSeat, pending);
      if (seat === null) {
        // 理论上不可达：有人该行动但找不到 → 按下注轮结束处理，避免死锁
        collectBets(s);
        continue;
      }
      s.actingSeat = seat;
      s.actionDeadline = 0; // 由调用方写入真实 deadline
      return;
    }

    // 本轮结束
    collectBets(s);
    if (s.street === 'RIVER') {
      showdown(s, push);
      return;
    }
    dealNextStreet(s, push);
    s.actingSeat = s.buttonSeat; // 新街从按钮下家开始
  }
  // 兜底：步数耗尽，按当前状态摊牌，避免房间卡死
  showdown(s, push);
}

function showdown(s: HandState, push: (t: string, p: Record<string, unknown>) => number): void {
  const live = livePlayers(s);
  const ranks: Record<number, HandRank> = {};
  const reveals: Array<Record<string, unknown>> = [];
  for (const p of live) {
    const rank = evaluate7([...p.hole, ...s.board]);
    ranks[p.seat] = rank;
    reveals.push({ seat: p.seat, hole: p.hole.map((c) => `${c.r}${c.s}`), rank });
  }
  push('showdown.revealed', { reveals });
  settle(s, push, 'SHOWDOWN', ranks);
}

function settle(
  s: HandState,
  push: (t: string, p: Record<string, unknown>) => number,
  reason: 'SHOWDOWN' | 'LAST_PLAYER' | 'CANCELLED',
  ranks: Record<number, HandRank>,
): void {
  const entries: PotEntry[] = seatOrder(s).map((seat) => {
    const p = s.players[seat];
    return { seat, contribution: p.contribution, folded: p.status === 'FOLDED' };
  });

  const layers = buildPots(entries);
  const awards: Award[] = allocatePots(layers, entries, ranks, orderFromButton(s));

  for (const a of awards) s.players[a.seat].stack += a.amount;

  const finalStacks: Record<number, number> = {};
  const netDeltas: Record<number, number> = {};
  for (const seat of seatOrder(s)) {
    finalStacks[seat] = s.players[seat].stack;
    netDeltas[seat] = s.players[seat].stack - s.initialStacks[seat];
  }

  s.pots = layers;
  s.phase = 'DONE';
  s.actingSeat = null;

  push('hand.settled', {
    reason,
    potTotal: s.pot,
    pots: layers,
    awards,
    deltas: netDeltas,
    finalStacks,
  });
}

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

export function legalActions(s: HandState, seat: SeatNo): LegalActions {
  const p = s.players[seat];
  const empty: LegalActions = {
    actions: [],
    toCall: 0,
    minRaiseTo: null,
    maxRaiseTo: 0,
    canRaise: false,
    isAllInPossible: false,
  };
  if (!p || s.phase !== 'BETTING' || s.actingSeat !== seat || p.status !== 'ACTIVE') return empty;

  const toCall = Math.max(0, s.betToCall - p.bet);
  const maxRaiseTo = p.bet + p.stack;
  const rawMinRaiseTo = s.betToCall + s.minRaise;
  const hasRaiseRight = p.lastActedSeq <= s.lastFullRaiseSeq;
  const canRaise = hasRaiseRight && maxRaiseTo > s.betToCall;

  const actions: ActionType[] = ['fold'];
  if (toCall === 0) actions.push('check');
  if (toCall > 0 && p.stack > 0) actions.push('call');
  if (canRaise && maxRaiseTo >= rawMinRaiseTo) actions.push('raise');
  // 全下只有在"够不到跟注额"（等于跟注全下）或"有加注权"时才合法
  const canAllIn = p.stack > 0 && (maxRaiseTo <= s.betToCall || canRaise);
  if (canAllIn) actions.push('allin');

  return {
    actions,
    toCall: Math.min(toCall, p.stack),
    minRaiseTo: canRaise ? Math.min(rawMinRaiseTo, maxRaiseTo) : null,
    maxRaiseTo,
    canRaise,
    isAllInPossible: canAllIn,
  };
}

/** 筹码守恒校验：结束时 Σ终态筹码 必须等于 Σ初始筹码，且 Σ层底池 等于 Σ投入 */
export function verifyConservation(s: HandState): {
  ok: boolean;
  initialTotal: number;
  finalTotal: number;
  potTotal: number;
  layersTotal: number;
} {
  const seats = seatOrder(s);
  const initialTotal = seats.reduce((sum, seat) => sum + (s.initialStacks[seat] ?? 0), 0);
  const finalTotal = seats.reduce((sum, seat) => sum + s.players[seat].stack, 0);
  const potTotal = seats.reduce((sum, seat) => sum + s.players[seat].contribution, 0);
  const layersTotal = s.pots.reduce((sum, layer) => sum + layer.amount, 0);
  const ok = s.phase === 'DONE'
    ? initialTotal === finalTotal && potTotal === layersTotal && s.pot === potTotal
    : initialTotal === finalTotal + s.pot;
  return { ok, initialTotal, finalTotal, potTotal, layersTotal };
}

export { orderFromButton };
