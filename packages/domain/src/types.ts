/** 金币流水类型（与 db/schema.sql 的 coin_transactions.type 对齐） */
export const COIN_TX_TYPES = [
  'DAILY_CHECKIN',
  'DAILY_GIFT',
  'STREAK_BONUS',
  'BUYIN_HOLD',
  'BUYIN_RELEASE',
  'CASHOUT',
  'WAGER',
  'POT_WIN',
] as const;

export type CoinTxType = (typeof COIN_TX_TYPES)[number];

/** 日频领取类型（带唯一键幂等） */
export type RewardType = 'DAILY_CHECKIN' | 'DAILY_GIFT' | 'STREAK_7' | 'STREAK_30';
