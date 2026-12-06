import {
  applyCommand,
  aiView,
  legalActions,
  startHand,
  view,
  type ActionType,
  type HandEvent,
  type HandState,
} from '../shared/engine.ts';
import type { AppConfig } from '../config.ts';
import type { Clock } from '../infra/clock.ts';
import type { TableLevel } from './levels.ts';
import type { ChatRecord, HandRecord, ReportRecord } from '../store.ts';
import type { RoomSnapshot } from '../snapshot.ts';
import { sanitizeChat } from './chat.ts';
import {
  decide,
  observeFromEngine,
  STYLE_PARAMS,
  type AiDifficulty,
  type AiStyle,
} from './ai.ts';

export interface RoomSeat {
  seat: number;
  userId: string | null;
  nickname: string;
  isAI: boolean;
  stack: number;
  buyIn: number;
  /** AI 风格与难度（真人座位为空） */
  aiStyle?: AiStyle;
  aiDifficulty?: AiDifficulty;
}

const AI_STYLES: AiStyle[] = ['TAG', 'ROCK', 'LAG', 'CALLING_STATION', 'MANIAC'];

function difficultyForLevel(levelId: string): AiDifficulty {
  if (levelId === 'L1' || levelId === 'L2') return 'EASY';
  if (levelId === 'L5' || levelId === 'L6' || levelId === 'L7') return 'HARD';
  return 'NORMAL';
}

export interface RoomEvent {
  type: string;
  tableId: string;
  handId?: string;
  seq: number;
  payload: unknown;
}

export interface RoomDeps {
  id: string;
  level: TableLevel;
  config: AppConfig;
  clock: Clock;
  emit: (userId: string, event: RoomEvent) => void;
  onClosed: (roomId: string) => void;
  /** 手牌结束时落库（事件溯源） */
  onHandDone?: (record: HandRecord) => void;
  /** 每次状态变化后写快照（重启续局） */
  persist?: (snapshot: RoomSnapshot) => void;
  /** 聊天落库 */
  onChat?: (record: ChatRecord) => void;
  /** 举报落库 */
  onReport?: (record: ReportRecord) => void;
  rng?: () => number;
}

const AI_NAMES = ['老白', '林森', '野火', '跟哥', '静山', '疾风'];

/** 增量补帧的事件环形缓冲上限（超出则回退全量快照） */
const EVENT_BUFFER_SIZE = 300;

/**
 * 单桌 Actor：所有写操作串行（本进程内同步方法调用即为串行）。
 * 座位分配、发牌、行动、超时、AI 全部在这一层，外部只拿事件。
 */
export class Room {
  readonly id: string;
  readonly level: TableLevel;
  private config: AppConfig;
  private clock: Clock;
  private emit: (userId: string, event: RoomEvent) => void;
  private onClosed: (roomId: string) => void;
  private onHandDone: ((record: HandRecord) => void) | undefined;
  private persist: ((snapshot: RoomSnapshot) => void) | undefined;
  private onChat: ((record: ChatRecord) => void) | undefined;
  private onReport: ((record: ReportRecord) => void) | undefined;
  private rng: () => number;

  seats: RoomSeat[] = [];
  status: 'WAITING' | 'PLAYING' | 'CLOSED' = 'WAITING';
  hand: HandState | null = null;
  handCount = 0;
  private handStartedAt = 0;
  private lastReason = '';
  seq = 0;
  /** 事件环形缓冲：供 table.sync 差分补帧 */
  private history: Array<RoomEvent & { toUser: string | null }> = [];
  /** 聊天限流：每人最后一次发言时间 */
  private lastChatAt = new Map<string, number>();

  private actionTimer: ReturnType<typeof setTimeout> | null = null;
  private aiTimer: ReturnType<typeof setTimeout> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private nextHandTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: RoomDeps) {
    this.id = deps.id;
    this.level = deps.level;
    this.config = deps.config;
    this.clock = deps.clock;
    this.emit = deps.emit;
    this.onClosed = deps.onClosed;
    this.onHandDone = deps.onHandDone;
    this.persist = deps.persist;
    this.onChat = deps.onChat;
    this.onReport = deps.onReport;
    this.rng = deps.rng ?? Math.random;
  }

  // ---------------------------------------------------------------- 快照

  /** 导出快照（手牌状态深拷贝，避免与实时状态共享引用） */
  snapshot(): RoomSnapshot {
    return {
      version: 1,
      roomId: this.id,
      levelId: this.level.id,
      seq: this.seq,
      handCount: this.handCount,
      status: this.hand ? 'PLAYING' : 'WAITING',
      seats: this.seats.map((s) => ({ ...s })),
      hand: this.hand ? (structuredClone(this.hand) as HandState) : null,
      handStartedAt: this.handStartedAt,
      lastReason: this.lastReason,
      savedAt: this.clock.now(),
    };
  }

  private persistNow(): void {
    if (this.status === 'CLOSED') return;
    try {
      this.persist?.(this.snapshot());
    } catch (e) {
      console.error('[room] persist failed', e);
    }
  }

  /** 从快照恢复（不自动续局，见 resume） */
  static restore(deps: RoomDeps, snap: RoomSnapshot): Room {
    const room = new Room(deps);
    room.seq = snap.seq;
    room.handCount = snap.handCount;
    room.handStartedAt = snap.handStartedAt;
    room.lastReason = snap.lastReason;
    room.seats = snap.seats.map((s) => ({
      ...s,
      aiStyle: s.aiStyle as AiStyle | undefined,
      aiDifficulty: s.aiDifficulty as AiDifficulty | undefined,
    }));
    const hand = snap.hand ? (structuredClone(snap.hand) as HandState) : null;
    room.hand = hand && hand.phase !== 'DONE' ? hand : null;
    room.status = room.hand ? 'PLAYING' : 'WAITING';
    return room;
  }

  /** 恢复后重新挂上计时器 / AI 行动 / 下一手 */
  resume(): void {
    if (this.status === 'CLOSED') return;
    if (this.hand) this.afterStateChange();
    else this.maybeStart();
  }

  // ---------------------------------------------------------------- 座位

  get humanCount(): number {
    return this.seats.filter((s) => !s.isAI).length;
  }

  get aiCount(): number {
    return this.seats.filter((s) => s.isAI).length;
  }

  seatOf(userId: string): RoomSeat | null {
    return this.seats.find((s) => s.userId === userId) ?? null;
  }

  joinHuman(userId: string, nickname: string, buyIn: number): RoomSeat {
    const existing = this.seatOf(userId);
    if (existing) return existing;
    if (this.seats.length >= this.level.seatCount) throw new Error('TABLE_FULL');
    const seat = this.nextFreeSeat();
    const player: RoomSeat = { seat, userId, nickname, isAI: false, stack: buyIn, buyIn };
    this.seats.push(player);
    this.seats.sort((a, b) => a.seat - b.seat);
    this.broadcast('table.seat_update', { seat: player.seat, nickname, isAI: false, stack: buyIn });
    this.persistNow();
    this.maybeStart();
    return player;
  }

  joinAI(nickname?: string): RoomSeat {
    if (this.aiCount >= this.config.table.maxAi) throw new Error('AI_LIMIT');
    if (this.seats.length >= this.level.seatCount) throw new Error('TABLE_FULL');
    const seat = this.nextFreeSeat();
    const stack = this.level.bigBlind * 100;
    const player: RoomSeat = {
      seat,
      userId: null,
      nickname: nickname ?? AI_NAMES[this.aiCount % AI_NAMES.length],
      isAI: true,
      stack,
      buyIn: stack,
      aiStyle: AI_STYLES[this.aiCount % AI_STYLES.length],
      aiDifficulty: difficultyForLevel(this.level.id),
    };
    this.seats.push(player);
    this.seats.sort((a, b) => a.seat - b.seat);
    this.broadcast('table.seat_update', { seat: player.seat, nickname: player.nickname, isAI: true, stack });
    this.persistNow();
    this.maybeStart();
    return player;
  }

  private nextFreeSeat(): number {
    const used = new Set(this.seats.map((s) => s.seat));
    for (let i = 0; i < this.level.seatCount; i++) if (!used.has(i)) return i;
    throw new Error('TABLE_FULL');
  }

  // ---------------------------------------------------------------- 开局

  maybeStart(): void {
    if (this.status === 'CLOSED' || this.hand || this.startTimer) return;
    const ready = this.seats.filter((s) => s.stack > 0);
    if (this.humanCount >= 1 && ready.length >= 2) {
      this.status = 'WAITING';
      const delay = this.config.table.startCountdownMs;
      this.startTimer = setTimeout(() => {
        this.startTimer = null;
        this.startNextHand();
      }, delay);
    }
  }

  private startNextHand(): void {
    if (this.status === 'CLOSED') return;
    const ready = this.seats.filter((s) => s.stack > 0);
    // AI 破产自动补码（FR-AI-07，可配置为移出）
    for (const seat of ready) {
      if (seat.isAI && seat.stack < this.level.bigBlind * 20) seat.stack = this.level.bigBlind * 100;
    }
    if (this.humanCount < 1 || ready.length < 2) return;

    this.handCount += 1;
    this.handStartedAt = this.clock.now();
    this.lastReason = '';
    const buttonSeat = ready[this.handCount % ready.length].seat;
    const result = startHand(
      {
        handId: `h_${this.id}_${this.handCount}`,
        tableId: this.id,
        buttonSeat,
        smallBlind: this.level.smallBlind,
        bigBlind: this.level.bigBlind,
        players: ready.map((s) => ({ seat: s.seat, id: s.userId ?? `ai_${s.seat}`, stack: s.stack, isAI: s.isAI })),
      },
      this.rng,
    );
    if (result.error) return;
    this.hand = result.state;
    this.status = 'PLAYING';

    for (const ev of result.events) this.publishEvent(ev);
    this.syncStacks();
    this.afterStateChange();
  }

  // ---------------------------------------------------------------- 行动

  act(userId: string, action: ActionType, amount?: number): void {
    const seat = this.seatOf(userId);
    if (!seat) throw new Error('NOT_IN_ROOM');
    if (!this.hand) throw new Error('NO_HAND');
    if (this.hand.actingSeat !== seat.seat) throw new Error('NOT_YOUR_TURN');
    this.applyAction(seat.seat, action, amount);
  }

  /**
   * 聊天：敏感词过滤 + 每人限流 + 广播（PRD FR-SOC-04/05）。
   * 消息会进入事件环形缓冲，因此重连补帧也能拿到断线期间的聊天。
   */
  chat(userId: string, rawText: string, kind: string): void {
    const seat = this.seatOf(userId);
    if (!seat) throw new Error('NOT_IN_ROOM');
    if (kind !== 'text' && kind !== 'quick' && kind !== 'emoji') throw new Error('BAD_CHAT_KIND');

    const { text, filtered } = sanitizeChat(rawText, this.config.chat.maxLength);
    if (!text) throw new Error('EMPTY_MESSAGE');

    const now = this.clock.now();
    const last = this.lastChatAt.get(userId) ?? 0;
    if (now - last < this.config.chat.rateLimitMs) throw new Error('CHAT_RATE_LIMITED');
    this.lastChatAt.set(userId, now);

    this.broadcast('chat.message', {
      seat: seat.seat,
      userId: seat.userId,
      nickname: seat.nickname,
      text,
      kind,
      filtered,
    });

    try {
      this.onChat?.({
        tableId: this.id,
        handId: this.hand?.handId ?? null,
        userId: seat.userId,
        seatIndex: seat.seat,
        text,
        kind,
        createdAt: now,
      });
    } catch (e) {
      console.error('[room] onChat failed', e);
    }
  }

  /** 举报（PRD FR-SOC-03）：只记录，不做自动处罚 */
  report(reporterId: string, targetUserId: string, reason: string): void {
    const reporter = this.seatOf(reporterId);
    if (!reporter) throw new Error('NOT_IN_ROOM');
    if (reporterId === targetUserId) throw new Error('CHAT_REPORT_SELF');
    if (!this.seatOf(targetUserId)) throw new Error('TARGET_NOT_IN_ROOM');

    try {
      this.onReport?.({
        reporterId,
        targetUserId,
        tableId: this.id,
        reason: reason.slice(0, 40) || 'inappropriate',
        createdAt: this.clock.now(),
      });
    } catch (e) {
      console.error('[room] onReport failed', e);
    }
  }

  private applyAction(seatNo: number, action: ActionType, amount?: number): void {
    if (!this.hand) return;
    const res = applyCommand(this.hand, { type: 'ACTION', seat: seatNo, action, amount });
    if (res.error) {
      this.emitUser(seatNo, 'err', { code: res.error.code, msg: res.error.message });
      return;
    }
    this.hand = res.state;
    for (const ev of res.events) this.publishEvent(ev);
    this.syncStacks();
    this.afterStateChange();
  }

  private handleTimeout(seatNo: number): void {
    if (!this.hand || this.hand.actingSeat !== seatNo) return;
    const res = applyCommand(this.hand, { type: 'TIMEOUT', seat: seatNo });
    if (res.error) return;
    this.hand = res.state;
    for (const ev of res.events) this.publishEvent(ev);
    this.syncStacks();
    this.afterStateChange();
  }

  private aiAct(seatNo: number): void {
    if (!this.hand || this.hand.actingSeat !== seatNo) return;
    const seat = this.seats.find((s) => s.seat === seatNo);
    if (!seat) return;

    // 唯一输入：引擎投影视图（看不到别人底牌/牌堆）+ 合法动作 + 大盲
    const projected = aiView(this.hand, seatNo);
    const observation = observeFromEngine(this.hand, seatNo, projected, this.level.bigBlind);
    const decision = decide(
      observation,
      seat.aiStyle ?? 'TAG',
      seat.aiDifficulty ?? 'NORMAL',
      this.rng,
    );

    const legal = legalActions(this.hand, seatNo);
    let action: ActionType = decision.action;
    let amount = decision.amount;
    if (!legal.actions.includes(action)) {
      action = legal.actions.includes('check') ? 'check' : legal.actions.includes('call') ? 'call' : 'fold';
      amount = undefined;
    }
    if (action !== 'raise') amount = undefined;
    if (action === 'raise' && legal.minRaiseTo !== null) amount = legal.minRaiseTo;
    this.applyAction(seatNo, action, amount);
  }

  /** 每次状态变化后：广播行动提示、排定超时与 AI */
  private afterStateChange(): void {
    this.clearTimers();
    const h = this.hand;
    if (!h) return;

    if (h.phase === 'DONE') {
      const record = this.buildHandRecord(h);
      this.hand = null;
      this.status = 'WAITING';
      if (record && this.onHandDone) {
        try {
          this.onHandDone(record);
        } catch (e) {
          // 落库失败不能阻塞牌桌，交由上层告警/重试
          console.error('[room] saveHand failed', e);
        }
      }
      this.nextHandTimer = setTimeout(() => {
        this.nextHandTimer = null;
        this.startNextHand();
      }, this.config.table.nextHandDelayMs);
      this.persistNow();
      return;
    }
    if (h.phase !== 'BETTING' || h.actingSeat === null) return;

    const seatNo = h.actingSeat;
    const deadline = this.clock.now() + this.config.table.actionTimeoutMs;
    h.actionDeadline = deadline;
    const legal = legalActions(h, seatNo);

    this.broadcast('game.action_required', {
      seat: seatNo,
      handId: h.handId,
      actions: legal.actions,
      toCall: legal.toCall,
      minRaiseTo: legal.minRaiseTo,
      maxRaiseTo: legal.maxRaiseTo,
      deadline,
    });

    const seat = this.seats.find((s) => s.seat === seatNo);
    if (seat?.isAI) {
      const delay = this.randBetween(this.config.ai.delayMinMs, this.config.ai.delayMaxMs);
      this.aiTimer = setTimeout(() => this.aiAct(seatNo), delay);
    }
    this.actionTimer = setTimeout(
      () => this.handleTimeout(seatNo),
      this.config.table.actionTimeoutMs,
    );
    this.persistNow();
  }

  private clearTimers(): void {
    if (this.actionTimer) clearTimeout(this.actionTimer);
    if (this.aiTimer) clearTimeout(this.aiTimer);
    this.actionTimer = null;
    this.aiTimer = null;
  }

  /** 组装落库记录（事件溯源：一手 = 一行 hands + 事件流 + 玩家结果） */
  private buildHandRecord(h: HandState): HandRecord | null {
    const players = this.seats
      .filter((s) => h.players[s.seat] !== undefined)
      .map((s) => {
        const ps = h.players[s.seat];
        const startStack = h.initialStacks[s.seat] ?? 0;
        return {
          seatIndex: s.seat,
          userId: s.userId,
          aiId: null,
          startStack,
          endStack: ps.stack,
          netWin: ps.stack - startStack,
          contribution: ps.contribution,
          holeCards: ps.hole.length ? ps.hole.map((c) => ({ r: c.r, s: c.s })) : null,
          wentShowdown: this.lastReason === 'SHOWDOWN',
        };
      });
    if (players.length === 0) return null;
    return {
      handId: h.handId,
      tableId: this.id,
      handNo: this.handCount,
      levelId: this.level.id,
      smallBlind: this.level.smallBlind,
      bigBlind: this.level.bigBlind,
      buttonSeat: h.buttonSeat,
      board: h.board.map((c) => ({ r: c.r, s: c.s })),
      potTotal: h.pot,
      reason: this.lastReason || 'UNKNOWN',
      startedAt: this.handStartedAt,
      endedAt: this.clock.now(),
      players,
      events: h.history.map((e) => ({ seq: e.seq, type: e.type, payload: e.payload })),
    };
  }

  private randBetween(min: number, max: number): number {
    return min + Math.floor(this.rng() * (max - min + 1));
  }

  // ---------------------------------------------------------------- 事件

  private publishEvent(ev: HandEvent): void {
    const h = this.hand;
    switch (ev.type) {
      case 'hand.started':
        this.broadcast('hand.start', {
          handId: ev.payload.handId,
          buttonSeat: ev.payload.buttonSeat,
          smallBlind: ev.payload.smallBlind,
          bigBlind: ev.payload.bigBlind,
        });
        break;
      case 'street.advanced':
        // 公共牌统一用 {r,s} 对象下发（引擎事件里是字符串，便于日志）
        this.broadcast('game.street', {
          street: ev.payload.street,
          board: this.hand ? this.hand.board.map((c) => ({ r: c.r, s: c.s })) : [],
        });
        break;
      case 'hole.dealt': {
        // 底牌只发给本人（视角投影的传输侧实现）
        const seatNo = Number(ev.payload.seat);
        const player = this.hand?.players[seatNo];
        if (player) {
          this.emitUser(seatNo, 'game.deal', {
            seat: seatNo,
            cards: player.hole.map((c) => ({ r: c.r, s: c.s })),
          });
        }
        break;
      }
      case 'action.taken':
        this.broadcast('game.action_done', {
          seat: ev.payload.seat,
          action: ev.payload.action,
          amount: ev.payload.amount,
          pot: ev.payload.pot,
          stack: ev.payload.stack,
        });
        break;
      case 'showdown.revealed': {
        const raw = ev.payload.reveals as Array<{ seat: number; rank: unknown }>;
        const reveals = raw.map((r) => ({
          seat: r.seat,
          rank: r.rank,
          hole: this.hand?.players[r.seat]?.hole.map((c) => ({ r: c.r, s: c.s })) ?? [],
        }));
        this.broadcast('game.showdown', { reveals });
        break;
      }
      case 'hand.settled': {
        this.lastReason = String(ev.payload.reason ?? '');
        const finals = ev.payload.finalStacks as Record<string, number>;
        for (const seat of this.seats) {
          const v = finals[String(seat.seat)];
          if (typeof v === 'number') seat.stack = v;
        }
        this.broadcast('game.settle', {
          handId: h?.handId,
          reason: ev.payload.reason,
          potTotal: ev.payload.potTotal,
          deltas: ev.payload.deltas,
          finalStacks: ev.payload.finalStacks,
        });
        break;
      }
      default:
        break;
    }
  }

  private syncStacks(): void {
    if (!this.hand) return;
    for (const seat of this.seats) {
      const ps = this.hand.players[seat.seat];
      if (ps) seat.stack = ps.stack;
    }
  }

  private broadcast(type: string, payload: unknown, handId?: string): void {
    // 同一事件只分配一个 seq（全员共享），并记录到环形缓冲用于补帧
    const event = this.makeEvent(type, payload, handId);
    this.record(event, null);
    for (const seat of this.seats) {
      if (seat.userId) this.emit(seat.userId, event);
    }
  }

  private emitUser(seatNo: number, type: string, payload: unknown): void {
    const seat = this.seats.find((s) => s.seat === seatNo);
    if (!seat?.userId) return;
    const event = this.makeEvent(type, payload);
    this.record(event, seat.userId);
    this.emit(seat.userId, event);
  }

  private makeEvent(type: string, payload: unknown, handId?: string): RoomEvent {
    this.seq += 1;
    return { type, tableId: this.id, handId: handId ?? this.hand?.handId, seq: this.seq, payload };
  }

  private record(event: RoomEvent, toUser: string | null): void {
    this.history.push({ ...event, toUser });
    if (this.history.length > EVENT_BUFFER_SIZE) this.history.shift();
  }

  /**
   * 增量补帧：返回 sinceSeq 之后的差量事件（含仅发给本人的私密事件）。
   * 返回 null 表示无法用差量表达，调用方应回退全量快照：
   * - 缺口超出环形缓冲
   * - 缺口跨手牌（含 hand.started / hand.settled）
   */
  syncFor(userId: string, sinceSeq: number): Array<RoomEvent & { toUser: string | null }> | null {
    if (!Number.isFinite(sinceSeq) || sinceSeq < 0) return null;
    const first = this.history[0];
    if (!first) return [];
    if (sinceSeq < first.seq - 1) return null; // 缺口过大
    if (sinceSeq > this.seq) return null; // 客户端比服务端还新，异常

    const missed = this.history.filter((e) => e.seq > sinceSeq);
    const crossesHand = missed.some((e) => e.type === 'hand.start' || e.type === 'game.settle');
    if (crossesHand) return null;

    return missed.filter((e) => e.toUser === null || e.toUser === userId);
  }

  /** 给某个人的完整视图（底牌已投影）；轮到自己时附带合法动作，便于进桌/重连直接操作 */
  stateFor(userId: string): unknown {
    const seat = this.seatOf(userId);
    const handView = this.hand ? view(this.hand, seat?.seat ?? null) : null;
    let action = null as null | Record<string, unknown>;
    if (this.hand && seat && handView && handView.phase === 'BETTING' && handView.actingSeat === seat.seat) {
      const legal = legalActions(this.hand, seat.seat);
      action = {
        seat: seat.seat,
        handId: handView.handId,
        actions: legal.actions,
        toCall: legal.toCall,
        minRaiseTo: legal.minRaiseTo,
        maxRaiseTo: legal.maxRaiseTo,
        deadline: handView.actionDeadline,
      };
    }
    return {
      table: {
        id: this.id,
        levelId: this.level.id,
        smallBlind: this.level.smallBlind,
        bigBlind: this.level.bigBlind,
        seats: this.seats.map((s) => {
          const hv = handView?.players.find((p) => p.seat === s.seat);
          return {
            seat: s.seat,
            userId: s.userId,
            nickname: s.nickname,
            isAI: s.isAI,
            aiStyle: s.aiStyle ?? null,
            aiStyleLabel: s.aiStyle ? STYLE_PARAMS[s.aiStyle].label : null,
            stack: s.stack,
            bet: hv?.bet ?? 0,
            status: hv?.status ?? 'ACTIVE',
            hole: hv?.hole ?? null,
            isTurn: hv?.isTurn ?? false,
          };
        }),
        status: this.status,
      },
      hand: handView
        ? {
            handId: handView.handId,
            street: handView.street,
            board: handView.board,
            pot: handView.pot,
            betToCall: handView.betToCall,
            actingSeat: handView.actingSeat,
            deadline: handView.actionDeadline,
          }
        : null,
      action,
    };
  }

  // ---------------------------------------------------------------- 离桌

  async leave(userId: string, cashout: (buyIn: number, stack: number) => Promise<void>): Promise<void> {
    const seat = this.seatOf(userId);
    if (!seat) return;
    await cashout(seat.buyIn, seat.stack);
    this.seats = this.seats.filter((s) => s.userId !== userId);
    this.broadcast('table.seat_update', { seat: seat.seat, nickname: null, isAI: false, stack: 0 });
    this.persistNow();

    if (this.humanCount === 0) this.close();
  }

  close(): void {
    if (this.status === 'CLOSED') return;
    this.status = 'CLOSED';
    this.clearTimers();
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.nextHandTimer) clearTimeout(this.nextHandTimer);
    this.startTimer = null;
    this.nextHandTimer = null;
    this.hand = null;
    this.onClosed(this.id);
  }
}
