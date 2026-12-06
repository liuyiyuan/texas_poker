-- ============================================================================
-- 德州扑克 Online · PostgreSQL 16 结构
-- 约定：金额一律 BIGINT（虚拟金币，不做小数）；时间一律 timestamptz(UTC)；
--      业务日 biz_date 由服务端按用户时区计算为 DATE。
-- ============================================================================


-- ---------------------------------------------------------------- 身份
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY,
  nickname      TEXT        NOT NULL,
  avatar        TEXT,
  is_guest      BOOLEAN     NOT NULL DEFAULT TRUE,
  email         TEXT UNIQUE,
  phone         TEXT UNIQUE,
  password_hash TEXT,
  locale        TEXT        NOT NULL DEFAULT 'zh-CN',  -- 界面语言
  timezone      TEXT        NOT NULL DEFAULT 'Asia/Shanghai', -- 日切基准
  age_confirmed BOOLEAN     NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ,                          -- 注销：软删 + 30 天冷静期
  CONSTRAINT users_nickname_len CHECK (char_length(nickname) BETWEEN 1 AND 24)
);
CREATE INDEX IF NOT EXISTS users_guest_idx ON users (is_guest, created_at);

-- 第三方/游客设备身份
CREATE TABLE IF NOT EXISTS user_identities (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    TEXT NOT NULL,            -- guest_device / email / phone / google / apple / wechat
  provider_uid TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_uid)
);
CREATE INDEX IF NOT EXISTS user_identities_user_idx ON user_identities (user_id);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id     UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,  -- 音效/语音/牌型提示/超时自动过牌/AI 偏好/隐私
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- 金币
CREATE TABLE IF NOT EXISTS wallets (
  user_id     UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance     BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
  held        BIGINT NOT NULL DEFAULT 0 CHECK (held >= 0),  -- 入座冻结
  version     BIGINT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 全量流水（双分录：source_type + 金额正负）
CREATE TABLE IF NOT EXISTS coin_transactions (
  id            BIGSERIAL PRIMARY KEY,
  user_id       UUID   NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount        BIGINT NOT NULL,                   -- 正=入账，负=出账
  balance_after BIGINT NOT NULL,
  type          TEXT   NOT NULL,                   -- DAILY_CHECKIN/DAILY_GIFT/STREAK_BONUS/BUYIN/CASHOUT/...
  ref_type      TEXT,                              -- table/hand/claim
  ref_id        TEXT,
  biz_date      DATE   NOT NULL,
  idem_key      TEXT UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coin_tx_user_time_idx ON coin_transactions (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS coin_tx_bizdate_idx   ON coin_transactions (biz_date);
CREATE INDEX IF NOT EXISTS coin_tx_type_idx      ON coin_transactions (type, created_at DESC);

-- 日频领取幂等（签到/赠送/连签奖励）
CREATE TABLE IF NOT EXISTS coin_claims (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  biz_date   DATE NOT NULL,
  type       TEXT NOT NULL,            -- DAILY_CHECKIN / DAILY_GIFT / STREAK_7 / STREAK_30
  amount     BIGINT NOT NULL,
  streak     INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, biz_date, type)
);

-- ---------------------------------------------------------------- 牌桌级别与房间
CREATE TABLE IF NOT EXISTS table_levels (
  id           TEXT PRIMARY KEY,        -- L1..L7
  name         TEXT   NOT NULL,
  small_blind  BIGINT NOT NULL,
  big_blind    BIGINT NOT NULL,
  min_buy_in   BIGINT NOT NULL,         -- 40BB
  max_buy_in   BIGINT NOT NULL,         -- 100BB（可配）
  entry_coins  BIGINT NOT NULL DEFAULT 0, -- 准入金币门槛
  seat_count   SMALLINT NOT NULL DEFAULT 6 CHECK (seat_count IN (2,6)),
  sort_order   SMALLINT NOT NULL DEFAULT 0,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS tables_meta (
  id            TEXT PRIMARY KEY,
  level_id      TEXT NOT NULL REFERENCES table_levels(id),
  name          TEXT,
  kind          TEXT NOT NULL DEFAULT 'PUBLIC' CHECK (kind IN ('PUBLIC','PRIVATE')),
  room_code     TEXT UNIQUE,             -- 私人房 6 位房号
  room_password_hash TEXT,
  owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  status        TEXT NOT NULL DEFAULT 'WAITING'
                CHECK (status IN ('WAITING','PLAYING','CLOSED')),
  ai_enabled    BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tables_meta_level_idx ON tables_meta (level_id, status);

-- 入座冻结/结算凭据（与钱包 held 对应）
CREATE TABLE IF NOT EXISTS table_stakes (
  id          BIGSERIAL PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  table_id    TEXT NOT NULL REFERENCES tables_meta(id) ON DELETE CASCADE,
  seat_index  SMALLINT NOT NULL CHECK (seat_index BETWEEN 0 AND 5),
  buy_in      BIGINT NOT NULL,
  cashout     BIGINT,
  joined_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at     TIMESTAMPTZ,
  idem_key    TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS table_stakes_open_idx ON table_stakes (table_id) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS table_stakes_user_idx ON table_stakes (user_id, joined_at DESC);

-- AI 档案
CREATE TABLE IF NOT EXISTS ai_profiles (
  id         TEXT PRIMARY KEY,
  nickname   TEXT NOT NULL,
  avatar     TEXT,
  style      TEXT NOT NULL,     -- ROCK/TAG/LAG/MANIAC/CALLING_STATION
  difficulty TEXT NOT NULL CHECK (difficulty IN ('EASY','NORMAL','HARD')),
  params     JSONB NOT NULL DEFAULT '{}'::jsonb  -- vpip/pfr/aggression/bluff
);

-- ---------------------------------------------------------------- 手牌（事件溯源）
CREATE TABLE IF NOT EXISTS hands (
  id          TEXT PRIMARY KEY,
  table_id    TEXT NOT NULL REFERENCES tables_meta(id) ON DELETE CASCADE,
  hand_no     BIGINT NOT NULL,
  level_id    TEXT NOT NULL,
  small_blind BIGINT NOT NULL,
  big_blind   BIGINT NOT NULL,
  button_seat SMALLINT NOT NULL,
  board       JSONB NOT NULL DEFAULT '[]'::jsonb,
  pot_total   BIGINT NOT NULL DEFAULT 0,
  ended_phase TEXT,                       -- SHOWDOWN / LAST_PLAYER / CANCELLED
  started_at  TIMESTAMPTZ NOT NULL,
  ended_at    TIMESTAMPTZ,
  UNIQUE (table_id, hand_no)
);
CREATE INDEX IF NOT EXISTS hands_table_idx ON hands (table_id, hand_no DESC);
CREATE INDEX IF NOT EXISTS hands_started_idx ON hands (started_at DESC);

CREATE TABLE IF NOT EXISTS hand_events (
  hand_id   TEXT   NOT NULL REFERENCES hands(id) ON DELETE CASCADE,
  seq       INT    NOT NULL,
  type      TEXT   NOT NULL,
  payload   JSONB  NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (hand_id, seq)
);

CREATE TABLE IF NOT EXISTS hand_players (
  hand_id     TEXT NOT NULL REFERENCES hands(id) ON DELETE CASCADE,
  seat_index  SMALLINT NOT NULL,
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  ai_id       TEXT REFERENCES ai_profiles(id) ON DELETE SET NULL,
  start_stack BIGINT NOT NULL,
  end_stack   BIGINT NOT NULL,
  net_win     BIGINT NOT NULL,
  contribution BIGINT NOT NULL DEFAULT 0,
  hole_cards  JSONB,            -- TODO: 上生产前改为 pgcrypto 加密存储，仅本人可解
  went_showdown BOOLEAN NOT NULL DEFAULT FALSE,
  best_hand   TEXT,
  PRIMARY KEY (hand_id, seat_index)
);
CREATE INDEX IF NOT EXISTS hand_players_user_idx ON hand_players (user_id) WHERE user_id IS NOT NULL;

-- ---------------------------------------------------------------- 荷官
CREATE TABLE IF NOT EXISTS dealer_personalities (
  id          TEXT PRIMARY KEY,        -- P1..P5
  name_key    TEXT NOT NULL,           -- i18n key
  desc_key    TEXT NOT NULL,
  voice_style TEXT NOT NULL,           -- 柔和慢速/明亮上扬/...
  sort_order  SMALLINT NOT NULL DEFAULT 0,
  enabled     BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS dealer_outfits (
  id             TEXT PRIMARY KEY,
  dealer_id      TEXT NOT NULL DEFAULT 'default',
  name_key       TEXT NOT NULL,
  category       TEXT NOT NULL CHECK (category IN ('CLASSIC','UNIFORM','THEME','STYLE')),
  unlock_type    TEXT NOT NULL DEFAULT 'DEFAULT'
                 CHECK (unlock_type IN ('DEFAULT','CHECKIN','ACHIEVEMENT','EVENT')),
  unlock_param   JSONB NOT NULL DEFAULT '{}'::jsonb,
  asset_version  TEXT NOT NULL,
  enabled        BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS dealer_profiles (
  user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  personality_id TEXT NOT NULL DEFAULT 'P1' REFERENCES dealer_personalities(id),
  outfit_id      TEXT NOT NULL DEFAULT 'default_classic' REFERENCES dealer_outfits(id),
  voice_lang     TEXT NOT NULL DEFAULT 'zh-CN',   -- 独立于界面语言
  voice_enabled  BOOLEAN NOT NULL DEFAULT TRUE,
  bubble_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  visible        BOOLEAN NOT NULL DEFAULT TRUE,   -- 合规开关
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS user_unlocks (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('OUTFIT','ACHIEVEMENT')),
  item_id    TEXT NOT NULL,
  unlocked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind, item_id)
);

-- ---------------------------------------------------------------- 统计
CREATE TABLE IF NOT EXISTS player_stats (
  user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  hands_played   BIGINT NOT NULL DEFAULT 0,
  hands_won      BIGINT NOT NULL DEFAULT 0,
  net_win        BIGINT NOT NULL DEFAULT 0,
  biggest_pot    BIGINT NOT NULL DEFAULT 0,
  vpip_hands     BIGINT NOT NULL DEFAULT 0,     -- VPIP = vpip_hands / hands_played
  showdown_hands BIGINT NOT NULL DEFAULT 0,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 排行榜快照（也可用 Redis ZSET 承载，此表用于结算与历史）
CREATE TABLE IF NOT EXISTS leaderboard_snapshots (
  period   TEXT NOT NULL CHECK (period IN ('DAILY','WEEKLY','TOTAL')),
  period_key TEXT NOT NULL,          -- 2026-11-29 / 2026-W48 / ALL
  level_id TEXT,
  user_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  metric   TEXT NOT NULL CHECK (metric IN ('NET_WIN','HANDS')),
  value    BIGINT NOT NULL,
  rank     INT,
  PRIMARY KEY (period, period_key, level_id, metric, user_id)
);

-- ---------------------------------------------------------------- 聊天
CREATE TABLE IF NOT EXISTS chat_messages (
  id        BIGSERIAL PRIMARY KEY,
  table_id  TEXT NOT NULL,
  hand_id   TEXT,
  user_id   UUID REFERENCES users(id) ON DELETE SET NULL,
  seat_index SMALLINT,
  text      TEXT NOT NULL,
  kind      TEXT NOT NULL DEFAULT 'TEXT' CHECK (kind IN ('text','quick','emoji')),
  blocked   BOOLEAN NOT NULL DEFAULT FALSE,  -- 被举报/过滤
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_table_time_idx ON chat_messages (table_id, created_at DESC);

CREATE TABLE IF NOT EXISTS user_blocks (
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, blocked_user_id)
);

-- ---------------------------------------------------------------- 运营配置与审计
CREATE TABLE IF NOT EXISTS configs (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL,
  version    BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id         BIGSERIAL PRIMARY KEY,
  actor_type TEXT NOT NULL,        -- USER / SYSTEM / ADMIN
  actor_id   TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  before     JSONB,
  after      JSONB,
  ip         TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_actor_idx ON audit_logs (actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_action_idx ON audit_logs (action, created_at DESC);
-- 保留 ≥180 天：由定时任务按月分区或归档删除

-- ---------------------------------------------------------------- 签到状态
-- 连签天数需跨日累加，与日频领取记录分开存（PRD FR-COIN-04）
CREATE TABLE IF NOT EXISTS checkin_states (
  user_id   UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_date DATE NOT NULL,
  streak    INT  NOT NULL CHECK (streak >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- 幂等键
-- REST 写接口与对局动作的幂等（REST 24h；动作按键值保留到房间关闭）
CREATE TABLE IF NOT EXISTS idempotency_keys (
  key        TEXT PRIMARY KEY,
  value      JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idempotency_created_idx ON idempotency_keys (created_at);

-- ---------------------------------------------------------------- 举报
-- PRD FR-SOC-03：玩家可举报违规发言，供运营复核（本期只记录，不做自动处罚）
CREATE TABLE IF NOT EXISTS chat_reports (
  id             BIGSERIAL PRIMARY KEY,
  reporter_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  target_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  table_id       TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT 'inappropriate',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_reports_target_idx ON chat_reports (target_user_id, created_at DESC);

-- ---------------------------------------------------------------- 迁移版本
-- 目前 schema.sql 是幂等全量脚本；版本表用于将来做增量迁移时判断"到哪一版了"
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);