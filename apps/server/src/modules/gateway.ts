import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { parseClientMessage, type Envelope } from '../shared/protocol.ts';
import type { AppConfig } from '../config.ts';
import type { Clock } from '../infra/clock.ts';
import type { AuthService } from './auth.ts';
import type { RoomManager } from './roomManager.ts';
import type { Room, RoomEvent } from './room.ts';

interface SocketCtx {
  userId: string | null;
  tableId: string | null;
  authTimer: ReturnType<typeof setTimeout> | null;
}

const AUTH_TIMEOUT_MS = 5000;

/** 业务错误 → 用户可读文案（未列出的直接用 code） */
const ERROR_TEXT: Record<string, string> = {
  CHAT_RATE_LIMITED: '发言太快，请稍后再试（间隔需 ≥ 2 秒）',
  CHAT_REPORT_SELF: '不能举报自己',
  TARGET_NOT_IN_ROOM: '该玩家不在本桌',
  EMPTY_MESSAGE: '消息不能为空',
  BAD_CHAT_KIND: '不支持的消息类型',
  NOT_IN_ROOM: '不在该牌桌',
};

export class Gateway {
  private config: AppConfig;
  private clock: Clock;
  private auth: AuthService;
  private rooms: RoomManager;

  private wss: WebSocketServer | null = null;
  private ctx = new Map<WebSocket, SocketCtx>();
  private byUser = new Map<string, WebSocket>();

  constructor(config: AppConfig, clock: Clock, auth: AuthService, rooms: RoomManager) {
    this.config = config;
    this.clock = clock;
    this.auth = auth;
    this.rooms = rooms;
  }

  attach(server: Server): void {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.rooms.setEmitter((userId, event) => this.sendRoomEvent(userId, event));
    this.wss.on('connection', (ws) => this.onConnection(ws));
  }

  async close(): Promise<void> {
    for (const ws of this.ctx.keys()) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.ctx.clear();
    this.byUser.clear();
    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 300);
        wss.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** 服务端主动通知（匹配成功、取消等） */
  notify(userId: string, type: string, payload: unknown, extra: { tableId?: string } = {}): void {
    const ws = this.byUser.get(userId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    this.send(ws, type, payload, extra);
  }

  /** 能差分就发增量，返回 false 表示调用方应回退全量快照 */
  private trySendDelta(ws: WebSocket, userId: string, room: Room, sinceSeq?: number): boolean {
    if (typeof sinceSeq !== 'number') return false;
    const delta = room.syncFor(userId, sinceSeq);
    if (!delta) return false;
    const events = delta.map(({ toUser: _toUser, ...event }) => event);
    const lastSeq = events.length > 0 ? events[events.length - 1].seq : sinceSeq;
    this.send(ws, 'table.sync_result', { fromSeq: sinceSeq, events }, { tableId: room.id, seq: lastSeq });
    return true;
  }

  private sendRoomEvent(userId: string, event: RoomEvent): void {
    const ws = this.byUser.get(userId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    this.send(ws, event.type, event.payload, { tableId: event.tableId, seq: event.seq });
  }

  private send(ws: WebSocket, type: string, payload: unknown, extra: { tableId?: string; seq?: number; ref?: string } = {}): void {
    const envelope: Envelope = {
      v: 1,
      type,
      ts: this.clock.now(),
      payload,
      ...(extra.tableId ? { tableId: extra.tableId } : {}),
      ...(extra.seq !== undefined ? { seq: extra.seq } : {}),
      ...(extra.ref ? { ref: extra.ref } : {}),
    };
    ws.send(JSON.stringify(envelope));
  }

  private onConnection(ws: WebSocket): void {
    const ctx: SocketCtx = { userId: null, tableId: null, authTimer: null };
    this.ctx.set(ws, ctx);
    ctx.authTimer = setTimeout(() => {
      if (!ctx.userId) ws.close(4001, 'auth timeout');
    }, AUTH_TIMEOUT_MS);

    ws.on('message', (raw) => this.onMessage(ws, typeof raw === 'string' ? raw : raw.toString()));
    ws.on('close', () => this.cleanup(ws));
    ws.on('error', () => this.cleanup(ws));
  }

  private cleanup(ws: WebSocket): void {
    const ctx = this.ctx.get(ws);
    if (ctx) {
      if (ctx.authTimer) clearTimeout(ctx.authTimer);
      if (ctx.userId && this.byUser.get(ctx.userId) === ws) this.byUser.delete(ctx.userId);
      this.ctx.delete(ws);
    }
  }

  private onMessage(ws: WebSocket, raw: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.send(ws, 'err', { code: 'BAD_REQUEST', msg: '消息不是合法 JSON' });
      return;
    }
    const envelope = parsedJson as { type?: string; payload?: unknown; ref?: string };
    if (typeof envelope.type !== 'string') {
      this.send(ws, 'err', { code: 'BAD_REQUEST', msg: '缺少 type' });
      return;
    }
    const parsed = parseClientMessage(envelope.type, envelope.payload);
    if (!parsed.ok) {
      this.send(ws, 'err', { code: 'BAD_REQUEST', msg: parsed.error, ref: envelope.ref });
      return;
    }

    const ctx = this.ctx.get(ws);
    if (!ctx) return;

    try {
      switch (parsed.type) {
        case 'auth': {
          const token = (parsed.payload as { token: string }).token;
          ctx.userId = this.auth.verify(token);
          this.byUser.set(ctx.userId, ws);
          if (ctx.authTimer) {
            clearTimeout(ctx.authTimer);
            ctx.authTimer = null;
          }
          this.send(ws, 'ready', { userId: ctx.userId, serverTime: this.clock.now() });
          return;
        }
        case 'ping': {
          if (!ctx.userId) throw new Error('AUTH_REQUIRED');
          this.send(ws, 'pong', { serverTime: this.clock.now() });
          return;
        }
        default:
          break;
      }

      if (!ctx.userId) {
        this.send(ws, 'err', { code: 'AUTH_REQUIRED', msg: '请先发送 auth' });
        return;
      }

      switch (parsed.type) {
        case 'table.join': {
          const { tableId, sinceSeq } = parsed.payload as { tableId: string; sinceSeq?: number };
          const room = this.rooms.get(tableId);
          if (!room) throw new Error('NOT_IN_ROOM');
          if (!room.seatOf(ctx.userId)) throw new Error('NOT_IN_ROOM');
          ctx.tableId = tableId;
          if (this.trySendDelta(ws, ctx.userId, room, sinceSeq)) return;
          this.send(ws, 'table.state', room.stateFor(ctx.userId), { tableId });
          return;
        }
        case 'table.sync': {
          if (!ctx.tableId) throw new Error('NOT_IN_ROOM');
          const room = this.rooms.get(ctx.tableId);
          if (!room) throw new Error('NOT_IN_ROOM');
          const sinceSeq = (parsed.payload as { sinceSeq: number }).sinceSeq;
          if (this.trySendDelta(ws, ctx.userId, room, sinceSeq)) return;
          this.send(ws, 'table.state', room.stateFor(ctx.userId), { tableId: ctx.tableId });
          return;
        }
        case 'chat.send': {
          if (!ctx.tableId) throw new Error('NOT_IN_ROOM');
          const room = this.rooms.get(ctx.tableId);
          if (!room) throw new Error('NOT_IN_ROOM');
          const p = parsed.payload as { text: string; kind: string };
          room.chat(ctx.userId, p.text, p.kind);
          return;
        }
        case 'chat.report': {
          if (!ctx.tableId) throw new Error('NOT_IN_ROOM');
          const room = this.rooms.get(ctx.tableId);
          if (!room) throw new Error('NOT_IN_ROOM');
          const p = parsed.payload as { targetUserId: string; reason?: string };
          room.report(ctx.userId, p.targetUserId, p.reason ?? 'inappropriate');
          return;
        }
        case 'game.action': {
          if (!ctx.tableId) throw new Error('NOT_IN_ROOM');
          const room = this.rooms.get(ctx.tableId);
          if (!room) throw new Error('NOT_IN_ROOM');
          const p = parsed.payload as { action: never; amount?: number };
          room.act(ctx.userId, p.action, p.amount);
          return;
        }
        default: {
          this.send(ws, 'err', { code: 'NOT_IMPLEMENTED', msg: `暂未实现: ${parsed.type}` });
        }
      }
    } catch (e) {
      const code = e instanceof Error ? e.message : 'INTERNAL';
      this.send(ws, 'err', { code, msg: ERROR_TEXT[code] ?? code, ref: envelope.ref });
    }
  }
}
