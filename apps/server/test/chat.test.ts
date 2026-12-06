import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeChat } from '../src/modules/chat.ts';
import { testConfig } from '../src/config.ts';
import { FakeClock } from '../src/infra/clock.ts';
import { MemoryStore } from '../src/store.ts';
import { AuthService } from '../src/modules/auth.ts';
import { RoomManager } from '../src/modules/roomManager.ts';
import { TABLE_LEVELS } from '../src/modules/levels.ts';
import type { RoomEvent } from '../src/modules/room.ts';
import type { ChatRecord, ReportRecord } from '../src/store.ts';

test('敏感词：替换为 ***，大小写不敏感，正常词不受影响', () => {
  assert.deepEqual(sanitizeChat('你个傻逼'), { text: '你个***', filtered: true });
  assert.equal(sanitizeChat('FUCK you').text, '*** you');
  assert.equal(sanitizeChat('GG 好牌').filtered, false);
  assert.equal(sanitizeChat('GG 好牌').text, 'GG 好牌');
});

test('联系方式与链接：手机号/微信/QQ/URL 一律打码', () => {
  assert.equal(sanitizeChat('加我微信 abc12345').text, '加我***');
  assert.equal(sanitizeChat('QQ: 123456789').text, '***');
  assert.equal(sanitizeChat('打 13812345678').text, '打 ***');
  assert.equal(sanitizeChat('看 https://example.com/x').text, '看 ***');
});

test('清洗：折叠空白、去首尾、截断到上限', () => {
  assert.equal(sanitizeChat('  a   b  ').text, 'a b');
  const long = 'x'.repeat(200);
  assert.equal(sanitizeChat(long, 20).text.length, 20);
});

function setupRoom() {
  const config = testConfig();
  const store = new MemoryStore();
  const clock = new FakeClock();
  const auth = new AuthService(store, config, clock);
  const chats: ChatRecord[] = [];
  const reports: ReportRecord[] = [];
  const rooms = new RoomManager(config, clock, {
    onChat: (r) => chats.push(r),
    onReport: (r) => reports.push(r),
  });
  const emitted: Array<{ userId: string; event: RoomEvent }> = [];
  rooms.setEmitter((userId, event) => emitted.push({ userId, event }));
  return { config, clock, auth, rooms, emitted, chats, reports };
}

test('房间聊天：广播内容带座位/昵称/过滤标记，并进入事件缓冲', async () => {
  const { auth, rooms, emitted, clock, chats } = setupRoom();
  const { user } = await auth.guestLogin({ nickname: '聊客' });
  const room = rooms.create(TABLE_LEVELS[0]);
  room.joinHuman(user.id, user.nickname, 200_000);

  room.chat(user.id, '傻逼 你好', 'text');
  const msg = emitted.find((e) => e.event.type === 'chat.message');
  assert.ok(msg, '应广播 chat.message');
  const payload = msg!.event.payload as { seat: number; nickname: string; text: string; filtered: boolean; kind: string };
  assert.equal(payload.nickname, '聊客');
  assert.equal(payload.text, '*** 你好');
  assert.equal(payload.filtered, true);
  assert.equal(payload.kind, 'text');

  // 断线补帧能看到聊天
  const delta = room.syncFor(user.id, 0);
  assert.ok(delta?.some((e) => e.type === 'chat.message'), '聊天应进入补帧缓冲');

  assert.equal(chats.length, 1, '聊天应触发落库回调');
  assert.equal(chats[0].text, '*** 你好', '落库的是过滤后的文本');
  assert.equal(chats[0].userId, user.id);
  assert.equal(chats[0].tableId, room.id);

  clock.advance(10);
  room.close();
});

test('房间聊天：同一玩家 2 秒内第二条被拒，换人不受影响', async () => {
  const { auth, rooms, clock } = setupRoom();
  const a = await auth.guestLogin({ nickname: 'A' });
  const b = await auth.guestLogin({ nickname: 'B' });
  const room = rooms.create(TABLE_LEVELS[0]);
  room.joinHuman(a.user.id, a.user.nickname, 200_000);
  room.joinHuman(b.user.id, b.user.nickname, 200_000);

  room.chat(a.user.id, '第一句', 'text');
  assert.throws(() => room.chat(a.user.id, '第二句', 'text'), /CHAT_RATE_LIMITED/);
  // 另一个玩家不受影响
  assert.doesNotThrow(() => room.chat(b.user.id, '我也说', 'text'));

  clock.advance(2000);
  assert.doesNotThrow(() => room.chat(a.user.id, '两秒后', 'text'));
  room.close();
});

test('房间聊天：空消息、非法类型、非本桌玩家被拒', async () => {
  const { auth, rooms } = setupRoom();
  const { user } = await auth.guestLogin({ nickname: 'X' });
  const room = rooms.create(TABLE_LEVELS[0]);
  room.joinHuman(user.id, user.nickname, 200_000);

  assert.throws(() => room.chat(user.id, '   ', 'text'), /EMPTY_MESSAGE/);
  assert.throws(() => room.chat(user.id, 'hi', 'gif'), /BAD_CHAT_KIND/);
  assert.throws(() => room.chat('not-in-room', 'hi', 'text'), /NOT_IN_ROOM/);
  room.close();
});

test('举报：记录举报人与被举报人；不能举报自己或不在桌的人', async () => {
  const { auth, rooms, reports } = setupRoom();
  const a = await auth.guestLogin({ nickname: 'A' });
  const b = await auth.guestLogin({ nickname: 'B' });
  const outsider = await auth.guestLogin({ nickname: 'C' });
  const room = rooms.create(TABLE_LEVELS[0]);
  room.joinHuman(a.user.id, a.user.nickname, 200_000);
  room.joinHuman(b.user.id, b.user.nickname, 200_000);

  room.report(a.user.id, b.user.id, 'spam');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].reporterId, a.user.id);
  assert.equal(reports[0].targetUserId, b.user.id);
  assert.equal(reports[0].reason, 'spam');

  assert.throws(() => room.report(a.user.id, a.user.id, 'x'), /CHAT_REPORT_SELF/);
  assert.throws(() => room.report(a.user.id, outsider.user.id, 'x'), /TARGET_NOT_IN_ROOM/);
  room.close();
});