/**
 * 撮合队列端口。内存实现用于单机/测试，Redis 实现用于多实例共享队列。
 * 队列只存「排队中的人」，配对结果仍由 Room 分配座位。
 */

export interface QueueEntry {
  ticket: string;
  userId: string;
  nickname: string;
  levelId: string;
  buyIn: number;
  enqueuedAt: number;
}

export interface MatchQueuePort {
  /** 返回 1-based 排队位置 */
  enqueue(entry: QueueEntry): Promise<number>;
  get(userId: string): Promise<QueueEntry | null>;
  remove(userId: string): Promise<QueueEntry | null>;
  list(levelId: string): Promise<QueueEntry[]>;
  levels(): Promise<string[]>;
  size(): Promise<number>;
  dropLevel(levelId: string): Promise<void>;
  ping?(): Promise<boolean>;
  close?(): Promise<void>;
}

export class MemoryMatchQueue implements MatchQueuePort {
  private queues = new Map<string, QueueEntry[]>();

  async enqueue(entry: QueueEntry): Promise<number> {
    const list = this.queues.get(entry.levelId) ?? [];
    list.push(entry);
    list.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
    this.queues.set(entry.levelId, list);
    return list.indexOf(entry) + 1;
  }

  async get(userId: string): Promise<QueueEntry | null> {
    for (const list of this.queues.values()) {
      const found = list.find((e) => e.userId === userId);
      if (found) return found;
    }
    return null;
  }

  async remove(userId: string): Promise<QueueEntry | null> {
    for (const [levelId, list] of this.queues) {
      const idx = list.findIndex((e) => e.userId === userId);
      if (idx >= 0) {
        const [entry] = list.splice(idx, 1);
        if (list.length === 0) this.queues.delete(levelId);
        return entry;
      }
    }
    return null;
  }

  async list(levelId: string): Promise<QueueEntry[]> {
    return [...(this.queues.get(levelId) ?? [])];
  }

  async levels(): Promise<string[]> {
    return [...this.queues.keys()];
  }

  async size(): Promise<number> {
    let n = 0;
    for (const list of this.queues.values()) n += list.length;
    return n;
  }

  async dropLevel(levelId: string): Promise<void> {
    this.queues.delete(levelId);
  }
}

/** 只声明用到的 Redis 命令，便于 ioredis / ioredis-mock 注入 */
export interface RedisLike {
  zadd(key: string, score: number, member: string): Promise<number | string>;
  zrange(key: string, start: number, stop: number): Promise<string[]>;
  zrem(key: string, member: string): Promise<number>;
  zcard(key: string): Promise<number>;
  zrank(key: string, member: string): Promise<number | null>;
  sadd(key: string, member: string): Promise<number>;
  smembers(key: string): Promise<string[]>;
  srem(key: string, member: string): Promise<number>;
  ping(): Promise<string>;
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  quit?(): Promise<unknown>;
}

const LEVELS_KEY = 'match:levels';
const queueKey = (levelId: string): string => `match:q:${levelId}`;
const userKey = (userId: string): string => `match:u:${userId}`;

export class RedisMatchQueue implements MatchQueuePort {
  private redis: RedisLike;

  constructor(redis: RedisLike) {
    this.redis = redis;
  }

  async enqueue(entry: QueueEntry): Promise<number> {
    const member = JSON.stringify(entry);
    await this.redis.zadd(queueKey(entry.levelId), entry.enqueuedAt, member);
    await this.redis.sadd(LEVELS_KEY, entry.levelId);
    await this.redis.set(userKey(entry.userId), member, 'EX', 3600);
    const rank = (await this.redis.zrank(queueKey(entry.levelId), member)) ?? 0;
    return rank + 1;
  }

  async get(userId: string): Promise<QueueEntry | null> {
    const raw = await this.redis.get(userKey(userId));
    return raw ? (JSON.parse(raw) as QueueEntry) : null;
  }

  async remove(userId: string): Promise<QueueEntry | null> {
    const entry = await this.get(userId);
    if (!entry) return null;
    await this.redis.zrem(queueKey(entry.levelId), JSON.stringify(entry));
    await this.redis.del(userKey(userId));
    const left = await this.redis.zcard(queueKey(entry.levelId));
    if (left === 0) await this.redis.srem(LEVELS_KEY, entry.levelId);
    return entry;
  }

  async list(levelId: string): Promise<QueueEntry[]> {
    const members = await this.redis.zrange(queueKey(levelId), 0, -1);
    return members.map((m) => JSON.parse(m) as QueueEntry);
  }

  async levels(): Promise<string[]> {
    return this.redis.smembers(LEVELS_KEY);
  }

  async size(): Promise<number> {
    const levels = await this.levels();
    let n = 0;
    for (const levelId of levels) n += await this.redis.zcard(queueKey(levelId));
    return n;
  }

  async dropLevel(levelId: string): Promise<void> {
    await this.redis.del(queueKey(levelId));
    await this.redis.srem(LEVELS_KEY, levelId);
  }

  async ping(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === 'PONG';
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.redis.quit?.();
  }
}
