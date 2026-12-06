import { test } from 'node:test';
import assert from 'node:assert/strict';
import RedisMock from 'ioredis-mock';
import { MemoryMatchQueue, RedisMatchQueue, type MatchQueuePort, type QueueEntry, type RedisLike } from '../src/queue.ts';

function entry(userId: string, enqueuedAt: number, levelId = 'L1'): QueueEntry {
  return { ticket: `t_${userId}`, userId, nickname: userId, levelId, buyIn: 200_000, enqueuedAt };
}

async function redisQueue(): Promise<{ queue: MatchQueuePort; redis: RedisLike }> {
  const redis = new RedisMock() as unknown as RedisLike & { flushall(): Promise<unknown> };
  // ioredis-mock 实例间共享存储，测试前必须清空
  await redis.flushall();
  return { queue: new RedisMatchQueue(redis) as MatchQueuePort, redis };
}

test('Redis 队列：入队顺序与位置', async () => {
  const { queue } = await redisQueue();
  assert.equal(await queue.enqueue(entry('u1', 1000)), 1);
  assert.equal(await queue.enqueue(entry('u2', 1001)), 2);
  assert.equal(await queue.enqueue(entry('u3', 1002)), 3);

  const list = await queue.list('L1');
  assert.deepEqual(
    list.map((e) => e.userId),
    ['u1', 'u2', 'u3'],
  );
  assert.equal(await queue.size(), 3);
});

test('Redis 队列：乱序入队按 enqueuedAt 排序', async () => {
  const { queue } = await redisQueue();
  await queue.enqueue(entry('late', 5000));
  await queue.enqueue(entry('early', 1000));
  const list = await queue.list('L1');
  assert.deepEqual(
    list.map((e) => e.userId),
    ['early', 'late'],
  );
});

test('Redis 队列：按用户取出与移除', async () => {
  const { queue } = await redisQueue();
  await queue.enqueue(entry('u1', 1000));
  const got = await queue.get('u1');
  assert.equal(got?.ticket, 't_u1');

  const removed = await queue.remove('u1');
  assert.equal(removed?.userId, 'u1');
  assert.equal(await queue.size(), 0);
  assert.equal(await queue.get('u1'), null);
  assert.equal(await queue.remove('u1'), null);
});

test('Redis 队列：清空后 levels 集合同步清理', async () => {
  const { queue } = await redisQueue();
  await queue.enqueue(entry('u1', 1000, 'L1'));
  await queue.enqueue(entry('u2', 1001, 'L3'));
  assert.deepEqual((await queue.levels()).sort(), ['L1', 'L3']);

  await queue.remove('u1');
  assert.deepEqual(await queue.levels(), ['L3']);
  await queue.dropLevel('L3');
  assert.deepEqual(await queue.levels(), []);
});

test('Redis 队列：同一用户重复入队不产生重复条目', async () => {
  const { queue } = await redisQueue();
  await queue.enqueue(entry('u1', 1000));
  await queue.enqueue(entry('u1', 1000));
  assert.equal(await queue.size(), 1);
});

test('内存队列与 Redis 队列行为一致', async () => {
  const memory = new MemoryMatchQueue();
  const { queue: redis } = await redisQueue();

  for (const q of [memory, redis]) {
    assert.equal(await q.enqueue(entry('a', 100)), 1);
    assert.equal(await q.enqueue(entry('b', 200)), 2);
    assert.deepEqual(
      (await q.list('L1')).map((e) => e.userId),
      ['a', 'b'],
    );
    assert.equal((await q.get('a'))?.buyIn, 200_000);
    assert.equal((await q.remove('a'))?.userId, 'a');
    assert.equal(await q.size(), 1);
    assert.deepEqual(await q.levels(), ['L1']);
    await q.dropLevel('L1');
    assert.equal(await q.size(), 0);
    assert.deepEqual(await q.levels(), []);
  }
});

test('Redis 探活：ping 成功', async () => {
  const { queue } = await redisQueue();
  assert.equal(await queue.ping?.(), true);
});