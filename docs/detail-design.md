# 德州扑克 Online 详细设计（方案 A）

| 项 | 内容 |
|---|---|
| 版本 | V0.1 |
| 依据 | `docs/tech-design.md` ADR-001（方案 A：TypeScript 一体化单体） |
| 容量前提 | 500~1000 峰值在线；架构上限按 5000 设计 |
| 本文范围 | 模块划分、引擎规格、协议契约、接口清单、库表（见 `db/schema.sql`）、测试与 M1 拆解 |
| 不在本文 | 具体实现代码、UI 视觉稿、后台运营系统 |

---

## 1. 仓库结构

pnpm workspace + TypeScript project references。**依赖方向单向**：`apps/* → packages/*`，package 之间不允许反向依赖。

```
texas_poker/
├─ apps/
│  ├─ web/                     # 前端（零构建原生 TS，ADR-005；原计划 React 18 + Vite）
│  │  ├─ src/app/              # 路由、布局、鉴权守卫
│  │  ├─ src/features/         # lobby / table / dealer / wallet / profile / leaderboard
│  │  ├─ src/table-core/       # ★ 动画队列 + 逻辑状态（与业务解耦）
│  │  ├─ src/shared/           # UI 原子组件、i18n、格式化、http/ws 客户端
│  │  └─ public/locales/       # zh-CN.json / en-US.json（按 feature 拆 chunk）
│  └─ server/                  # 后端（Fastify + Nest 风格模块化）
│     ├─ src/modules/          # auth wallet table realtime stats dealer i18n config
│     ├─ src/modules/realtime/rooms/   # RoomActor / RoomRegistry / Timers
│     ├─ src/infra/            # pg / redis / logger / otel / queue
│     └─ src/contracts/        # 路由与 WS 事件的校验 schema（zod）
├─ packages/
│  ├─ engine/                  # ★ 纯函数牌局引擎（零 IO、零依赖、100% 单测）
│  │  ├─ src/types.ts
│  │  ├─ src/deck.ts           # 洗牌（注入 RNG，便于测试复现）
│  │  ├─ src/evaluator.ts      # 7 选 5 牌力评估
│  │  ├─ src/betting.ts        # 下注轮推进与合法性
│  │  ├─ src/sidepot.ts        # 边池分层与分配
│  │  ├─ src/hand.ts           # Hand 状态机（reduce(cmd) → events）
│  │  └─ test/fixtures/        # 手牌夹具（见 §11）
│  ├─ protocol/                # WS/REST 事件类型定义（前后端共享，唯一真相）
│  ├─ domain/                  # 金币、日切、格式化等纯业务函数
│  └─ config/                  # eslint/tsconfig/test 预设
├─ db/
│  ├─ schema.sql               # DDL（本文 §7）
│  └─ seed.sql                 # 盲注级别 L1~L7、荷官性格/服装、AI 档案
└─ docs/
```

**引擎的接口约定（最重要的一条硬约束）**

```ts
// packages/engine —— 不允许出现 Date.now / random / fetch / db / redis
export function reduce(state: HandState, cmd: Command): ReduceResult
export function view(state: HandState, viewerId: PlayerId): HandView
// Command = { type: 'ACTION', seat, action, amount?, actionId } | { type:'TIMEOUT', seat }
// ReduceResult = { state: HandState; events: HandEvent[]; errors?: EngineError[] }
export function newHand(cfg: HandConfig, rng: () => number): ReduceResult
```

时间、随机、持久化全部由调用方注入 → 引擎可用固定牌堆做确定性测试 → 未来可整体迁到独立服务（ADR-001 退路）。

---

## 2. 后端模块清单

| 模块 | 职责 | 依赖 | 关键约束 |
|---|---|---|---|
| `auth` | 游客/账密/OAuth、JWT 签发、转正合并、注销 | pg, redis | 游客设备 30 天 TTL |
| `wallet` | 余额、流水、日领、连签、上限 | pg | **唯一改余额入口**，乐观锁 |
| `table` | 级别配置、牌桌列表、**撮合队列（matcher）**、入座/离座、带入校验、AI 补位、私人房 | pg, redis, realtime | 入座必须经 RoomActor；撮合器只配对不分座位 |
| `realtime` | WS 网关、房间注册表、Actor 调度、超时队列、视角投影、重连 | engine, redis | 单房间串行，禁止跨房间锁 |
| `stats` | 手牌结束异步投影：战绩、排行、回放 | pg, redis | 消费事件，最终一致 |
| `dealer` | 性格/服装/语音配置、资源清单与版本 | pg, CDN | 变更广播失效缓存 |
| `i18n` | 语言包分发、缺省回退 | pg/静态, redis | 首屏只加载当前语言 |
| `config` | 盲注级别/奖励/AI 上限/开关 | pg, redis | 带 version，热更新广播 |

模块间**只通过显式接口调用**（不用全局单例互引）；`realtime` 是唯一允许持有可变房间状态的地方。

---

## 3. 牌局引擎规格

### 3.1 核心类型

```ts
type Suit = 's'|'h'|'d'|'c'; type Rank = 2|3|...|14; type Card = { r: Rank; s: Suit };
type SeatNo = 0|1|2|3|4|5;
type PlayerId = string;

interface PlayerState {
  seat: SeatNo; id: PlayerId; isAI: boolean;
  stack: number;            // 当前剩余筹码（BIGINT 语义，安全整数内）
  bet: number;              // 本下注轮已投入
  contribution: number;     // 本手累计投入（用于边池）
  hole: Card[];             // 2 张
  status: 'ACTIVE'|'FOLDED'|'ALLIN'|'OUT';
  lastActedSeq: number;     // 本手最近一次行动的事件序号
}

interface HandState {
  handId: string; tableId: string;
  phase: Phase; seatCount: number; buttonSeat: SeatNo;
  players: Map<SeatNo, PlayerState>;
  board: Card[]; deck: Card[]; deckIndex: number;
  pot: { main: number; side: { amount: number; eligible: SeatNo[] }[] };
  betToCall: number; minRaise: number; lastFullRaiseSeq: number;
  actingSeat: SeatNo | null; actionDeadline: number;   // 由外部注入
  street: 'PREFLOP'|'FLOP'|'TURN'|'RIVER';
  seq: number; history: HandEvent[];
}
type Phase = 'IDLE'|'POST_BLINDS'|'DEAL_HOLE'|'BETTING'|'SHOWDOWN'|'SETTLE'|'DONE';
```

### 3.2 状态迁移表

| 当前 | 触发事件 | 守卫 | 下一状态 | 副作用 |
|---|---|---|---|---|
| IDLE | `START_HAND` | 有效玩家(ACTIVE) ≥ 2 | POST_BLINDS | 按钮轮转、发 blind 事件 |
| POST_BLINDS | 自动 | — | DEAL_HOLE | 扣 SB/BB，短筹码自动 all-in |
| DEAL_HOLE | 自动 | — | BETTING(PREFLOP) | 每人 2 张，`betToCall=BB`，`minRaise=BB`，UTG 先行动 |
| BETTING | `ACTION`/`TIMEOUT` | 合法动作 | BETTING 或 STREET_END | 更新 bet/stack/contribution/pot，广播 |
| BETTING | 轮终止 | 见 §3.3 | 视街而定 | 筹码收进 pot，清空 bet |
| BETTING | 仅 1 人未弃牌 | — | SETTLE | 立即结算（FR-GAME-14） |
| STREET_END(FLOP 前) | 自动 | 有 live 玩家 ≥2 | DEAL_FLOP | 发 3 张，SB 起行动 |
| DEAL_FLOP/TURN/RIVER | 自动 | — | BETTING | 重置 bet/minRaise/加注权 |
| BETTING(RIVER 后) | 自动 | ≥2 人未弃牌 | SHOWDOWN | 逐层比牌 |
| SHOWDOWN | 自动 | — | SETTLE | 生成 PotAwarded |
| SETTLE | 自动 | — | DONE | 写事件、更新 stack、回 `hand.result` |

### 3.3 下注轮推进（`betting.ts`）

```ts
function nextToAct(s, fromSeat): SeatNo | null {
  // 顺时针找下一个 canAct 的座位：status==='ACTIVE' && stack>0
}

function isRoundComplete(s): boolean {
  const live = players.filter(p => p.status !== 'FOLDED');
  if (live.length <= 1) return true;                       // 只剩一人
  const canAct = live.filter(p => p.status === 'ACTIVE' && p.stack > 0);
  // 全部已行动过，且都补齐到 betToCall
  return canAct.every(p => p.lastActedSeq > s.streetStartSeq && p.bet === s.betToCall);
  // 注：streetStartSeq 记录本轮开始时的 seq，避免"行动过但被人加注后没机会再跟"的漏判。
  // 实现时用 max(本轮开始 seq, 最近一次完整加注的 seq) 作为已行动判定基准。
}
```

**加注权（short all-in 不重开）**

```ts
allowRaise(p) = p.lastActedSeq <= s.lastFullRaiseSeq
// lastFullRaiseSeq 仅在"完整加注"（raiseTo - betToCall >= minRaise）时更新
```
> 该规则 PRD 未明确，本文按主流简化口径固化（ADR-002），需产品确认；确认后写进引擎注释与测试夹具，避免后续争议。

### 3.4 动作合法性矩阵

| 动作 | 前置条件 | 金额约束 | 备注 |
|---|---|---|---|
| CHECK | `betToCall === p.bet` | — | 轮到自己 |
| FOLD | 轮到自己 | — | 已 all-in 者不可 fold |
| CALL | `betToCall > p.bet` | `min(stack, betToCall - p.bet)` | 不足则整投，记 ALLIN |
| BET/RAISE | `allowRaise(p)` | `raiseTo ≥ betToCall + minRaise` 且 `raiseTo ≤ p.bet + p.stack` | 翻后 `betToCall===0` 时即 BET |
| ALLIN | `p.stack > 0` | 全投 | 若 `raiseTo < betToCall + minRaise` → short all-in，不更新 `lastFullRaiseSeq` |

错误码：`NOT_YOUR_TURN`、`ACTION_EXPIRED`、`ILLEGAL_AMOUNT`、`NO_RAISE_RIGHT`、`INSUFFICIENT_STACK`。

### 3.5 边池分层（`sidepot.ts`）

```ts
function buildPots(players): Pot[] {
  const levels = [...new Set(players.map(p => p.contribution))].sort((a,b)=>a-b).filter(v=>v>0);
  let prev = 0; const pots = [];
  for (const c of levels) {
    const amount = players.reduce((sum,p)=> sum + (Math.min(p.contribution,c) - Math.min(p.contribution,prev)), 0);
    const eligible = players.filter(p => p.contribution >= c && p.status !== 'FOLDED').map(p=>p.seat);
    if (amount > 0) pots.push({ amount, eligible });
    prev = c;
  }
  return pots;
}
```

**算例（回归夹具 POT-001）**：A 投入 1000 全下、B 投入 3000 全下、C 投入 5000（未全下）→

| 层 | 区间 | 金额 | 计算 | 可赢者 |
|---|---|---|---|---|
| 主池 | 0–1000 | 3,000 | 3×1000 | A,B,C |
| 边池1 | 1000–3000 | 4,000 | 2×2000 | B,C |
| 边池2 | 3000–5000 | 2,000 | 1×2000 | C |

合计 9,000 = 1000+3000+5000 ✅（**筹码守恒断言**：`Σ pots === Σ contribution`，每手必校验）

### 3.6 比牌与分配

- 牌力：7 选 5 全组合（21 种）取最大，`[category, kickers...]` 字典序比较。类别 0=高牌 … 8=皇家同花顺。
- 分配顺序：主池 → 边池1 → …；每池在 `eligible` 内取最大牌力者平分。
- 余数（odd chip）：给**按钮位左手第一个**获胜者（顺时针），不按金额比例。
- 弃牌玩家：`contribution` 计入池，但不在任何 `eligible` 中。
- 结算断言：`Σ finalStacks === Σ initialStacks`，失败则整手拒绝落库并告警。

### 3.7 事件（引擎产出，落 `hand_events`）

| event | payload |
|---|---|
| `hand.started` | handId, buttonSeat, stacks, sb, bb |
| `blind.posted` | seat, amount, allIn |
| `hole.dealt` | seat → 仅引擎内部持有，落库时**分表/加密**，不广播明文 |
| `action.taken` | seat, action, amount, potAfter, stackAfter |
| `street.advanced` | street, board |
| `board.dealt` | cards |
| `showdown.revealed` | seat, hole, handRank |
| `pot.awarded` | potIndex, seats, amount, oddChipTo |
| `hand.settled` | deltas[], finalStacks[] |

---

## 4. 视角投影矩阵（防作弊核心）

| 信息 | 本人 | 其他真人 | AI | 摊牌后 | 旁观者 |
|---|---|---|---|---|---|
| 自己底牌 | ✅ | ❌ | ❌ | ✅ | ❌ |
| 他人底牌 | ❌ | ❌ | ❌ | ✅（参与摊牌者） | ❌ |
| 公共牌 | ✅ | ✅ | ✅ | ✅ | ✅ |
| 各家筹码/下注 | ✅ | ✅ | ✅ | ✅ | ✅ |
| 牌堆顺序 | ❌ | ❌ | ❌ | ❌ | ❌ |
| 对手手牌强度 | ❌ | ❌ | ❌ | ✅ | ❌ |

```ts
function view(state, viewerId) {
  return { ...state,
    deck: undefined, deckIndex: undefined,
    players: state.players.map(p => ({
      ...p,
      hole: (p.id === viewerId || revealedAtShowdown(p)) ? p.hole : null,
      contribution: p.contribution,   // 公开
    })),
  };
}
```
**AI 也必须走 `view()`**：引擎给 AI 的决策入参类型与真人视图同构，从类型层面堵死"AI 读底牌"。

---

## 5. WebSocket 协议

### 5.1 信封

```jsonc
// S→C / C→S 共用
{ "v":1, "seq":1043, "ts":1733100000123, "type":"game.action_done",
  "tableId":"t_8821", "handId":"h_102", "payload":{…}, "ref":"a_9f21" }
```
- `seq`：房间内单调递增，S→C 必带；C→S 不带（由服务端补齐）。
- `ref`：C→S 的 `actionId`，S→C 的 `ack/err` 原样回传，用于前端乐观更新回滚。

### 5.2 C→S

| type | payload | 说明 |
|---|---|---|
| `auth` | `{ token }` | 连接后 5s 内必须发送，否则断开 |
| `table.join` | `{ tableId, buyIn }` | 入座（服务端复核余额与门槛） |
| `table.leave` | `{}` | 离座（本手结束生效，或立即 fold 后离座） |
| `table.sit_out` / `table.sit_in` | `{}` | 暂离/回座 |
| `game.action` | `{ action, amount?, actionId }` | `action ∈ fold/check/call/raise/allin` |
| `table.sync` | `{ sinceSeq }` | 重连补帧 |
| `chat.send` | `{ text, kind:'text'|'quick'|'emoji' }` | 2s 限流 |
| `chat.block` | `{ targetUserId }` | 屏蔽 |
| `ping` | `{}` | 15s 一次 |
| `dealer.equip` | `{ personalityId?, outfitId?, voiceLang?, flags? }` | 即时生效并广播给本人 |

### 5.3 S→C

| type | payload | 触发 |
|---|---|---|
| `ready` | `{ userId, serverTime }` | auth 成功 |
| `table.state` | `{ table, self, hand }` | 入座/重连兜底（**已投影**） |
| `table.seat_update` | `{ seat, player }` | 座位变化、AI 补位 |
| `table.sync_result` | `{ fromSeq, events[] }` 或 `{ snapshot }` | 重连补帧 |
| `hand.start` | `{ handId, buttonSeat, blinds, stacks, deadline }` | 新一手 |
| `game.deal` | `{ seat, cards?: Card[] }` | 发牌（`cards` 仅本人） |
| `game.action_required` | `{ seat, actions[], minRaiseTo, maxRaiseTo, deadline }` | 轮到某人 |
| `game.action_done` | `{ seat, action, amount, potAfter, stackAfter, seq }` | 行动广播 |
| `game.street` | `{ street, board, betToCall }` | 进入新下注轮 |
| `game.showdown` | `{ reveals[], pots[] }` | 摊牌 |
| `game.settle` | `{ deltas[], stacks[], potTotal, handId }` | 结算 |
| `dealer.say` | `{ lineKey, params, audioId?, durationMs }` | 台词（**前端按 lineKey 查本地文案**，避免服务端发多语言文本） |
| `player.presence` | `{ seat, online }` | 断线/重连 |
| `chat.message` | `{ seat, text, kind }` | 聊天（已过滤） |
| `err` | `{ code, msg, ref? }` | 见 §6.3 |
| `pong` | `{ serverTime }` | 心跳 |

> `dealer.say` 只下发 `lineKey`（如 `deal.flop`）+ 参数，文案与语音由前端按「性格 × 语言」解析 → 服务端不必为多语言重复广播。

### 5.4 重连时序

```
C: ping 超时 45s → 客户端进入重连（不立即判定弃牌，倒计时继续由服务端走）
C: 重连 → auth → table.sync{ sinceSeq: lastSeq }
S: 若 (当前seq - sinceSeq) ≤ 200 且未跨手 → 补发差量 events
S: 否则 → 回全量 table.state 快照（含 hand 当前阶段与 remaining deadline）
C: 动画队列进入"跳播"模式，直接对齐最后一帧，再恢复实时
```
服务端在玩家离线期间**照常推进**，由其行动时走超时逻辑（FR-GAME-11/15）。

---

## 6. REST 接口

### 6.1 清单（PRD §10.1 补齐后）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/guest` | 游客登录，返回 `{ token, refreshToken, user }` |
| POST | `/api/auth/refresh` | 刷新 token |
| POST | `/api/auth/login` | 邮箱/手机 + 验证码 |
| POST | `/api/auth/oauth/:provider` | Google/Apple/微信（按地区开关） |
| POST | `/api/auth/bind` | 游客转正（数据迁移） |
| DELETE | `/api/account` | 注销（冷静期 30 天） |
| GET | `/api/user/profile` | 用户信息 |
| PATCH | `/api/user/profile` | 昵称/头像（首次登录必填昵称） |
| GET | `/api/settings` / `PUT` | 用户设置 |
| GET | `/api/coins/balance` | 余额（string） |
| GET | `/api/coins/status` | 签到/赠送状态 + 下次可领时间 |
| POST | `/api/coins/checkin` | 签到 5M |
| POST | `/api/coins/daily-gift` | 每日赠送 100M |
| GET | `/api/coins/transactions?from&to&cursor` | 流水（近 90 天，游标分页） |
| GET | `/api/table-levels` | 级别配置 L1~L7 |
| GET | `/api/tables?level=` | 牌桌列表（人数/平均筹码/AI 数） |
| GET | `/api/tables/:id` | 详情 |
| POST | `/api/tables` | 创建私人房（可选密码，返回 6 位房号） |
| POST | `/api/tables/quick-match` | **主入口**：入撮合队列（levelId + buyIn），返回 ticket |
| POST | `/api/tables/quick-match/cancel` | 取消匹配，解冻筹码 |
| POST | `/api/tables/join-by-code` | 私人房凭房号入座 |
| GET | `/api/dealer/personalities` / `/outfits` / `/manifest` | 荷官资源与版本 |
| GET/PUT | `/api/dealer/config` | 荷官配置 |
| GET | `/api/i18n/:locale` | 语言包（带 ETag） |
| GET | `/api/stats/me` | 战绩 |
| GET | `/api/stats/hands?cursor` | 历史牌局（近 100 手） |
| GET | `/api/stats/hands/:handId/replay` | 回放事件流 |
| GET | `/api/leaderboard?period=daily\|weekly\|total&level=` | 排行榜 |

### 6.2 约定

- 成功：`{ data, meta? }`；失败：`{ error: { code, msg, details? } }`。
- 金额字段一律 **string**（`"105000000"`），前端 `Intl.NumberFormat` 做千分位与 1.05B 缩写。
- 幂等：`POST /coins/*`、`/tables/:id/join` 接受 `Idempotency-Key` 头。
- 分页：游标（`?cursor=xxx&limit=20`），不用 offset。
- 鉴权：`Authorization: Bearer <access>`，access 15min / refresh 30d。

### 6.3 错误码

| code | HTTP | 含义 | 前端动作 |
|---|---|---|---|
| `AUTH_REQUIRED` | 401 | 未登录/过期 | 跳登录 |
| `AUTH_GUEST_LIMIT` | 403 | 游客已用完体验局 | 引导注册 |
| `COIN_INSUFFICIENT` | 409 | 余额不足 | 弹窗 + 推荐低级别 |
| `COIN_CAP_REACHED` | 409 | 达上限 9.99B | 提示 |
| `COIN_ALREADY_CLAIMED` | 409 | 今日已领 | 显示"明日再来" |
| `TABLE_FULL` | 409 | 满桌 | 进入等待列表 |
| `TABLE_LEVEL_LOCKED` | 403 | 未达准入门槛 | 推荐可进级别 |
| `TABLE_BUYIN_INVALID` | 400 | 带入越界 | 滑块复位 |
| `GAME_NOT_YOUR_TURN` / `GAME_ILLEGAL_AMOUNT` / `GAME_EXPIRED` | 409 | 对局动作非法 | 静默丢弃 + 刷新快照 |
| `RATE_LIMITED` | 429 | 限流 | 禁用按钮 2s |
| `INTERNAL` | 500 | — | 通用提示 + 上报 |

---

## 7. 数据模型

完整 DDL 见 `db/schema.sql`。要点：

- 金额 `BIGINT`，前端字符串传输；`wallets.version` 乐观锁。
- `coin_claims` 唯一键 `(user_id, biz_date, type)` 保证日频幂等；`biz_date` 由服务端按用户时区计算，存 `DATE`。
- `hands` 一手一行 + `hand_events` 事件流；`hand_players.hole_cards` 加密列（仅本人查询时解密）。
- 所有时间 `timestamptz`，UTC。
- 索引：`coin_transactions(user_id, created_at desc)`、`hand_events(hand_id, seq)`、`hands(table_id, hand_no)`、`users(is_guest, created_at)`。

---

## 8. 关键时序

### 8.1 匹配入座（ADR-004：系统匹配）

匹配取代「自由进桌」，大厅主入口是「快速开局」；玩家不选桌子，只选级别与带入。

```
① 入队
REST POST /tables/quick-match { levelId, buyIn }
 → 校验：级别门槛 ≤ 余额、buyIn ∈ [minBuyIn, maxBuyIn(L)]
 → 冻结筹码（wallet.hold，幂等键 match:{userId}:{ticket}）→ 返回 ticket + wsTicket
 → 撮合器入队：ZADD match:{levelId} score=now member={userId:buyIn:ticket}
 → 客户端跳转 /table/pending，等 WS 分配

② 撮合（单实例持 Redis 锁，500ms 一轮）
for level in levels:
  players = ZRANGEBYSCORE match:{level} -inf now      // FIFO
  while players.length >= 2:
     取最早 2 人 → 同桌（带入可不同，现金桌无要求）
     RoomManager.createTable(level) → 分配座位 → 出队 → 冻结转 holdings
     广播 table.state 给两人；若 10s 内没有新人，AI 补位至 2~4 人开局

③ 超时兜底（关键）
 等待 > MATCH_AI_FILL_MS（默认 8000）→ 立即开桌 + AI 补位（PRD「随时开局不用等位」）
 等待 > MATCH_TIMEOUT_MS（默认 180000）→ 出队、解冻、回 err{ MATCH_TIMEOUT }

④ 私人房（P1）走旁路
POST /tables { password? } → 6 位 room_code
POST /tables/join-by-code { code, password, buyIn } → 直接进桌，不经撮合
```
竞态处理：**座位只由 RoomActor 分配**，撮合器只负责「把人配到一起」；两人同时被撮合或玩家取消时，以 Actor 的 `JOIN` 结果为准，失败方退回队首并解冻。

消息补充：`table.pending`（已入队，含前面等待人数）、`match.found`（含 tableId 与 wsTicket）、`match.cancelled`。

### 8.2 一次行动

```
WS game.action{actionId}
 → 网关校验：连接已 auth、tableId 匹配、房间存在
 → Actor.enqueue → 引擎 reduce(state, cmd)
    ├─ 非法 → events=[err{code}]（不落库，仅回发送者）
    └─ 合法 → events[action.taken, deadline.cancelled, ...]
 → 广播：对每个座位 view(state, seat) → 各自的 game.action_done / action_required
 → 异步队列：hand_events 批量落库（每 200ms 或 50 条 flush）
 → 若进入 SETTLE：排队结算（写 hands/hand_players/wallets），完成后 game.settle
```

### 8.3 每日福利

```
GET /coins/status → { giftClaimed, checkinClaimed, streak, nextResetAt, resetAt 按用户时区 }
POST /coins/daily-gift（幂等键 daily-gift:{userId}:{bizDate}）
 → INSERT coin_claims 唯一键冲突 → COIN_ALREADY_CLAIMED
 → wallet.credit(100M, cap=9.99B)
 → 写流水 → 返回 { balance, amount }（前端飘字）
```

---

## 9. 并发、一致性与持久化

| 关注点 | 方案 |
|---|---|
| 房间内并发 | RoomActor 命令队列串行；Actor 内无 `await` 跨状态修改 |
| 跨房间 | 无共享可变状态；Actor 注册表只在创建/销毁时加锁 |
| 钱包 | 乐观锁（version）+ 重试 3 次；冲突返回 `RETRY_LATER` |
| 事件落库 | 内存事件缓冲 → 批量 INSERT，失败重试 + 死信告警；**引擎不阻塞等 DB** |
| 结算可靠性 | 结算写库与 `hand.settled` 事件在同一事务；失败则房间进入 `DRAINING` 并告警，不静默丢钱 |
| 定时器 | 进程内 `setTimeout` + Redis ZSET 兜底（实例重启后按 deadline 重建） |
| 多实例 | `room→instance` 存 Redis；新连接按房间路由（LB 支持时）或 sticky cookie |
| 幂等 | C→S 全部带 `actionId`；REST 写接口带 `Idempotency-Key`（Redis 存 24h） |

---

## 10. 容量与性能（1000 并发前提下）

| 指标 | 估算 | 说明 |
|---|---|---|
| 房间数 | ~165 | 6 人满桌假设；实际按 3.5 人/桌 ≈ 285 间 |
| 每手事件 | ~40 条 | 广播放大 6× → 240 msg/手 |
| 手牌时长 | ~45s | 含 20s 思考 |
| 下行消息 | ~1.5k msg/s | 单 Node 进程（WS 广播）余量充足 |
| 单实例连接 | 2000~2500 | 1000 并发用 1 实例即可；起步 2 实例 |
| 行动处理 p99 | 目标 <20ms | 引擎纯内存 <5ms + 投影序列化 <5ms |
| AI 决策 | <50ms | worker 池 2~4 线程，equity 抽样 2k 次 |
| DB | 手牌事件约 40 行/手；1 万手/天 ≈ 40 万行/天 | 按月分区或 90 天后归档 |

压测门槛（M2 验收）：300 房间 / 1000 连接并发跑 30 分钟，事件零丢失、`Σ 筹码守恒` 全通过、p99 行动延迟 <50ms。

---

## 11. 测试策略

1. **引擎夹具（回归库，≥300 手）**：每手一个 JSON。
```jsonc
{ "id":"POT-001", "button":2,
  "players":[{"seat":0,"stack":1000},{"seat":1,"stack":3000},{"seat":2,"stack":5000}],
  "deck":["As","Ks","Qh","Jd","Ts","9c","8h", "..."],   // 固定牌堆，确定性
  "actions":["raise 1000 allin","call","call"],
  "expect": { "pots":[3000,4000,2000], "awards":[{"seat":0,"amount":3000}],
              "finalStacks":[…], "conserved":true } }
```
2. **属性测试（fast-check）**：随机动作序列下 —
   - 筹码守恒：`Σ finalStacks === Σ initialStacks`
   - 底池守恒：`Σ pots === Σ contribution`
   - 单方弃牌必结算；全 all-in 无剩余行动者时不出现 `action_required`
   - 任意时刻 `betToCall ≥ 所有 bet`
3. **回放一致性**：把 `hand_events` 重新喂给引擎，必须复现同一终态（事件溯源正确性）。
4. **视角投影测试**：断言序列化结果中不含他人底牌、不含 `deck`。
5. **端到端**：Playwright 跑 AC-01 ~ AC-12 核心用例。
6. **故障注入**：Actor 崩溃、Redis 短暂不可用、DB 超时 → 房间可恢复或安全终止。

---

## 12. M1 任务拆解（3 周，3 人）

| # | 任务 | 人 | 估时 | DoD |
|---|---|---|---|---|
| 1 | monorepo 骨架 + CI + lint/test/构建流水线 | 后端 | 1d | `pnpm build/test` 全绿 |
| 2 | `db/schema.sql` 评审并落地迁移 | 后端 | 1d | 本地一键起库 |
| 3 | `packages/engine` 类型 + evaluator（7选5） | 后端 | 2d | 牌力用例 ≥200 条 |
| 4 | betting + sidepot + hand 状态机 | 后端 | 4d | 夹具 ≥100 手通过 + 属性测试 |
| 5 | auth（游客/账密/JWT/刷新）+ 转正合并 | 后端 | 3d | 接口联调通过 |
| 6 | wallet + 日领 + 连签 + 流水 + 上限 | 后端 | 4d | AC-01/02 通过，并发 100 请求幂等 |
| 7 | table-levels/tables 列表/门槛校验/带入冻结 | 后端 | 3d | AC-03/04 通过 |
| 8 | 前端骨架：路由、鉴权、i18n、钱包顶栏 | 前端 | 3d | 首屏 <2.5s（本地阈值） |
| 9 | 大厅页：级别卡片、签到/赠送卡片、飞字动效 | 前端 | 4d | 对应 PRD §8.2.1 |
| 10 | 带入弹窗 + 滑块 + 余额校验 | 前端 | 2d | PRD §8.2.2 |
| 11 | 契约层 `packages/protocol`（WS/REST 类型 + zod） | 后端 | 2d | 前后端共享编译通过 |
| 12 | 可观测性：日志/指标/OTel 骨架 | 后端 | 1d | 能看到请求链路 |
| 13 | M1 验收：AC-01~04 端到端 | 全员 | 2d | 用例自动化 |

> 关键路径：#3 → #4（引擎必须最先动，前端 #8/#9 可并行）。M2 开工前引擎夹具库必须成型。

---

## 13. 待确认（不阻塞 M1）

| # | 事项 | 状态 |
|---|---|---|
| 1 | short all-in 不重开加注权 | ✅ ADR-002 已确认（已按此实现） |
| 2 | 真人撮合形态 | ✅ ADR-004 系统匹配（见 §8.1，已改写入座流程） |
| 3 | 荷官首期形象 | ✅ ADR-003 Spine/序列帧 |
| 4 | 语音：预生成 vs 实时 TTS | ⏳ 待定（M4 前必须定；默认按预生成推进） |
| 5 | 部署区域与登录渠道（国内/海外） | ⏳ 待定（影响 auth 与合规开关） |
| 6 | 游客"试用 1 局"判定口径（FR-ACC-01 与 §3 权限表冲突） | ⏳ 待产品澄清 |
