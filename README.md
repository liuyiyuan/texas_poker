# 德州扑克 Online（网页版 · 用户端）

纯网页德州扑克（No-Limit Hold'em）的用户端工程。产品需求见 `PRD/poker.md`，
技术决策见 `docs/tech-design.md`（ADR-001 ~ ADR-004），详细设计见 `docs/detail-design.md`。

## 当前状态

| 项 | 状态 |
|---|---|
| 架构选型 | ✅ 方案 A：TypeScript 一体化单体（ADR-001） |
| 容量前提 | 500~1000 峰值在线，架构上限按 5000 设计 |
| 详细设计 | ✅ 引擎规格 / 协议契约 / 库表 / M1 拆解 |
| 数据库 DDL | ✅ `db/schema.sql`（幂等）+ `db/seed.sql` + `db/migrate.ts` |
| 引擎核心 | ✅ 牌力 / 洗牌 / 下注轮 / 边池 / 状态机 / 视角投影 |
| 协议层 | ✅ `@poker/protocol`（zod 校验 + 信封 + REST/WS 类型） |
| 后端服务 | ✅ M1 骨架：auth / wallet / 撮合 / RoomActor / WS 网关 |
| 持久化 | ✅ Postgres 适配器（事务 + 行锁）+ Redis 撮合队列；内存实现同接口可切换 |
| 房间快照 | ✅ 每次状态变化落快照，重启自动恢复并续局（Redis / 内存两种存储） |
| M2 深度 | ✅ 增量重连 seq 补帧 / 聊天（过滤+限流+屏蔽+落库+举报）/ AI 五风格三难度 |
| 前端 | ✅ 骨架：登录 / 大厅 / 牌桌 / 荷官设置（零构建，原生 TS 模块） |
| 端到端 | ✅ 游客→领币→匹配→进桌→行动（真实 WS + jsdom UI 全链路） |

**测试：97 项**，`npm test` 全绿（连续 4 轮无 flake），`npm run typecheck` 无错。

## 目录

```
apps/
  server/          后端：Fastify REST + ws 网关 + RoomActor + 撮合器
    src/store.ts     存储端口 + 内存实现
    src/storePg.ts   Postgres 实现（事务 / 行锁 / 事件溯源落库）
    src/queue.ts     撮合队列端口 + 内存 / Redis 实现
    src/snapshot.ts  房间快照（重启续局）
  web/             前端：原生 TS 模块，服务端按需擦除类型（零构建）
    src/views/       登录 / 大厅 / 牌桌 / 荷官
    src/ws.ts        WS 客户端（重连 + 自动回桌）
packages/
  engine/          牌局引擎：零 IO 纯函数，事件溯源
  protocol/        前后端共享契约：WS 信封 / 事件 / REST schema（zod）
  domain/          金币显示、业务日/日切计算（纯函数）
db/                schema.sql / seed.sql / migrate.ts
docs/              技术设计概要、详细设计
scripts/           冒烟脚本
docker-compose.yml 本地 PG + Redis
PRD/               需求说明书
```

## 运行

本仓库 **零构建步骤**：Node 22.6+ 的类型擦除直接跑 `.ts`。

```bash
npm run dev          # 起服务（默认 8080，WS 在 /ws；默认内存存储）
npm run smoke        # 另开终端，对运行中的服务跑核心链路

# 真库（无 Docker：WSL2 方案见 docs/db-wsl2.md）
# npm run db:migrate   # 建表 + 种子（可重复执行）
# npm run db:check     # 连接自检：结构 / 种子 / 唯一键 / 负数 / Redis
npm test             # 全部测试（engine + server + web）
npm run typecheck    # tsc 类型检查
```

### 切到 Postgres / Redis

本机没有 Docker，**推荐 WSL2 装真库**：完整步骤见 **[docs/db-wsl2.md](docs/db-wsl2.md)**。
也有云托管与 Windows 原生安装两条备选（[docs/real-db-setup.md](docs/real-db-setup.md)）。

```powershell
wsl --install -d Ubuntu        # 首次
# 在 WSL 里：bash scripts/wsl-bootstrap.sh，或按文档手动装
Copy-Item .env.example .env    # 填连接串
npm run db:migrate             # 建表 + 种子 + 记录 0001_init
npm run db:check               # 结构/种子/唯一键/负数/Redis 命令
npm run dev                    # 自动读取 .env
```

`dev` / `db:migrate` / `db:check` / `smoke` 都带 `--env-file-if-exists=.env`，不用手工 export。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `STORE_DRIVER` | `memory` | `memory` \| `pg` |
| `DATABASE_URL` | `postgres://poker:poker@127.0.0.1:5432/poker` | PG 连接串 |
| `DATABASE_SSL` | `0` | 云 PG 设 `1`（TLS） |
| `PG_POOL_MAX` | `5` | 连接池上限，云实例别设大 |
| `QUEUE_DRIVER` | `memory` | `memory` \| `redis` |
| `REDIS_URL` | `redis://127.0.0.1:6379` | 云 Redis 用 `rediss://` |
| `REDIS_PASSWORD` | 空 | URL 里带密码时可不填 |
| `SNAPSHOT_DRIVER` | 跟随 `QUEUE_DRIVER` | 房间快照存储 |
| `JWT_SECRET` | `dev-only-secret-change-me` | **上线必须改** |
| `MATCH_AI_FILL_MS` | `8000` | 单人等待多久补 AI 开局 |
| `TABLE_ACTION_TIMEOUT_MS` | `20000` | 行动倒计时 |
| `CHAT_RATE_LIMIT_MS` | `2000` | 聊天限流（PRD FR-SOC-05） |
| `COIN_CAP` | `9990000000` | 金币上限 9.99B |

### 持久化验证边界（重要）

- **SQL 正确性**用 `pg-mem` 在进程内验证（建表、钱包事务、唯一键幂等、手牌三表落库）
- **队列语义**用 `ioredis-mock` 验证，并与内存实现做行为对照测试
- **未被验证**：真实 PG 的行锁隔离与并发压测、Redis 网络故障与主从切换
  —— 按 `docs/db-wsl2.md` 第 5 节的清单补一轮再上预发

## 持久化设计要点

| 关注点 | 做法 |
|---|---|
| 钱包并发 | 事务内 `SELECT ... FOR UPDATE` 锁行 → 改值 → `UPDATE`，版本号自增 |
| 日频领取幂等 | `coin_claims(user_id, biz_date, type)` 唯一键；冲突码 `23505` 视为"已领取" |
| 幂等键 | `idempotency_keys` 表，`INSERT ... ON CONFLICT DO NOTHING`（先写先赢） |
| 手牌落库 | 一手 = `hands` 1 行 + `hand_players` N 行 + `hand_events` 事件流，单事务写入 |
| 撮合队列 | Redis：`match:q:{level}` ZSET（score=入队时间）+ `match:levels` SET + `match:u:{user}` 反查 |
| 服务降级 | 落库失败只告警不阻塞牌桌（`onHandDone` 内 catch），牌桌进度优先 |

## 后端已实现（M1）

| 能力 | 说明 |
|---|---|
| 游客登录 | JWT（HS256，15min）；`POST /api/auth/guest` |
| 每日福利 | 赠送 100M / 签到 5M + 连签（7/30 天奖励）；按用户时区 00:00 日切；唯一键幂等 |
| 金币账务 | 余额/冻结/流水；上限截断；单次原子读改写 |
| 撮合 | 同级别两人成桌；等待 `aiFillMs` 后配 AI；超时取消退款；单人也能开局 |
| 对局 | RoomActor 串行处理；引擎权威；视角投影；AI 行动 + 超时自动 Check/Fold |
| 实时 | `/ws`：auth / table.join / game.action / table.sync / ping |
| 审计基础 | 手牌事件流可重放；金币全量流水 |

## 前端（apps/web）

零构建：浏览器请求 `.ts` 时由服务端用 `node:module.stripTypeScriptTypes` 擦除类型后下发。
起服务后直接打开 `http://localhost:8080` 即可。

| 页面 | 路由 | 内容 |
|---|---|---|
| 登录 | `#/login` | 游客一键进入、昵称输入 |
| 大厅 | `#/lobby` | 余额、每日赠送 / 签到、L1~L7 级别卡片、带入滑块、匹配等待 |
| 牌桌 | `#/table/:id` | 六人座位（本人固定在底部）、公共牌、底池、底牌投影、倒计时、弃/过/跟/加（含加注滑块）/全下、结算横幅、手牌日志 |
| 荷官 | `#/settings/dealer` | 性格/服装选择与预览（占位，未接服务端配置） |

技术要点：

- 视图层是**框架无关的原生 TS**（`src/dom.ts` 的小 `el()` 构建器 + 每个页面一个 `render*` 函数）。
  本环境的沙箱禁止子进程，Vite/esbuild 无法启动，React 也无法落成构建产物；
  权衡后选择零构建路线，把「能跑通真链路」放在「框架形态」之前（见 ADR-005）。
- `src/ws.ts`：鉴权、断线重连（指数退避）、重连后自动回桌；事件按 type 分发，页面自己订阅/退订。
- `src/router.ts`：hash 路由，`navigate()` 在同路径时主动触发一次 `hashchange`。
- 底牌只经 `game.deal`（仅本人）与 `table.state`（已投影）到达浏览器。

## 已知欠账

> 未排期事项与待决策（含已冻结的 M2 深度）统一记录在 [TODO.md](TODO.md)。

- 鉴权只有游客：邮箱/验证码、OAuth、refresh token、注销未实现
- 战绩、排行榜、私人房、成就未实现
- 聊天：已落库（`chat_messages`）与举报记录（`chat_reports`），但**没有运营管理端**；举报只记录不自动处置
- 屏蔽是客户端本地偏好（按隐私设计，不上报服务端），换设备不继承
- AI 已有五风格/三档难度，但尚未开放「玩家自选 AI 风格/数量」（PRD FR-AI-08）
- 底牌以明文 JSONB 存储，上线前需 pgcrypto 加密；速率限制与审计日志未接
- 前端：只做了骨架，荷官建议接服务端配置、移动端断点待打磨、无构建产物（当前依赖运行时擦除类型）
- 真人同桌时，一方离线会占住座位（未实现 table.leave 与 AI 接替）

## 引擎约定（不可妥协）

1. **零 IO**：`packages/engine` 不得 import 数据库/网络/时钟/随机数；时间与 RNG 由调用方注入。
2. **纯函数**：`applyCommand(state, cmd) -> { state, events }`，不修改入参。
3. **事件溯源**：每个状态迁移产出事件，手牌可由事件流完整重放（回放/审计/重连的基础）。
4. **单写者**：一个房间的所有命令串行进入同一个 Actor。
5. **视角投影**：底牌只能经 `view(state, viewerSeat)` 出口，`deck` 永不出包；AI 走同一个 `view()`。

## 规则口径

| 规则 | 口径 | 依据 |
|---|---|---|
| short all-in | 不足额全下提高跟注额，但**不重开**已行动者的加注权 | ADR-002 |
| 边池 Zero-chip | 零头给按钮左手第一个赢家（顺时针逐个发） | 主流口径 |
| 只剩一人 | 立即结算，不发剩余公共牌 | PRD FR-GAME-14 |
| 超时 | 可过牌则过牌，否则弃牌 | PRD FR-GAME-11 |
| 短码大盲 | `betToCall` 取名义大盲（M1 简化，M2 前复核） | detail-design §3 |
