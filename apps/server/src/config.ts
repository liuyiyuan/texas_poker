export interface AppConfig {
  port: number;
  host: string;
  jwtSecret: string;
  tokenTtlMs: number;
  coinCap: number;
  rewards: {
    dailyGift: number;
    checkin: number;
    streak7: number;
    streak30: number;
  };
  match: {
    aiFillMs: number;
    timeoutMs: number;
    aiOpponents: number;
    tickMs: number;
  };
  table: {
    seatCount: number;
    maxAi: number;
    startCountdownMs: number;
    actionTimeoutMs: number;
    nextHandDelayMs: number;
  };
  ai: {
    delayMinMs: number;
    delayMaxMs: number;
  };
  chat: {
    /** 同一玩家两条消息的最小间隔（PRD FR-SOC-05：≥2s） */
    rateLimitMs: number;
    maxLength: number;
  };
  storage: {
    driver: 'memory' | 'pg';
    databaseUrl: string;
    /** 连接池上限（云 PG 免费实例常只有 20 连接，别设太大） */
    poolMax: number;
    ssl: boolean;
    connectionTimeoutMs: number;
  };
  queue: {
    driver: 'memory' | 'redis';
    redisUrl: string;
    /** 密码单独给（URL 里也可以带）；TLS 用 rediss:// 即可 */
    password: string;
    tls: boolean;
  };
  snapshot: {
    driver: 'memory' | 'redis';
    redisUrl: string;
  };
  web: {
    enabled: boolean;
    dir: string;
  };
}

const env = (key: string, fallback: string): string => process.env[key] ?? fallback;
const num = (key: string, fallback: number): number => Number(env(key, String(fallback)));

export function loadConfig(): AppConfig {
  return {
    port: num('PORT', 8080),
    host: env('HOST', '0.0.0.0'),
    jwtSecret: env('JWT_SECRET', 'dev-only-secret-change-me'),
    tokenTtlMs: num('TOKEN_TTL_MS', 15 * 60 * 1000),
    coinCap: num('COIN_CAP', 9_990_000_000),
    rewards: {
      dailyGift: num('REWARD_DAILY_GIFT', 100_000_000),
      checkin: num('REWARD_CHECKIN', 5_000_000),
      streak7: num('REWARD_STREAK_7', 5_000_000),
      streak30: num('REWARD_STREAK_30', 50_000_000),
    },
    match: {
      aiFillMs: num('MATCH_AI_FILL_MS', 8000),
      timeoutMs: num('MATCH_TIMEOUT_MS', 180_000),
      aiOpponents: num('MATCH_AI_OPPONENTS', 1),
      tickMs: num('MATCH_TICK_MS', 500),
    },
    table: {
      seatCount: 6,
      maxAi: 3,
      startCountdownMs: num('TABLE_START_COUNTDOWN_MS', 3000),
      actionTimeoutMs: num('TABLE_ACTION_TIMEOUT_MS', 20_000),
      nextHandDelayMs: num('TABLE_NEXT_HAND_DELAY_MS', 4000),
    },
    ai: {
      delayMinMs: num('AI_DELAY_MIN_MS', 1000),
      delayMaxMs: num('AI_DELAY_MAX_MS', 4000),
    },
    chat: {
      rateLimitMs: num('CHAT_RATE_LIMIT_MS', 2000),
      maxLength: num('CHAT_MAX_LENGTH', 120),
    },
    storage: {
      driver: env('STORE_DRIVER', 'memory') === 'pg' ? 'pg' : 'memory',
      databaseUrl: env('DATABASE_URL', 'postgres://poker:poker@127.0.0.1:5432/poker'),
      poolMax: num('PG_POOL_MAX', 5),
      ssl: env('DATABASE_SSL', '0') === '1',
      connectionTimeoutMs: num('PG_CONNECT_TIMEOUT_MS', 8000),
    },
    queue: {
      driver: env('QUEUE_DRIVER', 'memory') === 'redis' ? 'redis' : 'memory',
      redisUrl: env('REDIS_URL', 'redis://127.0.0.1:6379'),
      password: env('REDIS_PASSWORD', ''),
      tls: env('REDIS_TLS', '0') === '1',
    },
    web: {
      enabled: env('WEB_ENABLED', '1') !== '0',
      dir: env('WEB_DIR', 'apps/web'),
    },
    snapshot: {
      driver: (env('SNAPSHOT_DRIVER', env('QUEUE_DRIVER', 'memory')) === 'redis' ? 'redis' : 'memory') as 'memory' | 'redis',
      redisUrl: env('REDIS_URL', 'redis://127.0.0.1:6379'),
    },
  };
}

/** 测试用：全部时间参数压到极短 */
export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = loadConfig();
  return {
    ...base,
    jwtSecret: 'test-secret',
    match: { ...base.match, aiFillMs: 10, timeoutMs: 5000, aiOpponents: 1, tickMs: 5 },
    table: { ...base.table, startCountdownMs: 0, actionTimeoutMs: 1000, nextHandDelayMs: 5 },
    ai: { ...base.ai, delayMinMs: 1, delayMaxMs: 2 },
    chat: { rateLimitMs: 50, maxLength: 120 },
    ...overrides,
  };
}
