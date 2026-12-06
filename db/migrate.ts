/**
 * 初始化/升级数据库结构。
 * 用法：DATABASE_URL=postgres://... node db/migrate.ts
 *
 * 说明：schema.sql 已写成幂等（IF NOT EXISTS）并带种子配置，可重复执行；
 * 正式上线后应改为按版本号的增量迁移（schema_migrations）。
 */
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('缺少 DATABASE_URL，例如 postgres://poker:poker@127.0.0.1:5432/poker');
  process.exit(1);
}

const pool = new Pool({ connectionString: url });

async function run(file: string): Promise<void> {
  const sql = readFileSync(file, 'utf8');
  await pool.query(sql);
  console.log(`✔ ${file}`);
}

try {
  await run('db/schema.sql');
  await run('db/seed.sql');

  // schema.sql 是幂等全量脚本，这里记录基线版本，供将来做增量迁移时判断
  await pool.query(
    "INSERT INTO schema_migrations (version) VALUES ('0001_init') ON CONFLICT (version) DO NOTHING",
  );
  const versions = await pool.query<{ version: string }>(
    'SELECT version FROM schema_migrations ORDER BY version',
  );
  const levels = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM table_levels');
  console.log(
    `完成：table_levels = ${levels.rows[0].n}，版本 = [${versions.rows.map((v) => v.version).join(', ')}]`,
  );
} catch (e) {
  console.error('迁移失败:', e);
  process.exitCode = 1;
} finally {
  await pool.end();
}
