import type { AppConfig } from '../config.ts';
import type { Clock } from '../infra/clock.ts';
import { shortId } from '../infra/ids.ts';
import { findLevel, type TableLevel } from './levels.ts';
import { Room, type RoomEvent } from './room.ts';
import type { ChatRecord, HandRecord, ReportRecord } from '../store.ts';
import type { RoomSnapshot } from '../snapshot.ts';

export interface RoomManagerOptions {
  /** 手牌结束落库 */
  onHandDone?: (record: HandRecord) => void;
  /** 房间关闭（更新 tables_meta / 清理房间快照） */
  onRoomClosed?: (roomId: string) => void;
  /** 每次状态变化写快照 */
  onSnapshot?: (snapshot: RoomSnapshot) => void;
  /** 聊天落库 */
  onChat?: (record: ChatRecord) => void;
  /** 举报落库 */
  onReport?: (record: ReportRecord) => void;
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  private config: AppConfig;
  private clock: Clock;
  private options: RoomManagerOptions;
  private emitter: (userId: string, event: RoomEvent) => void = () => {};

  constructor(config: AppConfig, clock: Clock, options: RoomManagerOptions = {}) {
    this.config = config;
    this.clock = clock;
    this.options = options;
  }

  /** 由网关注入：房间事件 → 对应玩家的 WS 连接 */
  setEmitter(fn: (userId: string, event: RoomEvent) => void): void {
    this.emitter = fn;
  }

  create(level: TableLevel): Room {
    const id = `t_${shortId(8)}`;
    const room = new Room(this.roomDeps(id, level));
    this.rooms.set(id, room);
    return room;
  }

  /** 从快照重建房间（不自动续局，调用方决定何时 resume） */
  restore(snapshot: RoomSnapshot): Room | null {
    const existing = this.rooms.get(snapshot.roomId);
    if (existing) return existing;
    const level = findLevel(snapshot.levelId);
    if (!level) {
      console.error(`[rooms] 无法恢复 ${snapshot.roomId}: 未知级别 ${snapshot.levelId}`);
      return null;
    }
    const room = Room.restore(this.roomDeps(snapshot.roomId, level), snapshot);
    this.rooms.set(room.id, room);
    return room;
  }

  private roomDeps(id: string, level: TableLevel) {
    return {
      id,
      level,
      config: this.config,
      clock: this.clock,
      emit: (userId: string, event: RoomEvent) => this.emitter(userId, event),
      onClosed: (roomId: string) => {
        this.rooms.delete(roomId);
        this.options.onRoomClosed?.(roomId);
      },
      onHandDone: this.options.onHandDone,
      persist: this.options.onSnapshot,
      onChat: this.options.onChat,
      onReport: this.options.onReport,
    };
  }

  get(id: string): Room | null {
    return this.rooms.get(id) ?? null;
  }

  all(): Room[] {
    return [...this.rooms.values()];
  }

  get size(): number {
    return this.rooms.size;
  }
}
