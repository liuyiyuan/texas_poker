/**
 * 冒烟脚本：对一个已启动的服务跑一遍核心链路。
 * 用法：node scripts/smoke.ts   （BASE_URL 可选，默认 http://127.0.0.1:8080）
 */

const base = process.env.BASE_URL ?? 'http://127.0.0.1:8080';

async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function ok(label: string, condition: boolean, detail = ''): void {
  console.log(`${condition ? '✔' : '✖'} ${label}${detail ? `  ${detail}` : ''}`);
  if (!condition) process.exitCode = 1;
}

const health = await call('GET', '/api/health');
ok('健康检查', health.status === 200);

const login = await call('POST', '/api/auth/guest', { body: { nickname: 'Smoke' } });
const token: string = login.json?.data?.token ?? '';
ok('游客登录', login.status === 200 && token.length > 0, token ? '' : JSON.stringify(login.json));

const gift = await call('POST', '/api/coins/daily-gift', { token });
ok('每日赠送 100M', gift.status === 200 && gift.json?.data?.amount === '100000000', JSON.stringify(gift.json?.data));

const checkin = await call('POST', '/api/coins/checkin', { token });
ok('签到 5M', checkin.status === 200, JSON.stringify(checkin.json?.data));

const status = await call('GET', '/api/coins/status', { token });
ok('余额 105M', status.json?.data?.balance === '105000000', `balance=${status.json?.data?.balance}`);

const levels = await call('GET', '/api/table-levels');
ok('牌桌级别 L1~L7', levels.status === 200 && levels.json?.data?.length === 7);

const match = await call('POST', '/api/tables/quick-match', {
  token,
  body: { levelId: 'L1', buyIn: 200_000 },
});
ok('进入匹配队列', match.status === 200 && Boolean(match.json?.data?.ticket), JSON.stringify(match.json?.data));

const cancel = await call('POST', '/api/tables/quick-match/cancel', { token });
ok('取消匹配并退款', cancel.status === 200);

const after = await call('GET', '/api/coins/balance', { token });
ok('退款后余额恢复', after.json?.data?.balance === '105000000', `balance=${after.json?.data?.balance}`);

console.log('冒烟完成');
