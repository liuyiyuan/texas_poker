# 没有 Docker，怎么接真实 PostgreSQL / Redis

> 背景：本机没有 Docker，之前用 `pg-mem` / `ioredis-mock` 验证了 SQL 与队列的**语义**，
> 但没有验证**行锁隔离级别、并发冲突、真实网络故障、重启续局**这几件事。
> 这份文档给三条可选路径 + 接上之后的验证清单。

---

## 1. 先说结论

| 路径 | 安装成本 | 真实性 | 适合 |
|---|---|---|---|
| **C. 云托管（推荐先做）** | 最低，零安装 | 高（多一跳网络） | 今天就想跑通 |
| B. WSL2 装 PG/Redis | 中（一条 `wsl --install`） | 最高（本地进程） | 长期开发环境 |
| A. Windows 原生安装包 | 中（两个安装程序） | 高 | 不想用 WSL |

推荐顺序：**先用 C 把链路跑通（30 分钟），再按需升级到 B**。

> 已定：2026-12-06 用户选择 **路径 B（WSL2）**，具体步骤见 [db-wsl2.md](db-wsl2.md)。
三条路径对代码是同一套：只需要环境变量，不区分本地还是云。

---

## 2. 路径 C：云托管（零安装）

### 2.1 选服务

| 组件 | 免费/低价选项 | 连接串形态 |
|---|---|---|
| PostgreSQL | Neon、Supabase、阿里云 RDS PG | `postgres://user:pass@host/db?sslmode=require` |
| Redis | Upstash、Redis Cloud、阿里云 Tair | `rediss://default:pass@host:6379`（注意是 `rediss`，带 TLS） |

> Neon 的免费实例有冷启动（首次连接慢几秒），做并发测试前先热身一次。
> Upstash 免费额度按请求计费，适合开发，不适合压测。

### 2.2 接入步骤

```bash
# 1) 写本地 .env（已在 .gitignore 里，不会进仓库）
DATABASE_URL=postgres://...
DATABASE_SSL=1
REDIS_URL=rediss://...
REDIS_TLS=1

# 2) 建表 + 灌种子（可重复执行）
npm run db:migrate

# 3) 连接自检（会检查表、种子、Redis、并发唯一键）
npm run db:check

# 4) 用真库起服务
STORE_DRIVER=pg QUEUE_DRIVER=redis SNAPSHOT_DRIVER=redis npm run dev
```

### 2.3 云实例的三个坑

1. **连接数**：免费 PG 往往只给 20~25 连接。`pg.Pool` 必须设 `max: 5~10`（见第 4 节待补项）。
2. **TLS**：连接串必须带 `sslmode=require`，否则云服务商直接拒绝。
3. **Redis 空闲断开**：Upstash 会断空闲连接，ioredis 需要 `retryStrategy` 自动重连（当前默认行为可用，但要验证）。

---

## 3. 路径 B：WSL2（推荐作为长期环境）

```powershell
# Windows 10 2004+ / 11 自带，不需要 Docker
wsl --install -d Ubuntu
```

Ubuntu 里：

```bash
sudo apt update
sudo apt install -y postgresql redis-server

sudo service postgresql start
sudo service redis-server start

# 建库建用户（密码就用 poker，本地开发）
sudo -u postgres psql -c "CREATE USER poker WITH PASSWORD 'poker';"
sudo -u postgres psql -c "CREATE DATABASE poker OWNER poker;"

# 允许密码登录（默认 md5/scram 即可，若被拒再改 pg_hba.conf）
sudo -u postgres psql -c "ALTER SYSTEM SET listen_addresses = 'localhost';"
sudo service postgresql restart
```

Windows 侧直接连 `127.0.0.1:5432`（WSL2 默认把 localhost 转发进来）：

```bash
DATABASE_URL=postgres://poker:poker@127.0.0.1:5432/poker npm run db:migrate
REDIS_URL=redis://127.0.0.1:6379 npm run db:check
```

---

## 4. 路径 A：Windows 原生安装包

| 组件 | 安装包 | 注意 |
|---|---|---|
| PostgreSQL 16 | EDB 官方 installer | 安装时记住 superuser 密码与端口（5432） |
| Redis | **Memurai**（Redis 7 兼容，装成 Windows 服务）或 tporadowski/redis 的 Windows 移植版 | 官方 Redis 不提供 Windows 版 |

装完后同样用上面的 `DATABASE_URL` / `REDIS_URL`，无需改代码。

---

## 5. 接上之后必须跑的验证清单

按顺序做，每项都对应一个已知风险：

| # | 验证 | 命令/做法 | 期望 |
|---|---|---|---|
| 1 | 迁移幂等 | `npm run db:migrate` 连跑两次 | 第二次不报错，`table_levels` 仍 7 行 |
| 2 | 每日领取并发 | 10 个并发 `POST /api/coins/daily-gift`（同一 token） | 1 个 200、9 个 409 `COIN_ALREADY_CLAIMED` |
| 3 | 钱包行锁 | 并发 50 次 hold/cashout 后查账 | `Σ balance + held` 与操作前一致，无负余额 |
| 4 | 重启续局 | 匹配进桌 → 停服务 → 重启 → 重连 | 收到 `table.state`，手牌与筹码连续 |
| 5 | Redis 队列 | 两客户端同时入队 | 同一 `tableId`；杀掉 Redis 后行为可解释（不静默丢单） |
| 6 | 手牌落库 | 打 10 手后 | `hands` 10 行、`hand_events` 每手 > 20 行、`hand_players` 与人数一致 |
| 7 | 压测 | 300 房间 / 1000 连接 | p99 行动处理 < 50ms，事件零丢失 |

可直接用的核对 SQL：

```sql
-- 2：同一天同一用户不应出现两条 DAILY_GIFT 领取
SELECT user_id, biz_date, type, count(*) FROM coin_claims GROUP BY 1,2,3 HAVING count(*) > 1;

-- 3：余额不为负、冻结不为负
SELECT count(*) FROM wallets WHERE balance < 0 OR held < 0;

-- 6：手牌与事件完整性
SELECT (SELECT count(*) FROM hands)               AS hands,
       (SELECT count(*) FROM hand_events)          AS events,
       (SELECT count(*) FROM hand_players)         AS players;

-- 6b：每手事件数应 > 20
SELECT hand_id, count(*) AS n FROM hand_events GROUP BY 1 HAVING count(*) < 20;
```

---

## 6. 代码侧还需要补的（不依赖真库，随时可做）

| 项 | 现状 | 要补 |
|---|---|---|
| 连接池参数 | `new Pool({ connectionString })` 用默认值（max=10） | 读 `PG_POOL_MAX`，默认 5~10；加 `idleTimeoutMillis`、`statement_timeout` |
| SSL | 无 | `DATABASE_SSL=1` 时 `ssl: { rejectUnauthorized: false }`（云 PG 必需） |
| Redis TLS/密码 | `new Redis(url)` 能吃 `rediss://` | 显式支持 `REDIS_TLS=1` 与 `REDIS_PASSWORD`，并验证重连 |
| 健康检查 | `/api/health` 只返回 uptime | 加 `db`/`redis` 探活（`SELECT 1` / `PING`），失败降级为 degraded |
| 迁移版本化 | 幂等 DDL，无版本表 | 加 `schema_migrations`，避免以后改表靠人肉 |
| 启动容错 | 连不上库直接抛错 | 启动重试 + 明确报错文案（"检查 DATABASE_URL"） |

> 这些改动不影响当前内存模式，也不阻塞 M2 的三项（重连/聊天/AI）。

---

## 7. 需要你决定的事

1. 选哪条路径（C 最快 / B 最像生产 / A 最省心）。
2. 如果选云：把连接串写进本地 `.env`（**不要发在聊天里**），我按它做验证。
3. 要不要我先把第 6 节的五项补上（连接池/SSL/TLS/健康检查/迁移版本化），
   这样你一旦有了真库地址，就能直接跑验证清单，不用再改代码。
