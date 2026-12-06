import type { AppConfig } from '../config.ts';
import { ERR } from '../errors.ts';
import type { Clock } from '../infra/clock.ts';
import { uid } from '../infra/ids.ts';
import type { Store } from '../store.ts';
import { findLevel, type TableLevel } from './levels.ts';
import type { MatchQueuePort, QueueEntry } from '../queue.ts';
import type { RoomManager } from './roomManager.ts';
import type { WalletService } from './wallet.ts';

export interface MatchFoundInfo {
  tableId: string;
  levelId: string;
  smallBlind: number;
  bigBlind: number;
  seat: number;
}

export interface MatcherDeps {
  store: Store;
  wallet: WalletService;
  rooms: RoomManager;
  queue: MatchQueuePort;
  config: AppConfig;
  clock: Clock;
  onMatch: (userId: string, info: MatchFoundInfo) => void;
  onCancelled?: (userId: string, code: string) => void;
}

/**
 * 撮合器（ADR-004）：只负责「把人配到一起」，座位分配仍在 Room。
 * 规则：同级别两人成桌；等待超过 aiFillMs 自动配 AI；超过 timeoutMs 取消并解冻。
 * 队列可替换为 Redis（多实例共享），本类只依赖 MatchQueuePort。
 */
export class Matcher {
  private deps: MatcherDeps;

  constructor(deps: MatcherDeps) {
    this.deps = deps;
  }

  async enqueue(
    userId: string,
    levelId: string,
    buyIn: number,
  ): Promise<{ ticket: string; position: number; aiFillAt: number }> {
    const level = findLevel(levelId);
    if (!level) throw ERR.BAD_REQUEST('未知级别');
    if (buyIn < level.minBuyIn || buyIn > level.maxBuyIn) {
      throw ERR.TABLE_BUYIN_INVALID(`带入需在 ${level.minBuyIn} ~ ${level.maxBuyIn} 之间`);
    }
    const user = await this.deps.store.getUser(userId);
    if (!user) throw ERR.AUTH_REQUIRED();
    const wallet = await this.deps.store.getWallet(userId);
    if (wallet.balance < level.entryCoins) throw ERR.TABLE_LEVEL_LOCKED();
    if (wallet.balance < buyIn) throw ERR.COIN_INSUFFICIENT();

    const existing = await this.deps.queue.get(userId);
    if (existing) {
      const position = await this.deps.queue.enqueue(existing);
      return { ticket: existing.ticket, position, aiFillAt: existing.enqueuedAt + this.deps.config.match.aiFillMs };
    }

    const ticket = uid();
    await this.deps.wallet.hold(userId, buyIn, `match:${userId}:${ticket}`);
    const now = this.deps.clock.now();
    const entry: QueueEntry = {
      ticket,
      userId,
      nickname: user.nickname,
      levelId,
      buyIn,
      enqueuedAt: now,
    };
    const position = await this.deps.queue.enqueue(entry);
    return { ticket, position, aiFillAt: now + this.deps.config.match.aiFillMs };
  }

  async cancel(userId: string): Promise<void> {
    const entry = await this.deps.queue.remove(userId);
    if (!entry) throw ERR.MATCH_NOT_FOUND();
    await this.deps.wallet.release(entry.userId, entry.buyIn, `match:${entry.ticket}:release`);
  }

  /** 一轮撮合；返回本轮创建的房间数 */
  async tick(): Promise<number> {
    const now = this.deps.clock.now();
    let created = 0;

    for (const levelId of await this.deps.queue.levels()) {
      const level = findLevel(levelId);
      if (!level) {
        await this.deps.queue.dropLevel(levelId);
        continue;
      }
      const list = await this.deps.queue.list(levelId);

      // 1) 两人成桌
      while (list.length >= 2) {
        const a = list.shift()!;
        const b = list.shift()!;
        await this.deps.queue.remove(a.userId);
        await this.deps.queue.remove(b.userId);
        await this.createTable(level, [a, b], false);
        created++;
      }

      // 2) 超时取消（优先于 AI 补位）
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i];
        if (now - entry.enqueuedAt >= this.deps.config.match.timeoutMs) {
          list.splice(i, 1);
          await this.deps.queue.remove(entry.userId);
          await this.deps.wallet.release(entry.userId, entry.buyIn, `match:${entry.ticket}:timeout`);
          this.deps.onCancelled?.(entry.userId, 'MATCH_TIMEOUT');
        }
      }

      // 3) AI 补位
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i];
        if (now - entry.enqueuedAt >= this.deps.config.match.aiFillMs) {
          list.splice(i, 1);
          await this.deps.queue.remove(entry.userId);
          await this.createTable(level, [entry], true);
          created++;
        }
      }

      if ((await this.deps.queue.list(levelId)).length === 0) {
        await this.deps.queue.dropLevel(levelId);
      }
    }

    return created;
  }

  private async createTable(level: TableLevel, entries: QueueEntry[], withAI: boolean): Promise<void> {
    const room = this.deps.rooms.create(level);
    await this.deps.store.saveTable({
      id: room.id,
      levelId: level.id,
      status: 'PLAYING',
      createdAt: this.deps.clock.now(),
    });

    for (const entry of entries) {
      const seat = room.joinHuman(entry.userId, entry.nickname, entry.buyIn);
      this.deps.onMatch(entry.userId, {
        tableId: room.id,
        levelId: level.id,
        smallBlind: level.smallBlind,
        bigBlind: level.bigBlind,
        seat: seat.seat,
      });
    }
    if (withAI) {
      for (let i = 0; i < this.deps.config.match.aiOpponents; i++) {
        try {
          room.joinAI();
        } catch {
          break;
        }
      }
    }
  }
}
