/**
 * 真库连接自检：不启动服务，只验证「连得上 + 结构对 + 种子在 + 约束生效」。
 *
 * 用法：
 *   DATABASE_URL=postgres://... [DATABASE_SSL=1] [REDIS_URL=rediss://...] node scripts/db-check.ts
 *   或 npm run db:check
 */
import { Pool } from 'pg';
import { Redis } from 'ioredis';

const databaseUrl = process.env.DATABASE_URL;
const useSsl = process.env.DATABASE_SSL === '1';
const redisUrl = process.env.REDIS_URL;

let failures = 0;

function ok(label: string, detail = ''): void {
  console.log(`✔ ${label}${detail ? `  ${detail}` : ''}`);
}

function bad(label: string, detail = ''): void {
  failures += 1;
  console.log(`✖ ${label}${detail ? `  ${detail}` : ''}`);
}

if (!databaseUrl) {
  console.error('缺少 DATABASE_URL。示例：postgres://poker:poker@127.0.0.1:5432/poker');
  console.error('（只检查 Redis 的话可以给 REDIS_URL，跳过 PG）');
  if (!redisUrl) process.exit(1);
}

const pool = databaseUrl
  ? new Pool({
      connectionString: databaseUrl,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 8000,
      max: Number(process.env.PG_POOL_MAX ?? 5),
    })
  : null;

async function checkPostgres(): Promise<void> {
  if (!pool) return;
  try {
    const version = await pool.query<{ version: string }>('SELECT version()');
    ok('PostgreSQL 连接成功', version.rows[0].version.split(',')[0]);
  } catch (e) {
    bad('PostgreSQL 连接失败', (e as Error).message);
    return;
  }

  const tables = await pool.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'",
  );
  const n = tables.rows[0]?.n ?? 0;
  if (n >= 15) ok(`已建表`, `${n} 张`);
  else bad('表结构不完整', `只有 ${n} 张，先跑 npm run db:migrate`);

  const levels = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM table_levels');
  const ln = levels.rows[0]?.n ?? 0;
  if (ln === 7) ok('盲注级别种子', `${ln} 级`);
  else bad('种子数据缺失', `table_levels=${ln}，应为 7`);

  const ai = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM ai_profiles');
  ok('AI 档案', `${ai.rows[0]?.n ?? 0} 套`);

  const constraints = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_constraint WHERE conname = 'coin_claims_user_id_biz_date_type_key'`,
  );
  if ((constraints.rows[0]?.n ?? 0) > 0) ok('日频领取唯一键存在');
  else bad('缺少 coin_claims 唯一键', '幂等会失效，请检查 schema');

  const negative = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM wallets WHERE balance < 0 OR held < 0',
  );
  if ((negative.rows[0]?.n ?? 0) === 0) ok('钱包无非负异常');
  else bad('钱包存在负数', `${negative.rows[0].n} 行`);

  const dupClaims = await pool.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM (SELECT 1 FROM coin_claims GROUP BY user_id, biz_date, type HAVING count(*) > 1) t',
  );
  if ((dupClaims.rows[0]?.n ?? 0) === 0) ok('领取记录无重复');
  else bad('存在重复领取记录', `${dupClaims.rows[0].n} 组`);
}

async function checkRedis(): Promise<void> {
  if (!redisUrl) {
    console.log('· 未提供 REDIS_URL，跳过 Redis 检查（单机内存队列也能跑）');
    return;
  }
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
  try {
    await redis.connect();
    const pong = await redis.ping();
    ok('Redis 连接成功', pong);
    await redis.set('poker:dbcheck', String(Date.now()), 'EX', 30);
    const value = await redis.get('poker:dbcheck');
    if (value) ok('Redis 读写正常');
    else bad('Redis 写入后读不到');
    await redis.del('poker:dbcheck');

    const level = await redis.zadd('poker:dbcheck:zset', 1, 'a');
    const rank = await redis.zrank('poker:dbcheck:zset', 'a');
    if (level >= 0 && rank === 0) ok('撮合队列所需 ZSET 命令可用');
    else bad('ZSET 命令异常', `zadd=${level} zrank=${rank}`);
    await redis.del('poker:dbcheck:zset');
  } catch (e) {
    bad('Redis 连接失败', (e as Error).message);
  } finally {
    redis.disconnect();
  }
}

try {
  await checkPostgres();
  await checkRedis();
} finally {
  await pool?.end().catch(() => {});
}

console.log('');
if (failures > 0) {
  console.log(`自检未通过：${failures} 项失败。`);
  process.exit(1);
}
console.log('自检通过：可以设置 STORE_DRIVER=pg QUEUE_DRIVER=redis SNAPSHOT_DRIVER=redis 起服务了。');
