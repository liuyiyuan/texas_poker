import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { buildApp } from '../src/app.ts';
import { testConfig } from '../src/config.ts';
import { MemoryStore } from '../src/store.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Msg {
  type: string;
  seq?: number;
  payload: any;
}

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function collector(ws: WebSocket) {
  const messages: Msg[] = [];
  const waiters: Array<{ type: string; predicate?: (m: Msg) => boolean; resolve: (m: Msg) => void }> = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as Msg;
    messages.push(msg);
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i];
      if (w.type === msg.type && (!w.predicate || w.predicate(msg))) {
        waiters.splice(i, 1);
        i--;
        w.resolve(msg);
      }
    }
  });
  return {
    messages,
    wait(type: string, afterSeq = -1, timeoutMs = 5000): Promise<Msg> {
      const match = (m: Msg): boolean => m.type === type && (typeof m.seq !== 'number' || m.seq > afterSeq);
      const existing = messages.find(match);
      if (existing) return Promise.resolve(existing);
      return new Promise<Msg>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待超时: ${type}；已收到 ${messages.map((m) => m.type).join(',')}`)), timeoutMs);
        waiters.push({
          type,
          predicate: match,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
  };
}

const send = (ws: WebSocket, type: string, payload: unknown = {}): void => {
  ws.send(JSON.stringify({ v: 1, type, ts: Date.now(), payload }));
};

async function guest(base: string, nickname: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/guest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname }),
  });
  const token = ((await res.json()) as { data: { token: string } }).data.token;
  for (const path of ['/api/coins/daily-gift', '/api/coins/checkin']) {
    await fetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
  }
  return token;
}

test('聊天：过滤打码 + 2 秒限流 + 全桌广播（含快捷短语）', async (t) => {
  const config = testConfig();
  config.match.aiFillMs = 500;
  config.match.aiOpponents = 0;
  config.table.nextHandDelayMs = 100_000;
  config.chat.rateLimitMs = 5000;
  config.chat.maxLength = 120;

  const ctx = buildApp({ config, store: new MemoryStore() });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  ctx.gateway.attach(ctx.app.server);
  const ticker = setInterval(() => {
    void ctx.matcher.tick();
  }, 5);
  const { port } = ctx.app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const tokenA = await guest(base, 'A');
  const tokenB = await guest(base, 'B');
  const wsA = await connect(`ws://127.0.0.1:${port}/ws`);
  const wsB = await connect(`ws://127.0.0.1:${port}/ws`);
  const rxA = collector(wsA);
  const rxB = collector(wsB);

  t.after(async () => {
    clearInterval(ticker);
    wsA.close();
    wsB.close();
    for (const room of ctx.rooms.all()) room.close();
    await ctx.gateway.close();
    await ctx.app.close();
  });

  send(wsA, 'auth', { token: tokenA });
  send(wsB, 'auth', { token: tokenB });
  const readyA = await rxA.wait('ready');
  const readyB = await rxB.wait('ready');
  const userAId = readyA.payload.userId as string;
  const userBId = readyB.payload.userId as string;

  for (const token of [tokenA, tokenB]) {
    const res = await fetch(`${base}/api/tables/quick-match`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ levelId: 'L1', buyIn: 200_000 }),
    });
    assert.equal(res.status, 200);
  }
  const found = await rxA.wait('match.found');
  const tableId = found.payload.tableId as string;
  await rxB.wait('match.found');
  send(wsA, 'table.join', { tableId });
  send(wsB, 'table.join', { tableId });
  await rxA.wait('table.state');
  await rxB.wait('table.state');

  // 1) 敏感词被打码，且全桌都能收到
  send(wsA, 'chat.send', { text: '你个傻逼', kind: 'text' });
  const msgA = await rxA.wait('chat.message');
  const msgB = await rxB.wait('chat.message');
  for (const m of [msgA, msgB]) {
    const p = m.payload as { text: string; filtered: boolean; nickname: string; seat: number; userId: string };
    assert.equal(p.text, '你个***');
    assert.equal(p.filtered, true);
    assert.equal(p.nickname, 'A');
    assert.equal(typeof p.seat, 'number');
    assert.equal(typeof p.userId, 'string');
  }

  // 2) 限流：同一人 5 秒内第二条被拒
  send(wsA, 'chat.send', { text: '再来一条', kind: 'text' });
  const err = await rxA.wait('err');
  assert.equal((err.payload as { code: string }).code, 'CHAT_RATE_LIMITED');

  // 3) 换人不受影响，快捷短语（kind=quick）原样广播
  send(wsB, 'chat.send', { text: 'GG', kind: 'quick' });
  const quick = await rxA.wait('chat.message', msgA.seq ?? -1);
  const q = quick.payload as { text: string; kind: string; nickname: string; filtered: boolean };
  assert.equal(q.text, 'GG');
  assert.equal(q.kind, 'quick');
  assert.equal(q.nickname, 'B');
  assert.equal(q.filtered, false);
});

test('聊天落库与举报：数据库能查到过滤后的消息和举报记录', async (t) => {
  const config = testConfig();
  config.match.aiFillMs = 500;
  config.match.aiOpponents = 0;
  config.table.nextHandDelayMs = 100_000;

  const ctx = buildApp({ config, store: new MemoryStore() });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  ctx.gateway.attach(ctx.app.server);
  const ticker = setInterval(() => {
    void ctx.matcher.tick();
  }, 5);
  const { port } = ctx.app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  const tokenA = await guest(base, 'A');
  const tokenB = await guest(base, 'B');
  const wsA = await connect(`ws://127.0.0.1:${port}/ws`);
  const wsB = await connect(`ws://127.0.0.1:${port}/ws`);
  const rxA = collector(wsA);
  const rxB = collector(wsB);

  t.after(async () => {
    clearInterval(ticker);
    wsA.close();
    wsB.close();
    for (const room of ctx.rooms.all()) room.close();
    await ctx.gateway.close();
    await ctx.app.close();
  });

  send(wsA, 'auth', { token: tokenA });
  send(wsB, 'auth', { token: tokenB });
  const readyA = await rxA.wait('ready');
  const readyB = await rxB.wait('ready');
  const userAId = readyA.payload.userId as string;
  const userBId = readyB.payload.userId as string;

  for (const token of [tokenA, tokenB]) {
    const res = await fetch(`${base}/api/tables/quick-match`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ levelId: 'L1', buyIn: 200_000 }),
    });
    assert.equal(res.status, 200);
  }
  const found = await rxA.wait('match.found');
  const tableId = found.payload.tableId as string;
  await rxB.wait('match.found');
  send(wsA, 'table.join', { tableId });
  send(wsB, 'table.join', { tableId });
  await rxA.wait('table.state');
  await rxB.wait('table.state');

  send(wsA, 'chat.send', { text: '你个傻逼', kind: 'text' });
  await rxA.wait('chat.message');

  let chats = await ctx.store.listChat(tableId, 10);
  for (let i = 0; i < 60 && chats.length === 0; i++) {
    await sleep(10);
    chats = await ctx.store.listChat(tableId, 10);
  }
  assert.equal(chats.length, 1, '聊天应落库');
  assert.equal(chats[0].text, '你个***', '落库的是过滤后的文本');
  assert.equal(chats[0].userId, userAId);
  assert.equal(chats[0].kind, 'text');

  // 举报
  send(wsA, 'chat.report', { targetUserId: userBId, reason: 'spam' });
  let reports = await ctx.store.listReports(10);
  for (let i = 0; i < 60 && reports.length === 0; i++) {
    await sleep(10);
    reports = await ctx.store.listReports(10);
  }
  assert.equal(reports.length, 1, '举报应落库');
  assert.equal(reports[0].reporterId, userAId);
  assert.equal(reports[0].targetUserId, userBId);
  assert.equal(reports[0].reason, 'spam');

  // 举报自己会被拒
  send(wsA, 'chat.report', { targetUserId: userAId, reason: 'x' });
  const err = await rxA.wait('err');
  assert.equal((err.payload as { code: string }).code, 'CHAT_REPORT_SELF');
});