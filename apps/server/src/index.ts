import { Pool } from 'pg';
import { Redis } from 'ioredis';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { MemoryStore } from './store.ts';
import { PgStore, type SqlPool } from './storePg.ts';
import { MemoryMatchQueue, RedisMatchQueue, type MatchQueuePort, type RedisLike } from './queue.ts';
import { MemorySnapshotStore, RedisSnapshotStore, type RedisHashLike, type RoomSnapshotStore } from './snapshot.ts';

const config = loadConfig();

const store =
  config.storage.driver === 'pg'
    ? new PgStore(
        new Pool({
          connectionString: config.storage.databaseUrl,
          max: config.storage.poolMax,
          ssl: config.storage.ssl ? { rejectUnauthorized: false } : undefined,
          connectionTimeoutMillis: config.storage.connectionTimeoutMs,
          idleTimeoutMillis: 30_000,
        }) as unknown as SqlPool,
      )
    : new MemoryStore();

const redis =
  config.queue.driver === 'redis' || config.snapshot.driver === 'redis'
    ? new Redis(config.queue.redisUrl, {
        password: config.queue.password || undefined,
        tls: config.queue.tls ? {} : undefined,
        maxRetriesPerRequest: 2,
        retryStrategy: (times) => Math.min(2000, times * 100),
      })
    : null;

const queue: MatchQueuePort = redis
  ? new RedisMatchQueue(redis as unknown as RedisLike)
  : new MemoryMatchQueue();

const snapshots: RoomSnapshotStore = redis
  ? new RedisSnapshotStore(redis as unknown as RedisHashLike)
  : new MemorySnapshotStore();

const ctx = buildApp({ config, store, queue, snapshots });

// 先恢复牌桌，再对外提供服务：重连的客户端能立刻拿到在局状态
await ctx.restoreFromSnapshots();
await ctx.app.listen({ port: config.port, host: config.host });
ctx.gateway.attach(ctx.app.server);

const ticker = setInterval(() => {
  ctx.matcher.tick().catch((err) => console.error('[matcher]', err));
}, config.match.tickMs);

console.log(
  `[server] listening on http://${config.host}:${config.port}  (ws: /ws, store: ${config.storage.driver}, queue: ${config.queue.driver}, snapshot: ${config.snapshot.driver})`,
);

async function shutdown(): Promise<void> {
  clearInterval(ticker);
  await ctx.close();
  redis?.quit().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
