import type { UserView } from '../shared/protocol.ts';
import type { AppConfig } from '../config.ts';
import { ERR } from '../errors.ts';
import { shortId, signToken, uid, verifyToken } from '../infra/ids.ts';
import type { Clock } from '../infra/clock.ts';
import type { Store, User } from '../store.ts';

export interface GuestLoginInput {
  nickname?: string;
  locale?: string;
  timezone?: string;
}

export class AuthService {
  private store: Store;
  private config: AppConfig;
  private clock: Clock;

  constructor(store: Store, config: AppConfig, clock: Clock) {
    this.store = store;
    this.config = config;
    this.clock = clock;
  }

  /** 游客一键进入（FR-ACC-01） */
  async guestLogin(input: GuestLoginInput): Promise<{ token: string; expiresAt: number; user: User }> {
    const now = this.clock.now();
    const user: User = {
      id: uid(),
      nickname: input.nickname?.trim() || `游客${shortId(4)}`,
      avatar: null,
      isGuest: true,
      locale: input.locale ?? 'zh-CN',
      timezone: input.timezone ?? 'Asia/Shanghai',
      createdAt: now,
    };
    await this.store.createUser(user);
    return {
      token: signToken(user.id, this.config.jwtSecret, this.config.tokenTtlMs, now),
      expiresAt: now + this.config.tokenTtlMs,
      user,
    };
  }

  verify(token: string): string {
    const payload = verifyToken(token, this.config.jwtSecret, this.clock.now());
    if (!payload) throw ERR.AUTH_REQUIRED();
    return payload.sub;
  }

  async getUser(userId: string): Promise<User> {
    const user = await this.store.getUser(userId);
    if (!user) throw ERR.AUTH_REQUIRED();
    return user;
  }

  async toView(user: User): Promise<UserView> {
    const wallet = await this.store.getWallet(user.id);
    return {
      id: user.id,
      nickname: user.nickname,
      avatar: user.avatar,
      isGuest: user.isGuest,
      locale: user.locale,
      coins: String(wallet.balance),
      createdAt: new Date(user.createdAt).toISOString(),
    };
  }
}
