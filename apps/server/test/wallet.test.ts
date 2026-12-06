import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testConfig } from '../src/config.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { MemoryStore } from '../src/store.ts';
import { AuthService } from '../src/modules/auth.ts';
import { WalletService } from '../src/modules/wallet.ts';
import { AppError } from '../src/errors.ts';
import { nextResetAt } from '../src/shared/domain.ts';

function setup(opts: { at?: number; overrides?: Parameters<typeof testConfig>[0] } = {}) {
  const config = testConfig(opts.overrides ?? {});
  const store = new MemoryStore();
  const clock = new FakeClock(opts.at ?? Date.UTC(2026, 10, 29, 4, 0, 0)); // 上海 12:00
  const auth = new AuthService(store, config, clock);
  const wallet = new WalletService(store, config, clock);
  return { config, store, clock, auth, wallet };
}

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
    assert.fail(`应当抛出 ${code}`);
  } catch (e) {
    assert.ok(e instanceof AppError, `应为 AppError，实际 ${String(e)}`);
    assert.equal((e as AppError).code, code);
  }
}

test('AC-01/AC-02：首日赠送 100M + 签到 5M，重复领取被拒', async () => {
  const { auth, wallet } = setup();
  const { user } = await auth.guestLogin({});
  assert.equal(await wallet.balance(user.id), 0);

  const gift = await wallet.claimDailyGift(user.id);
  assert.equal(gift.credited, 100_000_000);
  await expectCode(wallet.claimDailyGift(user.id), 'COIN_ALREADY_CLAIMED');

  const checkin = await wallet.claimCheckin(user.id);
  assert.equal(checkin.credited, 5_000_000);
  assert.equal(checkin.streak, 1);
  await expectCode(wallet.claimCheckin(user.id), 'COIN_ALREADY_CLAIMED');

  assert.equal(await wallet.balance(user.id), 105_000_000);
  const status = await wallet.status(user.id);
  assert.equal(status.giftClaimed, true);
  assert.equal(status.checkinClaimed, true);
});

test('日切按用户时区：跨过上海 00:00 后可再次领取', async () => {
  const { auth, wallet, clock } = setup({ at: Date.UTC(2026, 10, 29, 15, 30, 0) }); // 上海 23:30
  const { user } = await auth.guestLogin({});
  await wallet.claimDailyGift(user.id);
  await expectCode(wallet.claimDailyGift(user.id), 'COIN_ALREADY_CLAIMED');

  clock.advance(60 * 60 * 1000); // 上海次日 00:30
  const second = await wallet.claimDailyGift(user.id);
  assert.equal(second.credited, 100_000_000);
  assert.equal(await wallet.balance(user.id), 200_000_000);
});

test('连续签到：跨日 +1，断签归 1，第 7 天送连签奖励', async () => {
  const { auth, wallet, clock } = setup();
  const { user } = await auth.guestLogin({});
  const day = 86_400_000;

  let streak = 0;
  for (let i = 0; i < 7; i++) {
    const res = await wallet.claimCheckin(user.id);
    streak = res.streak;
    assert.equal(streak, i + 1);
    if (i < 6) clock.advance(day);
  }
  assert.equal(streak, 7);

  // 连签 7 天的总入账：7 × 5M + 5M 奖励
  assert.equal(await wallet.balance(user.id), 7 * 5_000_000 + 5_000_000);

  // 断签一天后归 1
  clock.advance(2 * day);
  const after = await wallet.claimCheckin(user.id);
  assert.equal(after.streak, 1);
});

test('金币上限：超额部分被截断并标记 capped', async () => {
  const { auth, wallet, clock } = setup({ overrides: { coinCap: 150_000_000 } });
  const { user } = await auth.guestLogin({});
  const first = await wallet.claimDailyGift(user.id);
  assert.equal(first.capped, false);

  clock.advance(86_400_000);
  const second = await wallet.claimDailyGift(user.id);
  assert.equal(second.credited, 50_000_000);
  assert.equal(second.capped, true);
  assert.equal(await wallet.balance(user.id), 150_000_000);
});

test('流水：每笔变动都有记录且 balanceAfter 正确', async () => {
  const { auth, wallet } = setup();
  const { user } = await auth.guestLogin({});
  await wallet.claimDailyGift(user.id);
  await wallet.claimCheckin(user.id);

  const txs = await wallet.transactions(user.id);
  assert.equal(txs.length, 2);
  assert.equal(txs[0].type, 'DAILY_CHECKIN');
  assert.equal(txs[0].balanceAfter, 105_000_000);
  assert.equal(txs[1].type, 'DAILY_GIFT');
  assert.equal(txs[1].balanceAfter, 100_000_000);
});

test('入座冻结与结算：hold → cashout 反映净盈亏', async () => {
  const { auth, wallet } = setup();
  const { user } = await auth.guestLogin({});
  await wallet.claimDailyGift(user.id);
  await wallet.claimCheckin(user.id); // 105M

  await wallet.hold(user.id, 200_000, 'join:1');
  assert.equal(await wallet.balance(user.id), 105_000_000 - 200_000);

  // 赢 50k 离桌
  await wallet.cashout(user.id, 200_000, 250_000);
  assert.equal(await wallet.balance(user.id), 105_050_000);
});

test('余额不足无法冻结', async () => {
  const { auth, wallet } = setup();
  const { user } = await auth.guestLogin({});
  await expectCode(wallet.hold(user.id, 1_000_000, 'join:2'), 'COIN_INSUFFICIENT');
});

test('nextResetAt 等于该时区次日 00:00 的 UTC 瞬时', () => {
  const at = new Date('2026-11-29T04:00:00.000Z'); // 上海 12:00
  assert.equal(nextResetAt(at, 'Asia/Shanghai').toISOString(), '2026-11-29T16:00:00.000Z');
  assert.equal(nextResetAt(at, 'UTC').toISOString(), '2026-11-30T00:00:00.000Z');
});
