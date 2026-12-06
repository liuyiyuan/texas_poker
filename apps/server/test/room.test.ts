import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testConfig } from '../src/config.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { MemoryStore } from '../src/store.ts';
import { AuthService } from '../src/modules/auth.ts';
import { WalletService } from '../src/modules/wallet.ts';
import { RoomManager } from '../src/modules/roomManager.ts';
import { TABLE_LEVELS } from '../src/modules/levels.ts';
import type { RoomEvent } from '../src/modules/room.ts';
import { legalActions, type ActionType } from '../src/shared/engine.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await sleep(3);
  }
}

function setup(opts: { aiDelay?: number; actionTimeoutMs?: number } = {}) {
  const config = testConfig();
  config.table = {
    ...config.table,
    startCountdownMs: 0,
    actionTimeoutMs: opts.actionTimeoutMs ?? 40,
    nextHandDelayMs: 100_000, // 测试中不自动续局
  };
  config.ai = { delayMinMs: opts.aiDelay ?? 200, delayMaxMs: opts.aiDelay ?? 200 };

  const store = new MemoryStore();
  const clock = new FakeClock();
  const auth = new AuthService(store, config, clock);
  const wallet = new WalletService(store, config, clock);
  const rooms = new RoomManager(config, clock);
  const events: Array<{ userId: string; event: RoomEvent }> = [];
  rooms.setEmitter((userId, event) => events.push({ userId, event }));
  return { config, store, clock, auth, wallet, rooms, events };
}

const LEVEL_L1 = TABLE_LEVELS[0];

test('开局：两人到齐自动发牌，视角投影隐藏他人底牌', async (t) => {
  const ctx = setup();
  const { user } = await ctx.auth.guestLogin({ nickname: 'Alice' });

  const room = ctx.rooms.create(LEVEL_L1);
  t.after(() => room.close());

  const humanSeat = room.joinHuman(user.id, user.nickname, 200_000);
  room.joinAI();

  const hand = await waitFor(() => room.hand);
  assert.equal(hand.phase, 'BETTING');
  assert.equal(hand.players[humanSeat.seat].hole.length, 2);

  const state = room.stateFor(user.id) as {
    table: { seats: Array<{ seat: number; isAI: boolean; hole: unknown[] | null }> };
    hand: { street: string; deadline: number } | null;
  };
  const self = state.table.seats.find((s) => s.seat === humanSeat.seat)!;
  const ai = state.table.seats.find((s) => s.isAI)!;
  assert.equal(self.hole?.length, 2, '自己底牌可见');
  assert.equal(ai.hole, null, 'AI 底牌必须隐藏');
  assert.ok(state.hand && state.hand.deadline > ctx.clock.now() - 1_000, '应带行动截止时间');

  // 有 hand.start 与 action_required 事件
  assert.ok(ctx.events.some((e) => e.event.type === 'hand.start'));
  assert.ok(ctx.events.some((e) => e.event.type === 'game.action_required'));

  // 底牌只发给本人
  const dealt = ctx.events.find((e) => e.event.type === 'game.deal' && e.userId === user.id);
  assert.ok(dealt, '本人应收到 game.deal');
  const cards = (dealt!.event.payload as { cards: unknown[] }).cards;
  assert.equal(cards.length, 2, '只发给他自己的两张底牌');
  assert.equal(ctx.events.some((e) => e.event.type === 'game.deal' && e.userId !== user.id), false, '不得发给其他玩家');
});

test('一手打到结算：玩家操作 + AI 行动 + 超时兜底，筹码守恒', async (t) => {
  const ctx = setup({ aiDelay: 2, actionTimeoutMs: 30 });
  const { user } = await ctx.auth.guestLogin({ nickname: 'Bob' });

  const room = ctx.rooms.create(LEVEL_L1);
  t.after(() => room.close());

  const humanSeat = room.joinHuman(user.id, user.nickname, 200_000);
  room.joinAI();
  await waitFor(() => room.hand);

  for (let i = 0; i < 800 && room.hand; i++) {
    const hand = room.hand;
    if (hand && hand.phase === 'BETTING' && hand.actingSeat === humanSeat.seat) {
      const legal = legalActions(hand, humanSeat.seat);
      const action: ActionType = legal.actions.includes('check')
        ? 'check'
        : legal.actions.includes('call')
          ? 'call'
          : 'fold';
      room.act(user.id, action);
    }
    await sleep(3);
  }

  const settle = ctx.events.find((e) => e.event.type === 'game.settle');
  assert.ok(settle, '应产生结算事件');

  const payload = settle!.event.payload as {
    finalStacks: Record<string, number>;
    potTotal: number;
    deltas: Record<string, number>;
  };
  const total = Object.values(payload.finalStacks).reduce((a, b) => a + b, 0);
  assert.equal(total, 400_000, '初始 200k + AI 200k 必须守恒');
  assert.ok(payload.potTotal > 0);

  // 结算后座位筹码同步
  const seatsTotal = room.seats.reduce((a, s) => a + s.stack, 0);
  assert.equal(seatsTotal, 400_000);
});

test('离桌结算：按最终筹码回账，房间无人自动关闭', async (t) => {
  const ctx = setup();
  const { user } = await ctx.auth.guestLogin({ nickname: 'Carol' });
  await ctx.wallet.claimDailyGift(user.id); // 100M
  await ctx.wallet.hold(user.id, 200_000, 'join:x');
  const before = await ctx.wallet.balance(user.id);

  const room = ctx.rooms.create(LEVEL_L1);
  t.after(() => room.close());
  room.joinHuman(user.id, user.nickname, 200_000);

  room.seatOf(user.id)!.stack = 260_000; // 模拟赢 60k
  await room.leave(user.id, async (buyIn, stack) => {
    await ctx.wallet.cashout(user.id, buyIn, stack);
  });

  assert.equal(await ctx.wallet.balance(user.id), before + 260_000);
  assert.equal(room.seatOf(user.id), null);
  assert.equal(room.status, 'CLOSED');
  assert.equal(ctx.rooms.get(room.id), null, 'Manager 应移除已关闭房间');
});
