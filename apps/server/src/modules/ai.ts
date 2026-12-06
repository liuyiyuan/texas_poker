/**
 * AI 玩家决策（PRD §5.5）。
 *
 * 硬约束：本模块只接受 `AiObservation` —— 它由引擎的 `view()` 投影而来，
 * 因此 AI 看不到任何对手底牌，也看不到牌堆。读牌/随机性全部在服务端完成。
 *
 * 风格参数来自 PRD 表格：入池率(VPIP)、激进度(PFR)、诈唬率；难度影响抽样数与失误率。
 */
import {
  compareHands,
  evaluate7,
  legalActions,
  seededRng,
  type Card,
  type HandState,
  type HandView,
  type LegalActions,
  type Rank,
  type Street,
} from '../shared/engine.ts';

export type AiStyle = 'ROCK' | 'TAG' | 'LAG' | 'MANIAC' | 'CALLING_STATION';
export type AiDifficulty = 'EASY' | 'NORMAL' | 'HARD';

export const STYLE_PARAMS: Record<AiStyle, { vpip: number; pfr: number; aggr: number; bluff: number; label: string }> = {
  ROCK: { vpip: 0.16, pfr: 0.11, aggr: 0.3, bluff: 0.02, label: '稳健型' },
  TAG: { vpip: 0.27, pfr: 0.21, aggr: 0.55, bluff: 0.1, label: '紧凶型' },
  LAG: { vpip: 0.43, pfr: 0.33, aggr: 0.8, bluff: 0.22, label: '松凶型' },
  MANIAC: { vpip: 0.66, pfr: 0.52, aggr: 0.95, bluff: 0.4, label: '疯狂型' },
  CALLING_STATION: { vpip: 0.56, pfr: 0.06, aggr: 0.08, bluff: 0.01, label: '跟注站' },
};

const DIFFICULTY: Record<AiDifficulty, { mistake: number; samples: number; discipline: number }> = {
  EASY: { mistake: 0.2, samples: 40, discipline: 0.8 },
  NORMAL: { mistake: 0.06, samples: 80, discipline: 1 },
  HARD: { mistake: 0, samples: 140, discipline: 1.15 },
};

export interface AiObservation {
  seat: number;
  /** 只有自己的两张底牌 */
  hole: Card[];
  board: Card[];
  street: Street;
  pot: number;
  toCall: number;
  bigBlind: number;
  stack: number;
  /** 未弃牌且仍有筹码的对手数（不含自己） */
  activeOpponents: number;
  position: 'EARLY' | 'MID' | 'LATE' | 'BLINDS';
  legal: LegalActions;
}

export interface AiDecision {
  action: 'fold' | 'check' | 'call' | 'raise' | 'allin';
  amount?: number;
}

// ---------------------------------------------------------------------------
// 起手牌强度：169 类 + Chen 公式 → 0..1 百分位（1 = 最强）
// ---------------------------------------------------------------------------

const RANK_VALUE: Record<number, number> = { 14: 10, 13: 8, 12: 7, 11: 6 };
const allRanks: Rank[] = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];

function chenScore(a: Rank, b: Rank, suited: boolean): number {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  const hiPoints = RANK_VALUE[hi] ?? hi / 2;

  if (a === b) return Math.max(5, hiPoints * 2);

  let score = hiPoints;
  if (suited) score += 2;
  const gap = hi - lo - 1;
  if (gap === 1) score -= 1;
  else if (gap === 2) score -= 2;
  else if (gap === 3) score -= 4;
  else if (gap >= 4) score -= 5;
  if (gap <= 1 && hi < 12) score += 1; // 连张成顺概率加成
  return score;
}

interface HandClass {
  key: string;
  score: number;
}

const HAND_CLASSES: HandClass[] = (() => {
  const list: HandClass[] = [];
  for (let i = 0; i < allRanks.length; i++) {
    for (let j = i; j < allRanks.length; j++) {
      const hi = allRanks[j];
      const lo = allRanks[i];
      if (hi === lo) {
        list.push({ key: `${hi}${hi}`, score: chenScore(hi, lo, false) });
        continue;
      }
      list.push({ key: `${hi}s${lo}s`, score: chenScore(hi, lo, true) });
      list.push({ key: `${hi}o${lo}o`, score: chenScore(hi, lo, false) });
    }
  }
  return list.sort((x, y) => y.score - x.score);
})();

const CLASS_BY_KEY = new Map(HAND_CLASSES.map((c, index) => [c.key, index]));

/** 0..1：1 = AA，0 = 72o */
export function preflopPercentile(hole: Card[]): number {
  if (hole.length < 2) return 0;
  const [a, b] = hole;
  const hi = Math.max(a.r, b.r);
  const lo = Math.min(a.r, b.r);
  const suited = a.s === b.s;
  const key = hi === lo ? `${hi}${hi}` : suited ? `${hi}s${lo}s` : `${hi}o${lo}o`;
  const index = CLASS_BY_KEY.get(key) ?? HAND_CLASSES.length - 1;
  return 1 - index / (HAND_CLASSES.length - 1);
}

// ---------------------------------------------------------------------------
// 观察数据（只来自投影视图）
// ---------------------------------------------------------------------------

function positionOf(view: HandView, seat: number): AiObservation['position'] {
  // 以座位相对按钮的位置做粗略分区：按钮/盲注 ≈ 后位，前两位 ≈ 前位
  const seats = view.players.map((p) => p.seat).sort((a, b) => a - b);
  const btnIdx = seats.indexOf(view.buttonSeat);
  const myIdx = seats.indexOf(seat);
  if (btnIdx < 0 || myIdx < 0) return 'MID';
  const rel = (myIdx - btnIdx + seats.length) % seats.length; // 0=按钮 1=SB ...
  if (rel === 0 || rel === 1 || rel === 2) return 'LATE';
  if (rel >= seats.length - 2) return 'EARLY';
  return 'MID';
}

export function observeForAI(view: HandView, seat: number, legal: LegalActions, bigBlind: number): AiObservation {
  const me = view.players.find((p) => p.seat === seat);
  const opponents = view.players.filter((p) => p.seat !== seat && (p.status === 'ACTIVE' || p.status === 'ALLIN'));
  return {
    seat,
    hole: me?.hole ? [...me.hole] : [],
    board: [...view.board],
    street: view.street,
    pot: view.pot,
    toCall: legal.toCall,
    bigBlind: Math.max(1, bigBlind),
    stack: me?.stack ?? 0,
    activeOpponents: opponents.length,
    position: positionOf(view, seat),
    legal,
  };
}

/** 从引擎视图构造观察数据（AI 的唯一输入口） */
export function observeFromEngine(
  state: HandState,
  seat: number,
  view: HandView,
  bigBlind: number,
): AiObservation {
  return observeForAI(view, seat, legalActions(state, seat), bigBlind);
}

// ---------------------------------------------------------------------------
// 胜率估算（蒙特卡洛，只用已知信息）
// ---------------------------------------------------------------------------

function fullDeck(): Card[] {
  const suits = ['s', 'h', 'd', 'c'] as const;
  const deck: Card[] = [];
  for (const s of suits) for (const r of allRanks) deck.push({ r, s });
  return deck;
}

export function estimateEquity(obs: AiObservation, samples: number, rng: () => number): number {
  const known = new Set([...obs.hole, ...obs.board].map((c) => `${c.r}${c.s}`));
  const deck = fullDeck().filter((c) => !known.has(`${c.r}${c.s}`));

  if (obs.hole.length < 2) return 0;

  let wins = 0;
  let ties = 0;
  const need = 5 - obs.board.length;
  const oppCount = Math.max(1, Math.min(5, obs.activeOpponents));

  for (let n = 0; n < samples; n++) {
    const pool = [...deck];
    // 洗出对手手牌 + 补公共牌
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    let idx = 0;
    const runout: Card[] = [];
    for (let i = 0; i < need; i++) runout.push(pool[idx++]);
    const board = [...obs.board, ...runout];
    const mine = evaluate7([...obs.hole, ...board]);

    let beaten = false;
    let tie = false;
    for (let o = 0; o < oppCount; o++) {
      const oppHole = [pool[idx++], pool[idx++]];
      const opp = evaluate7([...oppHole, ...board]);
      const cmp = compareHands(opp, mine);
      if (cmp > 0) {
        beaten = true;
        break;
      }
      if (cmp === 0) tie = true;
    }
    if (beaten) continue;
    if (tie) ties++;
    else wins++;
  }

  const total = wins + ties / 2;
  return Math.max(0, Math.min(1, total / Math.max(1, samples)));
}

// ---------------------------------------------------------------------------
// 决策
// ---------------------------------------------------------------------------

function clampRaise(obs: AiObservation, target: number): number {
  const legal = obs.legal;
  const min = legal.minRaiseTo ?? obs.toCall + obs.bigBlind;
  const max = legal.maxRaiseTo;
  const rounded = Math.round(target / obs.bigBlind) * obs.bigBlind;
  return Math.max(min, Math.min(max, rounded));
}

function positionBonus(pos: AiObservation['position']): number {
  if (pos === 'LATE') return 0.06;
  if (pos === 'MID') return 0.02;
  if (pos === 'BLINDS') return 0.03;
  return 0;
}

export function decide(obs: AiObservation, style: AiStyle, difficulty: AiDifficulty, rng: () => number = Math.random): AiDecision {
  const params = STYLE_PARAMS[style];
  const diff = DIFFICULTY[difficulty];
  const l = obs.legal;
  const canRaise = l.canRaise && l.actions.includes('raise');
  const canCheck = l.actions.includes('check');
  const canCall = l.actions.includes('call');

  const fallback: AiDecision = canCheck
    ? { action: 'check' }
    : canCall
      ? { action: 'call' }
      : { action: 'fold' };

  // 简单难度会有一定比例的"失误"：随机选一个合法动作
  if (rng() < diff.mistake) {
    const pool = l.actions.filter((a) => a !== 'allin');
    const pick = pool[Math.floor(rng() * pool.length)] ?? 'fold';
    if (pick === 'raise' && l.minRaiseTo !== null) return { action: 'raise', amount: clampRaise(obs, l.minRaiseTo) };
    return { action: pick };
  }

  if (obs.street === 'PREFLOP') {
    const pct = preflopPercentile(obs.hole);
    // 单挑（1 个对手）时按钮位开池范围要宽得多，否则真人会一直看到 AI 弃牌
    const headsUp = obs.activeOpponents === 1;
    const baseVpip = headsUp ? Math.max(params.vpip, 0.75) : params.vpip;
    const basePfr = headsUp ? Math.max(params.pfr, 0.45) : params.pfr;
    const target = Math.min(0.95, baseVpip + positionBonus(obs.position));
    const wantsIn = pct >= 1 - target;

    if (!wantsIn) {
      // 能过牌就过牌（大盲 option，不算入池）；否则弃牌
      return canCheck ? { action: 'check' } : { action: 'fold' };
    }
    // 加注范围直接用 PFR 百分位，保证"加注率"与参数一致
    const raiseTarget = Math.min(0.95, basePfr + positionBonus(obs.position) * 0.5);
    const wantsRaise = pct >= 1 - raiseTarget;
    if (canRaise && wantsRaise) {
      const open = obs.bigBlind * (2.5 + rng());
      return { action: 'raise', amount: clampRaise(obs, open) };
    }
    return canCheck ? { action: 'check' } : { action: 'call' };
  }

  // 翻后：胜率 vs 底池赔率
  const equity = estimateEquity(obs, diff.samples, rng);
  const toCall = obs.toCall;
  const potOdds = toCall > 0 ? toCall / (obs.pot + toCall) : 0;
  const need = potOdds * diff.discipline;

  // 跟注站：极少弃牌、几乎不加注
  if (style === 'CALLING_STATION') {
    if (canCheck) {
      // 从不主动下注（诈唬几乎为 0）
      if (canRaise && equity > 0.85 && rng() < params.aggr) {
        return { action: 'raise', amount: clampRaise(obs, obs.pot * 0.5 + obs.toCall) };
      }
      return { action: 'check' };
    }
    if (equity < potOdds * 0.35) return { action: 'fold' };
    return canCall ? { action: 'call' } : fallback;
  }

  // 诈唬：面对无人下注时主动开火
  if (canCheck && canRaise && rng() < params.bluff) {
    return { action: 'raise', amount: clampRaise(obs, obs.pot * 0.5 + obs.toCall) };
  }

  if (toCall > 0 && equity < need) {
    return canCall ? { action: 'fold' } : fallback;
  }

  const strong = equity > need + 0.15;
  if (canRaise && strong && rng() < params.aggr) {
    return { action: 'raise', amount: clampRaise(obs, obs.pot * 0.6 + obs.toCall) };
  }
  return canCheck ? { action: 'check' } : canCall ? { action: 'call' } : fallback;
}

/** 测试/模拟用：给定种子构造 rng */
export function aiRng(seed: number): () => number {
  return seededRng(seed);
}
