import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testConfig } from '../src/config.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { MemoryStore } from '../src/store.ts';
import { AuthService } from '../src/modules/auth.ts';
import { RoomManager } from '../src/modules/roomManager.ts';
import { TABLE_LEVELS } from '../src/modules/levels.ts';
import type { RoomEvent } from '../src/modules/room.ts';
import { legalActions, type ActionType } from '../src/shared/engine.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await sleep(3);
  }
}

/** 两个真人 + 短超时，事件流自动往前走 */
async function makeRoomWithEvents() {
  const config = testConfig();
  config.table = { ...config.table, startCountdownMs: 0, actionTimeoutMs: 25, nextHandDelayMs: 100_000 };
  config.ai = { delayMinMs: 2, delayMaxMs: 2 };

  const store = new MemoryStore();
  const clock = new FakeClock();
  const auth = new AuthService(store, config, clock);
  const rooms = new RoomManager(config, clock);
  const emitted: Array<{ userId: string; event: RoomEvent }> = [];
  rooms.setEmitter((userId, event) => emitted.push({ userId, event }));

  const a = await auth.guestLogin({ nickname: 'A' });
  const b = await auth.guestLogin({ nickname: 'B' });

  const room = rooms.create(TABLE_LEVELS[0]);
  room.joinHuman(a.user.id, a.user.nickname, 200_000);
  room.joinHuman(b.user.id, b.user.nickname, 200_000);
  return { room, a, b, emitted };
}

const handStartSeq = (emitted: Array<{ userId: string; event: RoomEvent }>): number =>
  Math.min(...emitted.filter((e) => e.event.type === 'hand.start').map((e) => e.event.seq));

const lastSeqFor = (emitted: Array<{ userId: string; event: RoomEvent }>, userId: string): number =>
  Math.max(0, ...emitted.filter((e) => e.userId === userId).map((e) => e.event.seq));

test('补帧：跨手牌的缺口回退全量快照（返回 null）', async (t) => {
  const { room, a, emitted } = await makeRoomWithEvents();
  t.after(() => room.close());

  await waitFor(() => room.hand);
  const since = lastSeqFor(emitted, a.user.id);
  await waitFor(() => room.hand === null, 6000); // 期间这一手结束

  assert.equal(room.syncFor(a.user.id, since), null, '跨手牌必须回退快照');
});

test('补帧：同一手牌内的缺口只含该段事件，seq 递增且不重复', async (t) => {
  const { room, a, emitted } = await makeRoomWithEvents();
  t.after(() => room.close());

  await waitFor(() => room.hand);
  // 主动打几手动作，攒出一段连续事件（断线区间就在这段里）
  for (let i = 0; i < 14 && room.hand && room.hand.street === 'PREFLOP'; i++) {
    const h = room.hand;
    if (h && h.phase === 'BETTING' && h.actingSeat !== null) {
      const actor = room.seats.find((s) => s.seat === h.actingSeat);
      const legal = legalActions(h, h.actingSeat);
      const action = (legal.actions.includes('check') ? 'check' : 'call') as ActionType;
      if (actor?.userId && legal.actions.includes(action)) {
        try {
          room.act(actor.userId, action);
        } catch {
          // 轮次变化导致的竞争，忽略
        }
      }
    }
    await sleep(6);
  }
  assert.ok(room.hand, '应仍在同一手牌内');
  const since = Math.max(handStartSeq(emitted) - 1, room.seq - 4);

  const delta = room.syncFor(a.user.id, since);
  assert.ok(delta, '同一手牌内应能差分');
  const seqs = delta!.map((e) => e.seq);
  for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], 'seq 必须严格递增');
  assert.equal(new Set(seqs).size, seqs.length, '不能重复');
  assert.ok(seqs.every((s) => s > since), '只含缺口之后的事件');
  assert.ok(seqs.every((s) => s <= room.seq));
});

test('补帧：私密事件（game.deal）只推给本人', async (t) => {
  const { room, a, b, emitted } = await makeRoomWithEvents();
  t.after(() => room.close());

  await waitFor(() => room.hand);
  const since = handStartSeq(emitted); // 紧跟在 hand.start 之后：恰好包含发底牌

  const deltaA = room.syncFor(a.user.id, since);
  const deltaB = room.syncFor(b.user.id, since);
  assert.ok(deltaA && deltaB);

  const dealsA = deltaA!.filter((e) => e.type === 'game.deal');
  const dealsB = deltaB!.filter((e) => e.type === 'game.deal');
  assert.equal(dealsA.length, 1, 'A 只看到自己的底牌事件');
  assert.equal(dealsB.length, 1);
  assert.equal((dealsA[0].payload as { seat: number }).seat, room.seatOf(a.user.id)!.seat);
  assert.equal((dealsB[0].payload as { seat: number }).seat, room.seatOf(b.user.id)!.seat);
});

test('补帧：无缺口返回空数组，非法/超前 sinceSeq 返回 null', async (t) => {
  const { room, a } = await makeRoomWithEvents();
  t.after(() => room.close());
  await waitFor(() => room.hand);

  assert.deepEqual(room.syncFor(a.user.id, room.seq), []);
  assert.equal(room.syncFor(a.user.id, room.seq + 10), null);
  assert.equal(room.syncFor(a.user.id, -1), null);
  assert.equal(room.syncFor(a.user.id, Number.NaN), null);
});
