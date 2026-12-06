import { bizDate, clampToCap, diffDays, nextResetAt } from '../shared/domain.ts';
import type { AppConfig } from '../config.ts';
import { ERR } from '../errors.ts';
import type { Clock } from '../infra/clock.ts';
import type { CoinTx, Store, User } from '../store.ts';
import { uid } from '../infra/ids.ts';

export interface WalletStatus {
  balance: number;
  giftClaimed: boolean;
  checkinClaimed: boolean;
  streak: number;
  nextResetAt: string;
}

export interface CreditResult {
  credited: number;
  balance: number;
  capped: boolean;
}

export class WalletService {
  private store: Store;
  private config: AppConfig;
  private clock: Clock;

  constructor(store: Store, config: AppConfig, clock: Clock) {
    this.store = store;
    this.config = config;
    this.clock = clock;
  }

  private async user(userId: string): Promise<User> {
    const u = await this.store.getUser(userId);
    if (!u) throw ERR.AUTH_REQUIRED();
    return u;
  }

  async balance(userId: string): Promise<number> {
    await this.user(userId);
    return (await this.store.getWallet(userId)).balance;
  }

  private async credit(
    userId: string,
    amount: number,
    type: string,
    bizDateStr: string,
    idemKey?: string,
  ): Promise<CreditResult> {
    if (idemKey) {
      const cached = await this.store.getIdem<CreditResult>(idemKey);
      if (cached) return cached;
    }
    const before = await this.store.getWallet(userId);
    const credited = clampToCap(before.balance, amount, this.config.coinCap);
    const balance = await this.store.withWallet(userId, (w) => {
      w.balance += credited;
      return w.balance;
    });
    await this.store.appendTx({
      id: uid(),
      userId,
      amount: credited,
      balanceAfter: balance,
      type,
      bizDate: bizDateStr,
      idemKey,
      createdAt: this.clock.now(),
    });
    const result: CreditResult = { credited, balance, capped: credited < amount };
    if (idemKey) await this.store.setIdem(idemKey, result);
    return result;
  }

  private claimKey(userId: string, date: string, type: string): string {
    return `${userId}:${date}:${type}`;
  }

  /** 每日赠送 100M（FR-COIN-02） */
  async claimDailyGift(userId: string): Promise<CreditResult & { alreadyClaimed: false }> {
    const user = await this.user(userId);
    const date = bizDate(new Date(this.clock.now()), user.timezone);
    if (await this.store.hasClaim(userId, date, 'DAILY_GIFT')) throw ERR.COIN_ALREADY_CLAIMED();
    const result = await this.credit(userId, this.config.rewards.dailyGift, 'DAILY_GIFT', date);
    const claimed = await this.store.claim({
      userId,
      bizDate: date,
      type: 'DAILY_GIFT',
      amount: result.credited,
      createdAt: this.clock.now(),
    });
    if (!claimed) throw ERR.COIN_ALREADY_CLAIMED();
    return { ...result, alreadyClaimed: false };
  }

  /** 每日签到 5M + 连签奖励（FR-COIN-01/04） */
  async claimCheckin(userId: string): Promise<CreditResult & { streak: number; bonus: number }> {
    const user = await this.user(userId);
    const now = this.clock.now();
    const date = bizDate(new Date(now), user.timezone);
    if (await this.store.hasClaim(userId, date, 'DAILY_CHECKIN')) throw ERR.COIN_ALREADY_CLAIMED();

    const prev = await this.store.getCheckin(userId);
    const streak = prev && diffDays(prev.lastDate, date) === 1 ? prev.streak + 1 : 1;

    const base = await this.credit(userId, this.config.rewards.checkin, 'DAILY_CHECKIN', date);
    const claimed = await this.store.claim({
      userId,
      bizDate: date,
      type: 'DAILY_CHECKIN',
      amount: base.credited,
      createdAt: now,
    });
    if (!claimed) throw ERR.COIN_ALREADY_CLAIMED();
    await this.store.setCheckin({ userId, lastDate: date, streak });

    let bonus = 0;
    if (streak > 0 && streak % 30 === 0) bonus = this.config.rewards.streak30;
    else if (streak > 0 && streak % 7 === 0) bonus = this.config.rewards.streak7;
    if (bonus > 0) {
      await this.credit(userId, bonus, 'STREAK_BONUS', date);
    }

    return { credited: base.credited, balance: base.balance, capped: base.capped, streak, bonus };
  }

  async status(userId: string): Promise<WalletStatus> {
    const user = await this.user(userId);
    const now = this.clock.now();
    const date = bizDate(new Date(now), user.timezone);
    const checkin = await this.store.getCheckin(userId);
    const wallet = await this.store.getWallet(userId);
    return {
      balance: wallet.balance,
      giftClaimed: await this.store.hasClaim(userId, date, 'DAILY_GIFT'),
      checkinClaimed: await this.store.hasClaim(userId, date, 'DAILY_CHECKIN'),
      streak: checkin?.streak ?? 0,
      nextResetAt: nextResetAt(new Date(now), user.timezone).toISOString(),
    };
  }

  async transactions(userId: string, limit = 50): Promise<CoinTx[]> {
    await this.user(userId);
    return this.store.listTx(userId, limit);
  }

  /** 入座冻结（幂等） */
  async hold(userId: string, amount: number, idemKey: string): Promise<void> {
    const user = await this.user(userId);
    if (await this.store.getIdem<unknown>(idemKey)) return;
    const wallet = await this.store.getWallet(userId);
    if (wallet.balance < amount) throw ERR.COIN_INSUFFICIENT();
    const balance = await this.store.withWallet(userId, (w) => {
      w.balance -= amount;
      w.held += amount;
      return w.balance;
    });
    await this.store.appendTx({
      id: uid(),
      userId,
      amount: -amount,
      balanceAfter: balance,
      type: 'BUYIN_HOLD',
      bizDate: bizDate(new Date(this.clock.now()), user.timezone),
      idemKey,
      createdAt: this.clock.now(),
    });
    await this.store.setIdem(idemKey, true);
  }

  /** 解冻（匹配取消 / 未开局关闭） */
  async release(userId: string, amount: number, idemKey: string): Promise<void> {
    if (await this.store.getIdem<unknown>(idemKey)) return;
    const user = await this.user(userId);
    const wallet = await this.store.getWallet(userId);
    if (wallet.held < amount) throw ERR.CONFLICT('冻结金额异常');
    const balance = await this.store.withWallet(userId, (w) => {
      w.held -= amount;
      w.balance += amount;
      return w.balance;
    });
    await this.store.appendTx({
      id: uid(),
      userId,
      amount,
      balanceAfter: balance,
      type: 'BUYIN_RELEASE',
      bizDate: bizDate(new Date(this.clock.now()), user.timezone),
      idemKey,
      createdAt: this.clock.now(),
    });
    await this.store.setIdem(idemKey, true);
  }

  /** 离桌结算：释放冻结，按最终筹码回账 */
  async cashout(userId: string, buyIn: number, finalStack: number): Promise<void> {
    const user = await this.user(userId);
    const wallet = await this.store.getWallet(userId);
    if (wallet.held < buyIn) throw ERR.CONFLICT('冻结金额异常');
    const balance = await this.store.withWallet(userId, (w) => {
      w.held -= buyIn;
      w.balance += finalStack;
      return w.balance;
    });
    await this.store.appendTx({
      id: uid(),
      userId,
      amount: finalStack,
      balanceAfter: balance,
      type: 'CASHOUT',
      bizDate: bizDate(new Date(this.clock.now()), user.timezone),
      createdAt: this.clock.now(),
    });
  }
}
