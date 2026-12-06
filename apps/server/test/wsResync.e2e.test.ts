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
  tableId?: string;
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
    lastSeq(): number {
      return messages.reduce((max, m) => (typeof m.seq === 'number' ? Math.max(max, m.seq) : max), 0);
    },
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

test('WS 重连：带 sinceSeq 走增量补帧，事件不丢不重', async (t) => {
  const config = testConfig();
  config.match.aiFillMs = 500; // 足够两人先后入队，避免各自配 AI
  config.match.aiOpponents = 0; // 两个真人同桌
  config.table.actionTimeoutMs = 30_000;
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
  await rxA.wait('ready');
  await rxB.wait('ready');

  for (const token of [tokenA, tokenB]) {
    const res = await fetch(`${base}/api/tables/quick-match`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ levelId: 'L1', buyIn: 200_000 }),
    });
    assert.equal(res.status, 200);
  }

  const foundA = await rxA.wait('match.found');
  const tableId = foundA.payload.tableId as string;
  await rxB.wait('match.found');
  send(wsA, 'table.join', { tableId });
  send(wsB, 'table.join', { tableId });
  await rxA.wait('table.state');
  await rxB.wait('table.state');
  await rxA.wait('hand.start');

  const seatOf = (nickname: string): number => {
    const room = ctx.rooms.get(tableId);
    assert.ok(room, '房间应存在');
    const seat = room!.seats.find((s) => s.nickname === nickname);
    assert.ok(seat, `座位应存在: ${nickname}`);
    return seat!.seat;
  };
  const seatA = seatOf('A');
  const seatB = seatOf('B');

  // 把行动权推进到 B：若先轮到 A，就让 A 跟注/过牌
  let cursor = 0;
  for (let i = 0; i < 4; i++) {
    const req = await rxA.wait('game.action_required', cursor);
    cursor = req.seq ?? cursor;
    if ((req.payload as { seat: number }).seat === seatB) break;
    const actions = (req.payload as { actions: string[] }).actions;
    send(wsA, 'game.action', { action: actions.includes('check') ? 'check' : 'call', actionId: `a-${i}` });
    const done = await rxA.wait('game.action_done', cursor);
    cursor = done.seq ?? cursor;
  }

  const since = rxA.lastSeq();
  assert.ok(since > 0, '断线前应已收到带 seq 的事件');

  // A 断线；B 行动（A 收不到）
  wsA.close();
  await sleep(50);
  const needB = await rxB.wait('game.action_required', 0);
  assert.equal((needB.payload as { seat: number }).seat, seatB, '应轮到 B');
  const bActions = (needB.payload as { actions: string[] }).actions;
  send(wsB, 'game.action', { action: bActions.includes('check') ? 'check' : 'call', actionId: 'b-1' });
  await rxB.wait('game.action_done', 0);

  // A 重连：带 sinceSeq
  const wsA2 = await connect(`ws://127.0.0.1:${port}/ws`);
  const rxA2 = collector(wsA2);
  t.after(() => wsA2.close());
  send(wsA2, 'auth', { token: tokenA });
  await rxA2.wait('ready');
  send(wsA2, 'table.join', { tableId, sinceSeq: since });

  const result = await rxA2.wait('table.sync_result');
  const payload = result.payload as { fromSeq: number; events: Array<{ seq: number; type: string }> };
  assert.equal(payload.fromSeq, since);
  assert.ok(payload.events.length > 0, '应补到 B 行动期间的事件');
  assert.ok(payload.events.every((e) => e.seq > since), '只补缺口之后的事件');
  const seqs = payload.events.map((e) => e.seq);
  assert.equal(new Set(seqs).size, seqs.length, '不能重复');
  assert.ok(payload.events.some((e) => e.type === 'game.action_done'), '应补到 B 的行动广播');
  assert.ok(rxA2.lastSeq() >= seqs[seqs.length - 1], '客户端 lastSeq 应推进到最新');
});
