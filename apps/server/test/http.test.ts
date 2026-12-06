import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApp } from '../src/app.ts';
import { testConfig } from '../src/config.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { MemoryStore } from '../src/store.ts';

function setup() {
  const ctx = buildApp({ config: testConfig(), store: new MemoryStore(), clock: new FakeClock() });
  return ctx;
}

async function guest(app: ReturnType<typeof setup>['app']): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/guest', payload: {} });
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body).data.token as string;
}

function authHeader(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

test('健康检查与游客登录', async (t) => {
  const ctx = setup();
  t.after(async () => {
    await ctx.gateway.close();
    await ctx.app.close();
  });

  const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(health.statusCode, 200);
  const healthData = JSON.parse(health.body).data;
  assert.equal(healthData.ok, true);
  assert.equal(healthData.storage.driver, 'memory');
  assert.equal(healthData.queue.ok, true);

  const token = await guest(ctx.app);
  const profile = await ctx.app.inject({ method: 'GET', url: '/api/user/profile', headers: authHeader(token) });
  assert.equal(profile.statusCode, 200);
  const user = JSON.parse(profile.body).data;
  assert.equal(user.isGuest, true);
  assert.equal(user.coins, '0');
});

test('未带 token 访问受保护接口返回 401', async (t) => {
  const ctx = setup();
  t.after(async () => {
    await ctx.gateway.close();
    await ctx.app.close();
  });

  const res = await ctx.app.inject({ method: 'GET', url: '/api/coins/balance' });
  assert.equal(res.statusCode, 401);
  assert.equal(JSON.parse(res.body).error.code, 'AUTH_REQUIRED');

  const bad = await ctx.app.inject({
    method: 'GET',
    url: '/api/coins/balance',
    headers: { authorization: 'Bearer not-a-token' },
  });
  assert.equal(bad.statusCode, 401);
});

test('AC-01：赠送 100M + 签到 5M，余额 105M；重复领取 409', async (t) => {
  const ctx = setup();
  t.after(async () => {
    await ctx.gateway.close();
    await ctx.app.close();
  });
  const token = await guest(ctx.app);

  const gift = await ctx.app.inject({ method: 'POST', url: '/api/coins/daily-gift', headers: authHeader(token) });
  assert.equal(gift.statusCode, 200);
  assert.equal(JSON.parse(gift.body).data.amount, '100000000');

  const again = await ctx.app.inject({ method: 'POST', url: '/api/coins/daily-gift', headers: authHeader(token) });
  assert.equal(again.statusCode, 409);
  assert.equal(JSON.parse(again.body).error.code, 'COIN_ALREADY_CLAIMED');

  const checkin = await ctx.app.inject({ method: 'POST', url: '/api/coins/checkin', headers: authHeader(token) });
  const checkinData = JSON.parse(checkin.body).data;
  assert.equal(checkinData.amount, '5000000');
  assert.equal(checkinData.balance, '105000000');

  const status = await ctx.app.inject({ method: 'GET', url: '/api/coins/status', headers: authHeader(token) });
  const statusData = JSON.parse(status.body).data;
  assert.equal(statusData.balance, '105000000');
  assert.equal(statusData.giftClaimed, true);
  assert.equal(statusData.checkinClaimed, true);
  assert.equal(statusData.streak, 1);
});

test('牌桌级别接口返回 L1~L7', async (t) => {
  const ctx = setup();
  t.after(async () => {
    await ctx.gateway.close();
    await ctx.app.close();
  });
  const res = await ctx.app.inject({ method: 'GET', url: '/api/table-levels' });
  const levels = JSON.parse(res.body).data;
  assert.equal(levels.length, 7);
  assert.equal(levels[0].id, 'L1');
  assert.equal(levels[0].bigBlind, '2000');
});

test('快速匹配：余额不足 409，领取后成功入队并冻结带入', async (t) => {
  const ctx = setup();
  t.after(async () => {
    await ctx.gateway.close();
    await ctx.app.close();
  });
  const token = await guest(ctx.app);

  const poor = await ctx.app.inject({
    method: 'POST',
    url: '/api/tables/quick-match',
    headers: authHeader(token),
    payload: { levelId: 'L1', buyIn: 200_000 },
  });
  assert.equal(poor.statusCode, 409);
  assert.equal(JSON.parse(poor.body).error.code, 'COIN_INSUFFICIENT');

  await ctx.app.inject({ method: 'POST', url: '/api/coins/daily-gift', headers: authHeader(token) });
  await ctx.app.inject({ method: 'POST', url: '/api/coins/checkin', headers: authHeader(token) });

  const ok = await ctx.app.inject({
    method: 'POST',
    url: '/api/tables/quick-match',
    headers: authHeader(token),
    payload: { levelId: 'L1', buyIn: 200_000 },
  });
  assert.equal(ok.statusCode, 200);
  const data = JSON.parse(ok.body).data;
  assert.ok(data.ticket);

  const balance = await ctx.app.inject({ method: 'GET', url: '/api/coins/balance', headers: authHeader(token) });
  assert.equal(JSON.parse(balance.body).data.balance, '104800000');

  const cancel = await ctx.app.inject({ method: 'POST', url: '/api/tables/quick-match/cancel', headers: authHeader(token) });
  assert.equal(cancel.statusCode, 200);
  const after = await ctx.app.inject({ method: 'GET', url: '/api/coins/balance', headers: authHeader(token) });
  assert.equal(JSON.parse(after.body).data.balance, '105000000');
});

test('前端静态资源：首页、样式、TS 按需擦除类型，路径穿越被拦截', async (t) => {
  const ctx = setup();
  t.after(async () => {
    await ctx.gateway.close();
    await ctx.app.close();
  });

  const home = await ctx.app.inject({ method: 'GET', url: '/' });
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /id="app"/);
  assert.match(String(home.headers['content-type']), /text\/html/);

  const css = await ctx.app.inject({ method: 'GET', url: '/styles.css' });
  assert.equal(css.statusCode, 200);
  assert.match(String(css.headers['content-type']), /text\/css/);

  const ts = await ctx.app.inject({ method: 'GET', url: '/src/main.ts' });
  assert.equal(ts.statusCode, 200);
  assert.match(String(ts.headers['content-type']), /javascript/);
  assert.ok(ts.body.includes('function mount'), '模块内容应保留');
  assert.ok(!ts.body.includes('interface View'), '类型声明应被擦除');

  const traversal = await ctx.app.inject({ method: 'GET', url: '/..%2fpackage.json' });
  assert.ok([403, 404].includes(traversal.statusCode), `穿越请求应被拒绝，实际 ${traversal.statusCode}`);
});