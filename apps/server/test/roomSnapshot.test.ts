import { test } from 'node:test';
import assert from 'node:assert/strict';
import RedisMock from 'ioredis-mock';
import { testConfig } from '../src/config.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { MemoryStore } from '../src/store.ts';
import { AuthService } from '../src/modules/auth.ts';
import { WalletService } from '../src/modules/wallet.ts';
import { RoomManager } from '../src/modules/roomManager.ts';
import { TABLE_LEVELS } from '../src/modules/levels.ts';
import type { RoomEvent } from '../src/modules/room.ts';
import {
  MemorySnapshotStore,
  RedisSnapshotStore,
  type RedisHashLike,
  type RoomSnapshot,
} from '../src/snapshot.ts';
import { buildApp } from '../src/app.ts';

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
  config.ai = { delayMinMs: opts.aiDelay ?? 2, delayMaxMs: opts.aiDelay ?? 2 };

  const store = new MemoryStore();
  const clock = new FakeClock();
  const auth = new AuthService(store, config, clock);
  const wallet = new WalletService(store, config, clock);
  const snapshots: RoomSnapshot[] = [];
  const events: Array<{ userId: string; event: RoomEvent }> = [];

  const makeManager = () => {
    const rooms = new RoomManager(config, clock, {
      onSnapshot: (snap) => snapshots.push(snap),
    });
    rooms.setEmitter((userId, event) => events.push({ userId, event }));
    return rooms;
  };

  return { config, store, clock, auth, wallet, snapshots, events, makeManager };
}

const LEVEL_L1 = TABLE_LEVELS[0];

test('快照：开局后包含手牌与座位，状态为 PLAYING', async (t) => {
  const ctx = setup({ aiDelay: 500 });
  const { user } = await ctx.auth.guestLogin({ nickname: 'Snap' });
  const rooms = ctx.makeManager();
  const room = rooms.create(LEVEL_L1);
  t.after(() => room.close());

  room.joinHuman(user.id, user.nickname, 200_000);
  room.joinAI();
  await waitFor(() => room.hand);

  const snap = room.snapshot();
  assert.equal(snap.version, 1);
  assert.equal(snap.roomId, room.id);
  assert.equal(snap.levelId, 'L1');
  assert.equal(snap.status, 'PLAYING');
  assert.equal(snap.seats.length, 2);
  assert.ok(snap.hand, '快照应带手牌状态');
  assert.equal(snap.hand!.handId, room.hand!.handId);
  assert.equal(snap.hand!.board.length, 0);

  // 快照里的手牌必须是深拷贝：改实时状态不应污染快照
  room.hand!.board.push({ r: 2, s: 'c' });
  assert.equal(snap.hand!.board.length, 0);
});

test('恢复：从快照重建牌桌并续局，座位/筹码/行动者一致', async (t) => {
  const ctx = setup({ aiDelay: 2 });
  const { user } = await ctx.auth.guestLogin({ nickname: 'Resume' });

  const roomsA = ctx.makeManager();
  const roomA = roomsA.create(LEVEL_L1);
  t.after(() => roomA.close());

  const seatA = roomA.joinHuman(user.id, user.nickname, 200_000);
  roomA.joinAI();
  await waitFor(() => roomA.hand);

  // 制造「进行中」的状态：轮到自己就跟一手，否则直接取快照（AI 可能先行动甚至弃牌）
  const potBefore = roomA.hand!.pot;
  if (roomA.hand!.actingSeat === seatA.seat) roomA.act(user.id, 'call');
  const snap = roomA.snapshot();
  assert.ok(snap.hand);
  const savedSeat = snap.hand!.actingSeat;
  const savedStacks = snap.seats.map((s) => s.stack);

  // 模拟进程重启：先停掉旧房间（不清快照），再用旧快照恢复
  roomA.close();
  const mark = ctx.events.length;
  const roomsB = ctx.makeManager();
  const roomB = roomsB.restore(snap);
  assert.ok(roomB, '应按快照恢复出房间');
  t.after(() => roomB!.close());

  assert.equal(roomB!.id, roomA.id);
  assert.equal(roomB!.seats.length, 2);
  assert.deepEqual(
    roomB!.seats.map((s) => s.stack),
    savedStacks,
  );
  assert.ok(roomB!.hand);
  assert.equal(roomB!.hand!.handId, snap.hand!.handId);
  assert.equal(roomB!.hand!.pot, snap.hand!.pot);
  assert.ok(roomB!.hand!.pot >= potBefore);
  assert.equal(roomB!.seatOf(user.id)?.seat, seatA.seat);

  // resume 后应重新挂上行动请求/计时器（只看恢复之后产生的事件）
  roomB!.resume();
  const roomBEvents = (type: string): boolean =>
    ctx.events.slice(mark).some((e) => e.event.type === type);
  await waitFor(() => roomBEvents('game.action_required'), 3000);

  // 手牌能继续打下去（AI 会行动），最终产生结算
  await waitFor(() => roomBEvents('game.settle'), 5000);
  assert.ok(roomB!.seats.reduce((a, s) => a + s.stack, 0) === 400_000, '恢复后筹码守恒');
});

test('快照：一手结束后 hand 置空、状态回到 WAITING', async (t) => {
  const ctx = setup({ aiDelay: 2, actionTimeoutMs: 30 });
  const { user } = await ctx.auth.guestLogin({ nickname: 'Done' });
  const rooms = ctx.makeManager();
  const room = rooms.create(LEVEL_L1);
  t.after(() => room.close());

  room.joinHuman(user.id, user.nickname, 200_000);
  room.joinAI();
  await waitFor(() => room.hand);

  // 不操作，等超时把这一手打完
  await waitFor(() => room.hand === null, 5000);

  const snap = room.snapshot();
  assert.equal(snap.hand, null);
  assert.equal(snap.status, 'WAITING');
  assert.equal(snap.seats.reduce((a, s) => a + s.stack, 0), 400_000);
});

test('Redis 快照存储：保存/加载/删除，坏数据跳过', async () => {
  const redis = new RedisMock() as unknown as RedisHashLike & { flushall(): Promise<unknown> };
  await redis.flushall();
  const store = new RedisSnapshotStore(redis);
  const base = (id: string): RoomSnapshot => ({
    version: 1,
    roomId: id,
    levelId: 'L1',
    seq: 1,
    handCount: 1,
    status: 'WAITING',
    seats: [],
    hand: null,
    handStartedAt: 0,
    lastReason: '',
    savedAt: 1,
  });

  await store.save(base('t_a'));
  await store.save(base('t_b'));
  const loaded = await store.loadAll();
  assert.equal(loaded.length, 2);

  await redis.hset('rooms:snapshot', 'bad', '{not json');
  const afterBad = await store.loadAll();
  assert.equal(afterBad.length, 2, '坏快照应被跳过而不是抛错');

  await store.remove('t_a');
  const afterRemove = await store.loadAll();
  assert.deepEqual(
    afterRemove.map((s) => s.roomId),
    ['t_b'],
  );
});

test('应用装配：匹配成桌即落快照，房间关闭即清理', async (t) => {
  const config = testConfig();
  config.match.aiFillMs = 1;
  const store = new MemoryStore();
  const snapshots = new MemorySnapshotStore();
  const ctx = buildApp({ config, store, snapshots });

  t.after(async () => {
    for (const room of ctx.rooms.all()) room.close();
    await ctx.gateway.close();
    await ctx.app.close();
  });

  const { user } = await ctx.auth.guestLogin({ nickname: 'App' });
  await ctx.wallet.claimDailyGift(user.id);
  await ctx.matcher.enqueue(user.id, 'L1', 200_000);

  await sleep(5);
  await ctx.matcher.tick();
  assert.equal(ctx.rooms.all().length, 1, '应配出 1 张牌桌');

  let saved = await snapshots.loadAll();
  for (let i = 0; i < 60 && saved.length === 0; i++) {
    await sleep(5);
    saved = await snapshots.loadAll();
  }
  assert.equal(saved.length, 1, '成桌后应写入快照');
  assert.equal(saved[0].roomId, ctx.rooms.all()[0].id);

  ctx.rooms.all()[0].close();
  await sleep(30);
  assert.equal((await snapshots.loadAll()).length, 0, '关房后快照应被清理');
});

test('重启路径：新实例从快照恢复牌桌与在局手牌', async (t) => {
  const config = testConfig();
  config.match.aiFillMs = 1;
  config.table = { ...config.table, actionTimeoutMs: 5000, nextHandDelayMs: 100_000 };
  config.ai = { delayMinMs: 5000, delayMaxMs: 5000 };

  const store = new MemoryStore();
  const snapshots = new MemorySnapshotStore();

  const a = buildApp({ config, store, snapshots });
  t.after(async () => {
    for (const room of a.rooms.all()) room.close();
    await a.gateway.close();
    await a.app.close();
  });

  const { user } = await a.auth.guestLogin({ nickname: 'Reboot' });
  await a.wallet.claimDailyGift(user.id);
  await a.matcher.enqueue(user.id, 'L1', 200_000);
  await sleep(5);
  await a.matcher.tick();
  assert.equal(a.rooms.all().length, 1);

  let saved = await snapshots.loadAll();
  for (let i = 0; i < 60 && saved.length === 0; i++) {
    await sleep(5);
    saved = await snapshots.loadAll();
  }
  assert.equal(saved.length, 1);

  // 模拟进程重启：新实例复用同一快照存储
  const b = buildApp({ config, store, snapshots });
  t.after(async () => {
    for (const room of b.rooms.all()) room.close();
    await b.gateway.close();
    await b.app.close();
  });

  const restored = await b.restoreFromSnapshots();
  assert.equal(restored, 1, '应恢复 1 张牌桌');

  const roomB = b.rooms.all()[0];
  assert.ok(roomB);
  assert.equal(roomB.seatOf(user.id) !== null, true, '恢复后应保留玩家的座位');
  assert.equal(roomB.seats.length, 2, '一人 + 一名 AI');
  assert.equal(roomB.seats.reduce((s, x) => s + x.stack, 0), 400_000);
  // 若快照抓在开局后，手牌也应恢复
  if (saved[0].hand) {
    assert.ok(roomB.hand, '快照里有手牌时恢复后应有在局手牌');
    assert.equal(roomB.hand!.handId, saved[0].hand.handId);
  }
});