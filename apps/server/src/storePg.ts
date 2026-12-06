/**
 * PostgreSQL 实现。不依赖 pg 的具体类型：接受任何形状兼容的连接池，
 * 以便测试注入 pg-mem、生产注入 pg.Pool。
 *
 * 并发正确性：
 * - 钱包用事务 + SELECT ... FOR UPDATE 串行化同一用户
 * - 日频领取靠 (user_id, biz_date, type) 唯一键，INSERT ... ON CONFLICT DO NOTHING
 */
import type {
  ChatRecord,
  CheckinState,
  ClaimRecord,
  CoinTx,
  HandRecord,
  ReportRecord,
  Store,
  TableMeta,
  User,
  Wallet,
} from './store.ts';

export interface SqlResult {
  rows: Array<Record<string, unknown>>;
  rowCount: number | null;
}

export interface SqlClient {
  query(text: string, values?: unknown[]): Promise<SqlResult>;
  release?(): void;
}

export interface SqlPool extends SqlClient {
  /** 真实 pg.Pool 有独立连接；pg-mem 的单连接实现可以没有 */
  connect?(): Promise<SqlClient>;
  end?(): Promise<void>;
}

export interface PgStoreOptions {
  /** pg-mem 不支持行锁语法时置 false */
  rowLock?: boolean;
}

function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return new Date(String(value)).getTime();
}

function toDateStr(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value ?? '');
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : s.slice(0, 10);
}

function toNum(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return Number(value ?? 0);
}

function mapUser(row: Record<string, unknown>): User {
  return {
    id: String(row.id),
    nickname: String(row.nickname),
    avatar: row.avatar === null ? null : String(row.avatar),
    isGuest: Boolean(row.is_guest),
    locale: String(row.locale),
    timezone: String(row.timezone),
    createdAt: toMs(row.created_at),
  };
}

function mapTx(row: Record<string, unknown>): CoinTx {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    amount: toNum(row.amount),
    balanceAfter: toNum(row.balance_after),
    type: String(row.type),
    bizDate: toDateStr(row.biz_date),
    createdAt: toMs(row.created_at),
  };
}

export class PgStore implements Store {
  private pool: SqlPool;
  private rowLock: boolean;

  constructor(pool: SqlPool, options: PgStoreOptions = {}) {
    this.pool = pool;
    this.rowLock = options.rowLock ?? true;
  }

  private async transaction<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
    const client: SqlClient = this.pool.connect ? await this.pool.connect() : this.pool;
    let began = false;
    try {
      await client.query('BEGIN');
      began = true;
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      if (began) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // 忽略回滚失败
        }
      }
      throw e;
    } finally {
      if (client !== this.pool) client.release?.();
    }
  }

  async createUser(user: User): Promise<User> {
    await this.transaction(async (c) => {
      await c.query(
        `INSERT INTO users (id, nickname, avatar, is_guest, locale, timezone, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
        [
          user.id,
          user.nickname,
          user.avatar,
          user.isGuest,
          user.locale,
          user.timezone,
          new Date(user.createdAt),
        ],
      );
      await c.query(
        'INSERT INTO wallets (user_id, balance, held, version) VALUES ($1, 0, 0, 0)',
        [user.id],
      );
    });
    return user;
  }

  async getUser(id: string): Promise<User | null> {
    const res = await this.pool.query('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL', [id]);
    return res.rows.length ? mapUser(res.rows[0]) : null;
  }

  async getWallet(userId: string): Promise<Wallet> {
    const res = await this.pool.query(
      'SELECT balance, held, version FROM wallets WHERE user_id = $1',
      [userId],
    );
    if (res.rows.length === 0) {
      // 用户不存在时不建行（wallets.user_id 有外键）；真实钱包行由 createUser 建立
      return { userId, balance: 0, held: 0, version: 0 };
    }
    const row = res.rows[0];
    return {
      userId,
      balance: toNum(row.balance),
      held: toNum(row.held),
      version: toNum(row.version),
    };
  }

  async withWallet<T>(userId: string, fn: (w: Wallet) => T): Promise<T> {
    return this.transaction(async (c) => {
      const lock = this.rowLock ? ' FOR UPDATE' : '';
      const res = await c.query(
        `SELECT balance, held, version FROM wallets WHERE user_id = $1${lock}`,
        [userId],
      );
      let wallet: Wallet;
      if (res.rows.length === 0) {
        await c.query(
          'INSERT INTO wallets (user_id, balance, held, version) VALUES ($1, 0, 0, 0)',
          [userId],
        );
        wallet = { userId, balance: 0, held: 0, version: 0 };
      } else {
        const row = res.rows[0];
        wallet = {
          userId,
          balance: toNum(row.balance),
          held: toNum(row.held),
          version: toNum(row.version),
        };
      }
      const out = fn(wallet);
      await c.query(
        'UPDATE wallets SET balance = $2, held = $3, version = $4, updated_at = now() WHERE user_id = $1',
        [userId, wallet.balance, wallet.held, wallet.version + 1],
      );
      return out;
    });
  }

  async appendTx(tx: CoinTx): Promise<void> {
    await this.pool.query(
      `INSERT INTO coin_transactions (user_id, amount, balance_after, type, idem_key, biz_date, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        tx.userId,
        tx.amount,
        tx.balanceAfter,
        tx.type,
        tx.idemKey ?? null,
        tx.bizDate,
        new Date(tx.createdAt),
      ],
    );
  }

  async listTx(userId: string, limit: number): Promise<CoinTx[]> {
    const res = await this.pool.query(
      'SELECT * FROM coin_transactions WHERE user_id = $1 ORDER BY id DESC LIMIT $2',
      [userId, limit],
    );
    return res.rows.map(mapTx);
  }

  async claim(record: ClaimRecord): Promise<boolean> {
    // 用唯一键冲突（23505）判定重复，而不是 ON CONFLICT ... RETURNING：
    // 后者在部分实现里会返回被保留的旧行，导致误判为"本次领取成功"。
    try {
      await this.pool.query(
        `INSERT INTO coin_claims (user_id, biz_date, type, amount, created_at)
         VALUES ($1,$2,$3,$4,$5)`,
        [record.userId, record.bizDate, record.type, record.amount, new Date(record.createdAt)],
      );
      return true;
    } catch (e) {
      const err = e as { code?: string; data?: { code?: string } };
      if ((err.code ?? err.data?.code) === '23505') return false;
      throw e;
    }
  }

  async hasClaim(userId: string, bizDate: string, type: string): Promise<boolean> {
    const res = await this.pool.query(
      'SELECT 1 AS ok FROM coin_claims WHERE user_id = $1 AND biz_date = $2 AND type = $3 LIMIT 1',
      [userId, bizDate, type],
    );
    return res.rows.length > 0;
  }

  async getCheckin(userId: string): Promise<CheckinState | null> {
    const res = await this.pool.query(
      'SELECT last_date, streak FROM checkin_states WHERE user_id = $1',
      [userId],
    );
    if (res.rows.length === 0) return null;
    return {
      userId,
      lastDate: toDateStr(res.rows[0].last_date),
      streak: toNum(res.rows[0].streak),
    };
  }

  async setCheckin(state: CheckinState): Promise<void> {
    await this.pool.query(
      `INSERT INTO checkin_states (user_id, last_date, streak, updated_at)
       VALUES ($1,$2,$3, now())
       ON CONFLICT (user_id) DO UPDATE SET last_date = EXCLUDED.last_date,
                                           streak = EXCLUDED.streak,
                                           updated_at = now()`,
      [state.userId, state.lastDate, state.streak],
    );
  }

  async getIdem<T>(key: string): Promise<T | undefined> {
    const res = await this.pool.query('SELECT value FROM idempotency_keys WHERE key = $1', [key]);
    if (res.rows.length === 0) return undefined;
    const raw = res.rows[0].value;
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as T;
  }

  async setIdem(key: string, value: unknown): Promise<void> {
    await this.pool.query(
      `INSERT INTO idempotency_keys (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO NOTHING`,
      [key, JSON.stringify(value ?? null)],
    );
  }

  async saveTable(meta: TableMeta): Promise<void> {
    await this.pool.query(
      `INSERT INTO tables_meta (id, level_id, status, created_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO NOTHING`,
      [meta.id, meta.levelId, meta.status, new Date(meta.createdAt)],
    );
  }

  async closeTable(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE tables_meta SET status = 'CLOSED', closed_at = now() WHERE id = $1`,
      [id],
    );
  }

  async saveHand(record: HandRecord): Promise<void> {
    await this.transaction(async (c) => {
      await c.query(
        `INSERT INTO hands (id, table_id, hand_no, level_id, small_blind, big_blind, button_seat,
                            board, pot_total, ended_phase, started_at, ended_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)
         ON CONFLICT (id) DO NOTHING`,
        [
          record.handId,
          record.tableId,
          record.handNo,
          record.levelId,
          record.smallBlind,
          record.bigBlind,
          record.buttonSeat,
          JSON.stringify(record.board),
          record.potTotal,
          record.reason,
          new Date(record.startedAt),
          new Date(record.endedAt),
        ],
      );

      for (const p of record.players) {
        await c.query(
          `INSERT INTO hand_players (hand_id, seat_index, user_id, ai_id, start_stack, end_stack,
                                     net_win, contribution, hole_cards, went_showdown)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)
           ON CONFLICT (hand_id, seat_index) DO NOTHING`,
          [
            record.handId,
            p.seatIndex,
            p.userId,
            p.aiId,
            p.startStack,
            p.endStack,
            p.netWin,
            p.contribution,
            p.holeCards ? JSON.stringify(p.holeCards) : null,
            p.wentShowdown,
          ],
        );
      }

      for (const e of record.events) {
        await c.query(
          `INSERT INTO hand_events (hand_id, seq, type, payload) VALUES ($1,$2,$3,$4::jsonb)
           ON CONFLICT (hand_id, seq) DO NOTHING`,
          [record.handId, e.seq, e.type, JSON.stringify(e.payload)],
        );
      }
    });
  }

  async appendChat(record: ChatRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO chat_messages (table_id, hand_id, user_id, seat_index, text, kind, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [record.tableId, record.handId, record.userId, record.seatIndex, record.text, record.kind, new Date(record.createdAt)],
    );
  }

  async listChat(tableId: string, limit: number): Promise<ChatRecord[]> {
    const res = await this.pool.query(
      'SELECT table_id, hand_id, user_id, seat_index, text, kind, created_at FROM chat_messages WHERE table_id = $1 ORDER BY id DESC LIMIT $2',
      [tableId, limit],
    );
    return res.rows
      .map((row) => ({
        tableId: String(row.table_id),
        handId: row.hand_id === null ? null : String(row.hand_id),
        userId: row.user_id === null ? null : String(row.user_id),
        seatIndex: toNum(row.seat_index),
        text: String(row.text),
        kind: String(row.kind),
        createdAt: toMs(row.created_at),
      }))
      .reverse();
  }

  async appendReport(record: ReportRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO chat_reports (reporter_id, target_user_id, table_id, reason, created_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [record.reporterId, record.targetUserId, record.tableId, record.reason, new Date(record.createdAt)],
    );
  }

  async listReports(limit: number): Promise<ReportRecord[]> {
    const res = await this.pool.query(
      'SELECT reporter_id, target_user_id, table_id, reason, created_at FROM chat_reports ORDER BY id DESC LIMIT $1',
      [limit],
    );
    return res.rows.map((row) => ({
      reporterId: String(row.reporter_id),
      targetUserId: String(row.target_user_id),
      tableId: String(row.table_id),
      reason: String(row.reason),
      createdAt: toMs(row.created_at),
    }));
  }

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool.end?.();
  }
}
