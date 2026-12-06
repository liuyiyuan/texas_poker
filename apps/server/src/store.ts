/**
 * 存储端口（Port）+ 内存实现。
 * 所有方法异步：内存实现内部无 await（单线程下读改写即原子），
 * PG 实现用事务 + SELECT ... FOR UPDATE 提供同等保证。
 */

export interface User {
  id: string;
  nickname: string;
  avatar: string | null;
  isGuest: boolean;
  locale: string;
  timezone: string;
  createdAt: number;
}

export interface Wallet {
  userId: string;
  balance: number;
  /** 入座冻结 */
  held: number;
  version: number;
}

export interface CoinTx {
  id: string;
  userId: string;
  amount: number;
  balanceAfter: number;
  type: string;
  bizDate: string;
  idemKey?: string;
  createdAt: number;
}

export interface ClaimRecord {
  userId: string;
  bizDate: string;
  type: string;
  amount: number;
  createdAt: number;
}

export interface CheckinState {
  userId: string;
  lastDate: string;
  streak: number;
}

export interface TableMeta {
  id: string;
  levelId: string;
  status: 'WAITING' | 'PLAYING' | 'CLOSED';
  createdAt: number;
}

export interface HandPlayerRecord {
  seatIndex: number;
  userId: string | null;
  aiId: string | null;
  startStack: number;
  endStack: number;
  netWin: number;
  contribution: number;
  holeCards: Array<{ r: number; s: string }> | null;
  wentShowdown: boolean;
}

export interface ChatRecord {
  tableId: string;
  handId: string | null;
  userId: string | null;
  seatIndex: number;
  text: string;
  kind: string;
  createdAt: number;
}

export interface ReportRecord {
  reporterId: string;
  targetUserId: string;
  tableId: string;
  reason: string;
  createdAt: number;
}

export interface HandRecord {
  handId: string;
  tableId: string;
  handNo: number;
  levelId: string;
  smallBlind: number;
  bigBlind: number;
  buttonSeat: number;
  board: Array<{ r: number; s: string }>;
  potTotal: number;
  reason: string;
  startedAt: number;
  endedAt: number;
  players: HandPlayerRecord[];
  events: Array<{ seq: number; type: string; payload: unknown }>;
}

export interface Store {
  createUser(user: User): Promise<User>;
  getUser(id: string): Promise<User | null>;

  getWallet(userId: string): Promise<Wallet>;
  /** 原子读改写；fn 内不得有 await */
  withWallet<T>(userId: string, fn: (w: Wallet) => T): Promise<T>;
  appendTx(tx: CoinTx): Promise<void>;
  listTx(userId: string, limit: number): Promise<CoinTx[]>;

  /** 日频领取幂等：返回 true 表示本次抢占成功 */
  claim(record: ClaimRecord): Promise<boolean>;
  hasClaim(userId: string, bizDate: string, type: string): Promise<boolean>;

  getCheckin(userId: string): Promise<CheckinState | null>;
  setCheckin(state: CheckinState): Promise<void>;

  getIdem<T>(key: string): Promise<T | undefined>;
  setIdem(key: string, value: unknown): Promise<void>;

  saveTable(meta: TableMeta): Promise<void>;
  closeTable(id: string): Promise<void>;

  saveHand(record: HandRecord): Promise<void>;

  /** 聊天落库（PRD：敏感词过滤后的文本） */
  appendChat(record: ChatRecord): Promise<void>;
  listChat(tableId: string, limit: number): Promise<ChatRecord[]>;

  /** 举报记录（运营可查） */
  appendReport(record: ReportRecord): Promise<void>;
  listReports(limit: number): Promise<ReportRecord[]>;

  /** 健康探活（PG: SELECT 1；内存: 恒 true） */
  ping(): Promise<boolean>;

  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// 内存实现（单实例 / 测试）
// ---------------------------------------------------------------------------

export class MemoryStore implements Store {
  readonly users = new Map<string, User>();
  readonly wallets = new Map<string, Wallet>();
  readonly txs: CoinTx[] = [];
  readonly claims = new Map<string, ClaimRecord>();
  readonly checkins = new Map<string, CheckinState>();
  readonly idem = new Map<string, unknown>();
  readonly tables = new Map<string, TableMeta>();
  readonly hands = new Map<string, HandRecord>();
  readonly chats: ChatRecord[] = [];
  readonly reports: ReportRecord[] = [];

  async createUser(user: User): Promise<User> {
    this.users.set(user.id, user);
    this.wallets.set(user.id, { userId: user.id, balance: 0, held: 0, version: 0 });
    return user;
  }

  async getUser(id: string): Promise<User | null> {
    return this.users.get(id) ?? null;
  }

  private wallet(userId: string): Wallet {
    let w = this.wallets.get(userId);
    if (!w) {
      w = { userId, balance: 0, held: 0, version: 0 };
      this.wallets.set(userId, w);
    }
    return w;
  }

  async getWallet(userId: string): Promise<Wallet> {
    return { ...this.wallet(userId) };
  }

  async withWallet<T>(userId: string, fn: (w: Wallet) => T): Promise<T> {
    const w = this.wallet(userId);
    w.version += 1;
    return fn(w);
  }

  async appendTx(tx: CoinTx): Promise<void> {
    this.txs.push(tx);
  }

  async listTx(userId: string, limit: number): Promise<CoinTx[]> {
    return this.txs.filter((t) => t.userId === userId).slice(-limit).reverse();
  }

  async claim(record: ClaimRecord): Promise<boolean> {
    const key = `${record.userId}:${record.bizDate}:${record.type}`;
    if (this.claims.has(key)) return false;
    this.claims.set(key, record);
    return true;
  }

  async hasClaim(userId: string, bizDate: string, type: string): Promise<boolean> {
    return this.claims.has(`${userId}:${bizDate}:${type}`);
  }

  async getCheckin(userId: string): Promise<CheckinState | null> {
    return this.checkins.get(userId) ?? null;
  }

  async setCheckin(state: CheckinState): Promise<void> {
    this.checkins.set(state.userId, state);
  }

  async getIdem<T>(key: string): Promise<T | undefined> {
    return this.idem.get(key) as T | undefined;
  }

  async setIdem(key: string, value: unknown): Promise<void> {
    this.idem.set(key, value);
  }

  async saveTable(meta: TableMeta): Promise<void> {
    this.tables.set(meta.id, meta);
  }

  async closeTable(id: string): Promise<void> {
    const t = this.tables.get(id);
    if (t) t.status = 'CLOSED';
  }

  async saveHand(record: HandRecord): Promise<void> {
    this.hands.set(record.handId, record);
  }

  async appendChat(record: ChatRecord): Promise<void> {
    this.chats.push(record);
  }

  async listChat(tableId: string, limit: number): Promise<ChatRecord[]> {
    return this.chats.filter((c) => c.tableId === tableId).slice(-limit);
  }

  async appendReport(record: ReportRecord): Promise<void> {
    this.reports.push(record);
  }

  async listReports(limit: number): Promise<ReportRecord[]> {
    return this.reports.slice(-limit);
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    // no-op
  }
}
