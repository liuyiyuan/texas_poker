import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testConfig } from '../src/config.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { MemoryStore } from '../src/store.ts';
import { AuthService } from '../src/modules/auth.ts';
import { WalletService } from '../src/modules/wallet.ts';
import { RoomManager } from '../src/modules/roomManager.ts';
import { Matcher } from '../src/modules/matcher.ts';
import { MemoryMatchQueue } from '../src/queue.ts';
import { AppError } from '../src/errors.ts';
import type { MatchFoundInfo } from '../src/modules/matcher.ts';

function setup() {
  const config = testConfig();
  config.table.nextHandDelayMs = 100000; // 测试中不自动续局
  const store = new MemoryStore();
  const clock = new FakeClock();
  const auth = new AuthService(store, config, clock);
  const wallet = new WalletService(store, config, clock);
  const rooms = new RoomManager(config, clock);
  const queue = new MemoryMatchQueue();
  const matched: Array<{ userId: string; info: MatchFoundInfo }> = [];
  const cancelled: string[] = [];
  const matcher = new Matcher({
    store,
    wallet,
    rooms,
    queue,
    config,
    clock,
    onMatch: (userId, info) => matched.push({ userId, info }),
    onCancelled: (userId) => cancelled.push(userId),
  });
  return { config, store, clock, auth, wallet, rooms, queue, matcher, matched, cancelled };
}

async function newMember(
  ctx: ReturnType<typeof setup>,
  nickname: string,
): Promise<{ userId: string; nickname: string }> {
  const { user } = await ctx.auth.guestLogin({ nickname });
  await ctx.wallet.claimDailyGift(user.id); // 100M
  await ctx.wallet.claimCheckin(user.id); // 105M
  return { userId: user.id, nickname: user.nickname };
}

test('两名玩家同级别进入匹配 → 同一桌，冻结带入', async (t) => {
  const ctx = setup();
  t.after(() => { for (const r of ctx.rooms.all()) r.close(); });
  const a = await newMember(ctx, 'A');
  const b = await newMember(ctx, 'B');

  await ctx.matcher.enqueue(a.userId, 'L1', 200_000);
  await ctx.matcher.enqueue(b.userId, 'L1', 200_000);
  assert.equal(await ctx.wallet.balance(a.userId), 105_000_000 - 200_000);

  const created = await ctx.matcher.tick();
  assert.equal(created, 1);
  assert.equal(ctx.matched.length, 2);
  assert.equal(new Set(ctx.matched.map((m) => m.info.tableId)).size, 1, '两人应进同一桌');

  const roomId = ctx.matched[0].info.tableId;
  const room = ctx.rooms.get(roomId);
  assert.ok(room);
  assert.equal(room.humanCount, 2);
  assert.equal(room.seatOf(a.userId) !== null, true);
  assert.equal(room.seatOf(b.userId) !== null, true);
});

test('单人等待超过 aiFillMs → 自动补 AI 开局', async (t) => {
  const ctx = setup();
  t.after(() => { for (const r of ctx.rooms.all()) r.close(); });
  const a = await newMember(ctx, 'Solo');
  await ctx.matcher.enqueue(a.userId, 'L1', 200_000);

  assert.equal(await ctx.matcher.tick(), 0, '刚入队不应立刻配桌');

  ctx.clock.advance(ctx.config.match.aiFillMs + 1);
  assert.equal(await ctx.matcher.tick(), 1);
  assert.equal(ctx.matched.length, 1);

  const room = ctx.rooms.get(ctx.matched[0].info.tableId);
  assert.ok(room);
  assert.equal(room.humanCount, 1);
  assert.equal(room.aiCount, 1);
});

test('取消匹配：解冻并出队', async (t) => {
  const ctx = setup();
  t.after(() => { for (const r of ctx.rooms.all()) r.close(); });
  const a = await newMember(ctx, 'Cancel');
  await ctx.matcher.enqueue(a.userId, 'L1', 200_000);
  assert.equal(await ctx.wallet.balance(a.userId), 105_000_000 - 200_000);

  await ctx.matcher.cancel(a.userId);
  assert.equal(await ctx.wallet.balance(a.userId), 105_000_000);
  assert.equal(await ctx.queue.size(), 0);
  assert.equal(await ctx.matcher.tick(), 0);
});

test('带入越界与准入不足被拒', async (t) => {
  const ctx = setup();
  t.after(() => { for (const r of ctx.rooms.all()) r.close(); });
  const a = await newMember(ctx, 'Poor');

  await assert.rejects(
    async () => ctx.matcher.enqueue(a.userId, 'L1', 1_000),
    (e: unknown) => e instanceof AppError && e.code === 'TABLE_BUYIN_INVALID',
  );
  // L5 门槛 100M，用户只有 105M 但带入 40M 合法；L7 门槛 2B 必然不足
  await assert.rejects(
    async () => ctx.matcher.enqueue(a.userId, 'L7', 800_000_000),
    (e: unknown) => e instanceof AppError && e.code === 'TABLE_LEVEL_LOCKED',
  );
});

test('匹配超时：取消并退款', async (t) => {
  const ctx = setup();
  t.after(() => { for (const r of ctx.rooms.all()) r.close(); });
  // 让 AI 补位晚于超时，验证超时分支
  ctx.config.match.aiFillMs = 10_000;
  const a = await newMember(ctx, 'Slow');
  await ctx.matcher.enqueue(a.userId, 'L1', 200_000);
  ctx.clock.advance(ctx.config.match.timeoutMs + 1);
  await ctx.matcher.tick();
  assert.deepEqual(ctx.cancelled, [a.userId]);
  assert.equal(await ctx.wallet.balance(a.userId), 105_000_000);
});
