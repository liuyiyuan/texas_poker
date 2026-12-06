import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { newDb, DataType } from 'pg-mem';
import { PgStore, type SqlPool } from '../src/storePg.ts';
import { WalletService } from '../src/modules/wallet.ts';
import { AuthService } from '../src/modules/auth.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { testConfig } from '../src/config.ts';
import { AppError } from '../src/errors.ts';
import type { HandRecord } from '../src/store.ts';
import { buildApp } from '../src/app.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const schemaSql = readFileSync(`${root}db/schema.sql`, 'utf8');
const seedSql = readFileSync(`${root}db/seed.sql`, 'utf8');

/**
 * 说明：本机无 PostgreSQL，用 pg-mem 在进程内验证 SQL 正确性与事务边界。
 * 覆盖不到的：真实行锁语义、并发隔离级别 —— 需在 docker-compose 起的真库上补集成测试。
 */
function createStore(): { store: PgStore; db: ReturnType<typeof newDb> } {
  const db = newDb();
  db.public.registerFunction({
    name: 'char_length',
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (s: string) => [...s].length,
  });
  db.public.none(schemaSql);
  db.public.none(seedSql);
  const adapter = db.adapters.createPg();
  const pool = new adapter.Pool();
  const store = new PgStore(pool as unknown as SqlPool, { rowLock: false });
  return { store, db };
}

const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';

const user = (id: string) => ({
  id,
  nickname: 'tester',
  avatar: null,
  isGuest: true,
  locale: 'zh-CN',
  timezone: 'Asia/Shanghai',
  createdAt: Date.UTC(2026, 10, 29, 4, 0, 0),
});

test('用户：写入后可读回，字段与时间戳正确', async () => {
  const { store } = createStore();
  await store.createUser(user(U1));
  const got = await store.getUser(U1);
  assert.ok(got);
  assert.equal(got.nickname, 'tester');
  assert.equal(got.isGuest, true);
  assert.equal(got.timezone, 'Asia/Shanghai');
  assert.equal(got.createdAt, Date.UTC(2026, 10, 29, 4, 0, 0));
  assert.equal(await store.getUser('00000000-0000-4000-8000-00000000ffff'), null);
});

test('钱包：读改写持久化，版本号自增', async () => {
  const { store } = createStore();
  await store.createUser(user(U1));

  const initial = await store.getWallet(U1);
  assert.equal(initial.balance, 0);

  const next = await store.withWallet(U1, (w) => {
    w.balance += 105_000_000;
    return w.balance;
  });
  assert.equal(next, 105_000_000);

  const after = await store.getWallet(U1);
  assert.equal(after.balance, 105_000_000);
  assert.equal(after.version, 1);

  await store.withWallet(U1, (w) => {
    w.balance -= 5_000_000;
    w.held += 5_000_000;
  });
  const third = await store.getWallet(U1);
  assert.equal(third.balance, 100_000_000);
  assert.equal(third.held, 5_000_000);
  assert.equal(third.version, 2);
});

test('钱包：不存在的用户返回零钱包', async () => {
  const { store } = createStore();
  const w = await store.getWallet(U2);
  assert.deepEqual(w, { userId: U2, balance: 0, held: 0, version: 0 });
});

test('流水：按时间倒序返回且字段完整', async () => {
  const { store } = createStore();
  await store.createUser(user(U1));
  await store.appendTx({
    id: 'tx1',
    userId: U1,
    amount: 100,
    balanceAfter: 100,
    type: 'DAILY_GIFT',
    bizDate: '2026-11-29',
    createdAt: Date.UTC(2026, 10, 29, 4, 0, 0),
  });
  await store.appendTx({
    id: 'tx2',
    userId: U1,
    amount: -30,
    balanceAfter: 70,
    type: 'BUYIN_HOLD',
    bizDate: '2026-11-29',
    createdAt: Date.UTC(2026, 10, 29, 5, 0, 0),
  });

  const list = await store.listTx(U1, 10);
  assert.equal(list.length, 2);
  assert.equal(list[0].type, 'BUYIN_HOLD');
  assert.equal(list[0].amount, -30);
  assert.equal(list[1].amount, 100);
  assert.equal(list[0].bizDate, '2026-11-29');
});

test('日频领取：唯一键幂等，第二次返回 false', async () => {
  const { store } = createStore();
  await store.createUser(user(U1));
  const record = {
    userId: U1,
    bizDate: '2026-11-29',
    type: 'DAILY_GIFT',
    amount: 100_000_000,
    createdAt: Date.UTC(2026, 10, 29, 4, 0, 0),
  };
  assert.equal(await store.claim(record), true);
  assert.equal(await store.claim(record), false);
  assert.equal(await store.hasClaim(U1, '2026-11-29', 'DAILY_GIFT'), true);
  assert.equal(await store.hasClaim(U1, '2026-11-30', 'DAILY_GIFT'), false);
});

test('签到状态：upsert 覆盖 last_date 与 streak', async () => {
  const { store } = createStore();
  await store.createUser(user(U1));
  await store.setCheckin({ userId: U1, lastDate: '2026-11-29', streak: 3 });
  assert.deepEqual(await store.getCheckin(U1), { userId: U1, lastDate: '2026-11-29', streak: 3 });
  await store.setCheckin({ userId: U1, lastDate: '2026-11-30', streak: 4 });
  assert.deepEqual(await store.getCheckin(U1), { userId: U1, lastDate: '2026-11-30', streak: 4 });
  assert.equal(await store.getCheckin(U2), null);
});

test('幂等键：写入后读取一致，重复写入不覆盖', async () => {
  const { store } = createStore();
  await store.setIdem('k1', { credited: 5, balance: 10 });
  assert.deepEqual(await store.getIdem('k1'), { credited: 5, balance: 10 });
  await store.setIdem('k1', { credited: 999 });
  assert.deepEqual(await store.getIdem('k1'), { credited: 5, balance: 10 });
  assert.equal(await store.getIdem('nope'), undefined);
});

test('牌桌：写入并关闭', async () => {
  const { store, db } = createStore();
  await store.saveTable({ id: 't1', levelId: 'L1', status: 'PLAYING', createdAt: Date.UTC(2026, 10, 29) });
  await store.closeTable('t1');
  const rows = db.public.many("SELECT status FROM tables_meta WHERE id = 't1'");
  assert.equal(rows[0].status, 'CLOSED');
});

test('手牌事件溯源：hands / hand_players / hand_events 三表落库', async () => {
  const { store, db } = createStore();
  await store.createUser(user(U1));
  await store.saveTable({ id: 't1', levelId: 'L1', status: 'PLAYING', createdAt: Date.UTC(2026, 10, 29) });

  const record: HandRecord = {
    handId: 'h1',
    tableId: 't1',
    handNo: 1,
    levelId: 'L1',
    smallBlind: 1000,
    bigBlind: 2000,
    buttonSeat: 0,
    board: [{ r: 14, s: 's' }],
    potTotal: 4000,
    reason: 'SHOWDOWN',
    startedAt: Date.UTC(2026, 10, 29, 4, 0, 0),
    endedAt: Date.UTC(2026, 10, 29, 4, 1, 0),
    players: [
      {
        seatIndex: 0,
        userId: U1,
        aiId: null,
        startStack: 200_000,
        endStack: 202_000,
        netWin: 2000,
        contribution: 2000,
        holeCards: [{ r: 14, s: 'h' }],
        wentShowdown: true,
      },
    ],
    events: [
      { seq: 1, type: 'hand.started', payload: { buttonSeat: 0 } },
      { seq: 2, type: 'hand.settled', payload: { reason: 'SHOWDOWN' } },
    ],
  };

  await store.saveHand(record);

  assert.equal(db.public.many('SELECT count(*)::int AS n FROM hands')[0].n, 1);
  assert.equal(db.public.many('SELECT count(*)::int AS n FROM hand_players')[0].n, 1);
  assert.equal(db.public.many('SELECT count(*)::int AS n FROM hand_events')[0].n, 2);

  const player = db.public.many("SELECT net_win, went_showdown FROM hand_players WHERE hand_id = 'h1'")[0];
  assert.equal(Number(player.net_win), 2000);
  assert.equal(player.went_showdown, true);

  // 重复落库不产生重复行
  await store.saveHand(record);
  assert.equal(db.public.many('SELECT count(*)::int AS n FROM hand_events')[0].n, 2);
});

test('服务层接 PG：AC-01 赠送 + 签到，重复领取被拒', async () => {
  const { store } = createStore();
  const config = testConfig();
  const clock = new FakeClock(Date.UTC(2026, 10, 29, 4, 0, 0));
  const auth = new AuthService(store, config, clock);
  const wallet = new WalletService(store, config, clock);

  const { user: u } = await auth.guestLogin({ nickname: 'PG' });
  const gift = await wallet.claimDailyGift(u.id);
  assert.equal(gift.credited, 100_000_000);

  await assert.rejects(
    async () => wallet.claimDailyGift(u.id),
    (e: unknown) => e instanceof AppError && e.code === 'COIN_ALREADY_CLAIMED',
  );

  const checkin = await wallet.claimCheckin(u.id);
  assert.equal(checkin.streak, 1);
  assert.equal(await wallet.balance(u.id), 105_000_000);

  const status = await wallet.status(u.id);
  assert.equal(status.giftClaimed, true);
  assert.equal(status.checkinClaimed, true);

  const txs = await wallet.transactions(u.id, 10);
  assert.equal(txs.length, 2);

  // 跨日再领
  clock.advance(24 * 60 * 60 * 1000);
  const next = await wallet.claimDailyGift(u.id);
  assert.equal(next.credited, 100_000_000);
  assert.equal(await wallet.balance(u.id), 205_000_000);
});

test('应用装配 PG：REST 全链路（游客 → 赠送 → 状态）', async (t) => {
  const { store } = createStore();
  const ctx = buildApp({ config: testConfig(), store, clock: new FakeClock(Date.UTC(2026, 10, 29, 4, 0, 0)) });
  t.after(async () => {
    await ctx.gateway.close();
    await ctx.app.close();
  });

  const login = await ctx.app.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
  assert.equal(login.statusCode, 200);
  const token = JSON.parse(login.body).data.token as string;

  const gift = await ctx.app.inject({
    method: 'POST',
    url: '/api/coins/daily-gift',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(gift.statusCode, 200);
  assert.equal(JSON.parse(gift.body).data.amount, '100000000');

  const again = await ctx.app.inject({
    method: 'POST',
    url: '/api/coins/daily-gift',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(again.statusCode, 409);

  const status = await ctx.app.inject({
    method: 'GET',
    url: '/api/coins/status',
    headers: { authorization: `Bearer ${token}` },
  });
  const data = JSON.parse(status.body).data;
  assert.equal(data.balance, '100000000');
  assert.equal(data.giftClaimed, true);
});
test('Postgres 探活：ping 成功', async () => {
  const { store } = createStore();
  assert.equal(await store.ping(), true);
});
test('聊天落库：写入、按桌查询、过滤后文本原样保存', async () => {
  const { store } = createStore();
  await store.createUser(user(U1));

  await store.appendChat({
    tableId: 't_chat',
    handId: 'h_1',
    userId: U1,
    seatIndex: 2,
    text: '*** 你好',
    kind: 'text',
    createdAt: Date.UTC(2026, 10, 29, 4, 0, 0),
  });
  await store.appendChat({
    tableId: 't_chat',
    handId: null,
    userId: null,
    seatIndex: -1,
    text: 'GG',
    kind: 'quick',
    createdAt: Date.UTC(2026, 10, 29, 4, 1, 0),
  });

  const list = await store.listChat('t_chat', 10);
  assert.equal(list.length, 2);
  assert.equal(list[0].text, '*** 你好', '过滤后的文本应原样落库');
  assert.equal(list[0].userId, U1);
  assert.equal(list[0].handId, 'h_1');
  assert.equal(list[1].kind, 'quick');
  assert.equal(list[1].userId, null);
  assert.equal((await store.listChat('t_other', 10)).length, 0);
});

test('举报落库：举报人与被举报人', async () => {
  const { store } = createStore();
  await store.createUser(user(U1));
  await store.createUser(user(U2));

  await store.appendReport({
    reporterId: U1,
    targetUserId: U2,
    tableId: 't_chat',
    reason: 'spam',
    createdAt: Date.UTC(2026, 10, 29, 4, 2, 0),
  });

  const list = await store.listReports(10);
  assert.equal(list.length, 1);
  assert.equal(list[0].reporterId, U1);
  assert.equal(list[0].targetUserId, U2);
  assert.equal(list[0].reason, 'spam');
});