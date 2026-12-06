import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { JSDOM } from 'jsdom';
import WebSocket from 'ws';
import { buildApp } from '../../server/src/app.ts';
import { testConfig } from '../../server/src/config.ts';
import { MemoryStore } from '../../server/src/store.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 5000, label = ''): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v as T;
    if (Date.now() - started > timeoutMs) throw new Error(`waitFor 超时: ${label}`);
    await sleep(10);
  }
}

function text(): string {
  return (globalThis as any).document.body?.textContent ?? '';
}

function findButton(label: string): HTMLElement | null {
  const doc = (globalThis as any).document as Document;
  const nodes = [...doc.querySelectorAll('button')] as HTMLElement[];
  return nodes.find((b) => (b.textContent ?? '').trim().includes(label)) ?? null;
}

function click(node: HTMLElement | null): void {
  if (!node) throw new Error('元素不存在');
  node.dispatchEvent(new (globalThis as any).window.MouseEvent('click', { bubbles: true, cancelable: true }));
}

/**
 * 说明：本环境没有可用的浏览器二进制（Electron 缺失），
 * 因此用 jsdom + 真实 WS/REST 做端到端 UI 验证：
 * 真实服务、真实协议、真实视图代码，仅 DOM 由 jsdom 提供。
 */
function step(label: string): void { console.log('  ⟶', label); }

test('前端端到端（jsdom）：登录 → 领币 → 匹配 → 进桌 → 行动', async (t) => {
  const config = testConfig();
  config.match.aiFillMs = 1;
  config.table.actionTimeoutMs = 30_000;
  config.table.nextHandDelayMs = 20; // AI 可能弃牌结束这一手，需要快速开下一手

  const ctx = buildApp({ config, store: new MemoryStore() });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  ctx.gateway.attach(ctx.app.server);
  const ticker = setInterval(() => {
    void ctx.matcher.tick();
  }, 5);

  const { port } = ctx.app.server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  const dom = new JSDOM(
    '<!doctype html><html><body><div id="app"></div><div id="toast" hidden></div></body></html>',
    { url: `${origin}/`, pretendToBeVisual: true },
  );
  const g = globalThis as any;
  const realFetch = globalThis.fetch;

  g.window = dom.window;
  g.document = dom.window.document;
  g.localStorage = dom.window.localStorage;
  g.HTMLElement = dom.window.HTMLElement;
  g.Node = dom.window.Node;
  g.Event = dom.window.Event;
  g.MouseEvent = dom.window.MouseEvent;
  g.CustomEvent = dom.window.CustomEvent;
  g.WebSocket = WebSocket;
  g.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' && input.startsWith('/') ? origin + input : input;
    return realFetch(url as RequestInfo, init);
  };
  Object.defineProperty(globalThis, 'location', { value: dom.window.location, configurable: true });

  t.after(async () => {
    const { socket } = await import('../src/ws.ts');
    socket.disconnect();
    clearInterval(ticker);
    for (const room of ctx.rooms.all()) room.close();
    await ctx.gateway.close();
    await ctx.app.close();
    dom.window.close();
  });

  step('导入前端入口');
  await import('../src/main.ts');

  step('等待登录页');
  // 1) 登录页
  await waitFor(() => text().includes('游客一键进入'), 5000, '登录页');
  const input = dom.window.document.querySelector('.input') as HTMLInputElement;
  assert.ok(input, '应有昵称输入框');
  input.value = 'UI测试';
  const form = dom.window.document.querySelector('form')!;
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));

  step('提交登录');
  // 2) 大厅
  await waitFor(() => dom.window.location.hash === '#/lobby', 5000, '跳转大厅');
  await waitFor(() => text().includes('新手桌'), 5000, '级别卡片');

  step('领取福利');
  // 3) 领取福利
  click(findButton('领取'));
  await waitFor(() => text().includes('100.0M') || text().includes('105.0M'), 5000, '赠送到账');
  click(findButton('签到'));
  await waitFor(() => text().includes('105.0M'), 5000, '签到到账');

  step('快速开局');
  // 4) 快速开局
  click(findButton('快速开局'));
  await waitFor(() => !!dom.window.document.querySelector('.modal'), 3000, '带入弹窗');
  assert.ok(text().includes('带入范围'), '弹窗应展示带入范围');
  click(findButton('确认入座'));

  step('等待匹配');
  // 5) 匹配成功 → 进入牌桌
  await waitFor(() => dom.window.location.hash.startsWith('#/table/'), 6000, '匹配成功进桌');
  await waitFor(() => dom.window.document.querySelectorAll('.seat').length >= 2, 6000, '座位渲染');
  await waitFor(() => text().includes('底池'), 5000, '底池渲染');

  step('等待行动栏');
  // 6) 行动栏出现并可行动（AI 可能直接弃牌结束这一手，等下一手即可）
  let actedBtn: HTMLElement | null = null;
  for (let i = 0; i < 300 && !actedBtn; i++) {
    actedBtn = findButton('过牌') ?? findButton('跟注') ?? findButton('弃牌');
    if (!actedBtn) await sleep(50);
  }
  assert.ok(actedBtn, '应出现行动按钮');
  const before = text();
  click(actedBtn);
  await waitFor(() => text() !== before, 5000, '行动后界面更新');

  step('校验底牌');
  // 7) 底牌对本人可见（.card 数量 > 公共牌空位）
  const seat = dom.window.document.querySelector('.seat.is-me');
  assert.ok(seat, '应有自己的座位');
  assert.ok(seat!.querySelectorAll('.card').length >= 2, '自己的底牌应可见');

  // 8) 聊天：快捷短语发送 → 广播回到本地并渲染
  const ggChip = findButton('GG');
  assert.ok(ggChip, '应有快捷短语按钮');
  click(ggChip);
  await waitFor(() => !!dom.window.document.querySelector('.chat-row'), 4000, '聊天消息渲染');
  assert.ok(text().includes('GG'), '聊天区应显示刚发送的消息');
  assert.ok(findButton('解除全部'), '应有屏蔽管理入口');
});
