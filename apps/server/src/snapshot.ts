/**
 * 房间快照：把进行中的牌局落盘，服务重启后可以续局。
 * 快照是派生状态（derived），真相仍是内存里的 Room + 引擎；丢失快照只影响重启续局，不影响对局正确性。
 */
import type { HandState } from './shared/engine.ts';

export interface SeatSnapshot {
  seat: number;
  userId: string | null;
  nickname: string;
  isAI: boolean;
  stack: number;
  buyIn: number;
  aiStyle?: string;
  aiDifficulty?: string;
}

export interface RoomSnapshot {
  version: 1;
  roomId: string;
  levelId: string;
  seq: number;
  handCount: number;
  status: 'WAITING' | 'PLAYING';
  seats: SeatSnapshot[];
  hand: HandState | null;
  handStartedAt: number;
  lastReason: string;
  savedAt: number;
}

export interface RoomSnapshotStore {
  save(snapshot: RoomSnapshot): Promise<void>;
  remove(roomId: string): Promise<void>;
  loadAll(): Promise<RoomSnapshot[]>;
  close?(): Promise<void>;
}

export class MemorySnapshotStore implements RoomSnapshotStore {
  readonly items = new Map<string, RoomSnapshot>();

  async save(snapshot: RoomSnapshot): Promise<void> {
    this.items.set(snapshot.roomId, snapshot);
  }

  async remove(roomId: string): Promise<void> {
    this.items.delete(roomId);
  }

  async loadAll(): Promise<RoomSnapshot[]> {
    return [...this.items.values()];
  }
}

export interface RedisHashLike {
  hset(key: string, field: string, value: string): Promise<number | string>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, field: string): Promise<number>;
  quit?(): Promise<unknown>;
}

const SNAPSHOT_KEY = 'rooms:snapshot';

export class RedisSnapshotStore implements RoomSnapshotStore {
  private redis: RedisHashLike;

  constructor(redis: RedisHashLike) {
    this.redis = redis;
  }

  async save(snapshot: RoomSnapshot): Promise<void> {
    await this.redis.hset(SNAPSHOT_KEY, snapshot.roomId, JSON.stringify(snapshot));
  }

  async remove(roomId: string): Promise<void> {
    await this.redis.hdel(SNAPSHOT_KEY, roomId);
  }

  async loadAll(): Promise<RoomSnapshot[]> {
    const all = await this.redis.hgetall(SNAPSHOT_KEY);
    const out: RoomSnapshot[] = [];
    for (const raw of Object.values(all)) {
      try {
        const snap = JSON.parse(raw) as RoomSnapshot;
        if (snap.version === 1 && typeof snap.roomId === 'string') out.push(snap);
      } catch {
        // 坏快照跳过：宁可少恢复一桌，也不要启动失败
      }
    }
    return out;
  }

  async close(): Promise<void> {
    await this.redis.quit?.();
  }
}
