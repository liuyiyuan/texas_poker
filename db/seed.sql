-- ============================================================================
-- 初始配置种子（全部可被运营后台覆盖；数值取自 PRD V1.0 §5.3.2 / §15）
-- ============================================================================

INSERT INTO table_levels (id, name, small_blind, big_blind, min_buy_in, max_buy_in, entry_coins, seat_count, sort_order) VALUES
  ('L1', '新手桌', 1000,      2000,      80000,       200000,       0,              6, 1),
  ('L2', '初级桌', 5000,      10000,     400000,      1000000,      1000000,        6, 2),
  ('L3', '中级桌', 25000,     50000,     2000000,     5000000,      5000000,        6, 3),
  ('L4', '高级桌', 100000,    200000,    8000000,     20000000,     20000000,       6, 4),
  ('L5', '精英桌', 500000,    1000000,   40000000,    100000000,    100000000,      6, 5),
  ('L6', '大师桌', 2500000,   5000000,   200000000,   500000000,    500000000,      6, 6),
  ('L7', '传奇桌', 10000000,  20000000,  800000000,   2000000000,   2000000000,     6, 7)
ON CONFLICT (id) DO NOTHING;

-- 荷官性格
INSERT INTO dealer_personalities (id, name_key, desc_key, voice_style, sort_order) VALUES
  ('P1', 'dealer.p1.name', 'dealer.p1.desc', '柔和慢速',   1),
  ('P2', 'dealer.p2.name', 'dealer.p2.desc', '明亮上扬',   2),
  ('P3', 'dealer.p3.name', 'dealer.p3.desc', '低沉平稳',   3),
  ('P4', 'dealer.p4.name', 'dealer.p4.desc', '轻快带笑',   4),
  ('P5', 'dealer.p5.name', 'dealer.p5.desc', '标准播报',   5)
ON CONFLICT (id) DO NOTHING;

-- 荷官服装（默认解锁 2 套，其余签到/成就/活动解锁）
INSERT INTO dealer_outfits (id, dealer_id, name_key, category, unlock_type, asset_version) VALUES
  ('default_classic',  'default', 'outfit.classic_formal',  'CLASSIC',  'DEFAULT',     'v1'),
  ('default_uniform',  'default', 'outfit.dealer_uniform',  'UNIFORM',  'DEFAULT',     'v1'),
  ('theme_festival',   'default', 'outfit.festival',        'THEME',    'EVENT',       'v1'),
  ('style_retro',      'default', 'outfit.retro',           'STYLE',    'ACHIEVEMENT', 'v1'),
  ('uniform_vest',     'default', 'outfit.vest_shirt',      'UNIFORM',  'CHECKIN',     'v1')
ON CONFLICT (id) DO NOTHING;

-- AI 风格档案（参数直接映射 PRD §5.5 配置表）
INSERT INTO ai_profiles (id, nickname, style, difficulty, params) VALUES
  ('ai_rock_01',   '老白',   'ROCK',            'EASY',   '{"vpip":0.15,"pfr":0.10,"aggr":0.3,"bluff":0.02}'),
  ('ai_rock_02',   '静山',   'ROCK',            'NORMAL', '{"vpip":0.18,"pfr":0.12,"aggr":0.35,"bluff":0.03}'),
  ('ai_tag_01',    '林森',   'TAG',             'NORMAL', '{"vpip":0.26,"pfr":0.20,"aggr":0.55,"bluff":0.10}'),
  ('ai_tag_02',    '阿兰',   'TAG',             'HARD',   '{"vpip":0.28,"pfr":0.22,"aggr":0.60,"bluff":0.12}'),
  ('ai_lag_01',    '野火',   'LAG',             'HARD',   '{"vpip":0.42,"pfr":0.32,"aggr":0.80,"bluff":0.22}'),
  ('ai_lag_02',    '疾风',   'LAG',             'HARD',   '{"vpip":0.45,"pfr":0.34,"aggr":0.85,"bluff":0.25}'),
  ('ai_maniac_01', '疯马',   'MANIAC',          'HARD',   '{"vpip":0.65,"pfr":0.50,"aggr":0.95,"bluff":0.40}'),
  ('ai_cs_01',     '跟哥',   'CALLING_STATION', 'EASY',   '{"vpip":0.55,"pfr":0.05,"aggr":0.10,"bluff":0.01}')
ON CONFLICT (id) DO NOTHING;

-- 运营配置
INSERT INTO configs (key, value) VALUES
  ('reward.daily_gift',        '{"amount":100000000}'),
  ('reward.daily_checkin',     '{"amount":5000000}'),
  ('reward.streak_7',          '{"days":7,"amount":5000000}'),
  ('reward.streak_30',         '{"days":30,"amount":50000000}'),
  ('wallet.cap',               '{"amount":9990000000}'),
  ('game.action_timeout_ms',   '{"value":20000}'),
  ('game.auto_check_on_timeout','{"value":true}'),
  ('game.fast_showdown',       '{"value":true}'),
  ('table.max_ai',             '{"value":3}'),
  ('table.min_players_to_start','{"value":2}'),
  ('table.start_countdown_ms', '{"value":3000}'),
  ('realtime.reconnect_grace_ms','{"value":30000}'),
  ('realtime.sync_max_events', '{"value":200}'),
  ('chat.rate_limit_ms',       '{"value":2000}'),
  ('dealer.default_personality','{"value":"P1"}'),
  ('dealer.voice_languages',   '{"value":["zh-CN","en-US"]}'),
  ('ai.humanize_delay_ms',     '{"min":1000,"max":4000}')
ON CONFLICT (key) DO NOTHING;
