import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { buildApp } from '../src/app.ts';
import { testConfig } from '../src/config.ts';
import { MemoryStore } from '../src/store.ts';

interface Msg {
  v: number;
  type: string;
  seq?: number;
  tableId?: string;
  payload: Record<string, unknown> & { actions?: string[]; tableId?: string; handId?: string };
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
  const waiters: Array<{ type: string; predicate?: (m: Msg) => boolean; resolve: (m: Msg) => void; reject: (e: Error) => void }> = [];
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
    wait(type: string, timeoutMs = 4000, predicate?: (m: Msg) => boolean): Promise<Msg> {
      const existing = messages.find((m) => m.type === type && (!predicate || predicate(m)));
      if (existing) return Promise.resolve(existing);
      return new Promise<Msg>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.type === type);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`等待超时: ${type}；已收到 ${messages.map((m) => m.type).join(',')}`));
        }, timeoutMs);
        waiters.push({
          type,
          predicate,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
          reject,
        });
      });
    },
  };
}

const send = (ws: WebSocket, type: string, payload: unknown = {}): void => {
  ws.send(JSON.stringify({ v: 1, type, ts: Date.now(), payload }));
};

test('端到端：游客 → 领币 → 快速匹配 → 进桌 → 收到行动请求并行动', async (t) => {
  const ctx = buildApp({ config: testConfig(), store: new MemoryStore() });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  ctx.gateway.attach(ctx.app.server);

  const ticker = setInterval(() => {
    void ctx.matcher.tick();
  }, 5);

  t.after(async () => {
    clearInterval(ticker);
    for (const room of ctx.rooms.all()) room.close();
    await ctx.gateway.close();
    await ctx.app.close();
  });

  const { port } = ctx.app.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;

  // 1) 登录 + 领币
  const loginRes = await fetch(`${base}/api/auth/guest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ nickname: 'E2E' }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = (await loginRes.json()) as { data: { token: string } };
  const token = loginBody.data.token;

  for (const path of ['/api/coins/daily-gift', '/api/coins/checkin']) {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200, `${path} 失败`);
  }

  // 2) WS 连接 + 鉴权
  const ws = await connect(`ws://127.0.0.1:${port}/ws`);
  const rx = collector(ws);
  send(ws, 'auth', { token });
  const ready = await rx.wait('ready');
  assert.ok(ready.payload.userId);

  // 3) 快速匹配（单人 → aiFillMs 后配 AI）
  const matchRes = await fetch(`${base}/api/tables/quick-match`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ levelId: 'L1', buyIn: 200_000 }),
  });
  assert.equal(matchRes.status, 200);

  const found = await rx.wait('match.found', 5000);
  const tableId = found.payload.tableId as string;
  assert.ok(tableId, 'match.found 应带 tableId');

  // 4) 等开局（发牌先于进桌到达也允许），再进桌拿快照
  await rx.wait('hand.start', 5000);
  send(ws, 'table.join', { tableId });
  const state = await rx.wait('table.state');
  const seats = (state.payload as { table: { seats: Array<{ seat: number; isAI: boolean; hole: unknown }> } }).table.seats;
  assert.equal(seats.length, 2, '应是一人一 AI');
  const selfSeat = seats.find((s) => !s.isAI)!;
  assert.equal(Array.isArray(selfSeat.hole) && selfSeat.hole.length === 2, true, '自己底牌可见');
  const aiSeat = seats.find((s) => s.isAI)!;
  assert.equal(aiSeat.hole, null, 'AI 底牌不可见');

  // 5) 收到行动请求 → 行动
  const mySeatNo = selfSeat.seat;
  const actionReq = await rx.wait(
    'game.action_required',
    8000,
    (m) => (m.payload as { seat: number }).seat === mySeatNo,
  );
  const actions = actionReq.payload.actions as string[];
  assert.ok(actions.length > 0);
  const choice = actions.includes('check') ? 'check' : actions.includes('call') ? 'call' : 'fold';

  send(ws, 'game.action', { action: choice, actionId: 'a1' });
  const done = await rx.wait(
    'game.action_done',
    4000,
    (m) => (m.payload as { seat: number }).seat === mySeatNo,
  );
  assert.equal(done.payload.action, choice);

  ws.close();
});
