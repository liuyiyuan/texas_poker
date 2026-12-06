# WSL2 接真实 PostgreSQL + Redis（本机无 Docker）

> **当前状态（2026-12-06）**：进度暂停，待下周末继续。已完成排查与方案，实际安装未完成（`wsl --update` 下载太慢）。
> 阻塞点与下次的 9 步操作清单见 [TODO.md](../TODO.md) 顶部「WSL2 环境修复」。
>
> 目标：在 Windows 上用 WSL2 起真实的 PG 16 / Redis 7，跑通 `db:migrate → db:check → 服务接真库`。
> 所有命令都可复制；脚本 `scripts/wsl-bootstrap.sh` 是同样的步骤自动化版（未在本机验证，环境无 WSL）。

---

## 0. 前置

- Windows 10 2004+ 或 Windows 11
- 管理员 PowerShell（仅第一次装 WSL 用）
- 端口 5432 / 6379 没有被本机其他程序占用（装过 Postgres 的话先确认）

```powershell
# 检查端口占用
Get-NetTCPConnection -LocalPort 5432,6379 -ErrorAction SilentlyContinue | Select-Object LocalPort,OwningProcess
```

---

## 1. 安装 WSL2 + Ubuntu

```powershell
wsl --install -d Ubuntu
```

装完重启，首次启动会要求设置 Linux 用户名/密码。之后随时用 `wsl` 进入。

### 1.1 C 盘空间紧张时，把发行版装到 D 盘

WSL2 的磁盘是 `ext4.vhdx`，**默认放在 C 盘**（`C:\Users\<你>\AppData\Local\wsl\`），会随使用增长且旧版本不会自动收缩。
如果 C 盘只剩十几 GB，建议直接装到 D 盘：

**路线 A（推荐，需要较新的 Store 版 WSL）**

```powershell
wsl --update       # 老版 inbox WSL（Win11 21H2 自带 10.0.22000）不支持下面的参数
wsl --install -d Ubuntu-24.04 --location D:\wsl\ubuntu
```

**路线 B（不升级 WSL 时的通用办法：导出再导入）**

```powershell
wsl --export Ubuntu-24.04 D:\wsl\ubuntu.tar
wsl --unregister Ubuntu-24.04
wsl --import Ubuntu-24.04 D:\wsl\ubuntu D:\wsl\ubuntu.tar --version 2
# 导入后默认用户是 root，按需在 /etc/wsl.conf 里设 [user] default=xxx
```

**路线 C（已经装在 C 盘、事后迁移，需要 WSL 2.3+）**

```powershell
wsl --shutdown
wsl --manage Ubuntu-24.04 --move D:\wsl\ubuntu
```

### 1.2 顺手把 swap 也挪到 D 盘

默认 swap 文件在 C 盘，大小按 `.wslconfig` 的 `swap=` 算（4GB 就是 4GB 文件）：

```ini
# C:\Users\<你>\.wslconfig
[wsl2]
memory=4GB
swap=4GB
swapFile=D:\\wsl\\swap.vhdx
localhostforwarding=true
```

### 1.3 防"只涨不缩"：开启 sparse

WSL 2.3+ 支持稀疏磁盘，删除文件后空间能还给宿主机：

```powershell
wsl --manage Ubuntu-24.04 --set-sparse true
```

### 1.4 空间估算（本项目的实际占用）

| 内容 | 大约 |
|---|---|
| Ubuntu 24.04 基础 rootfs | 1.5 ~ 2 GB |
| postgresql + redis-server | 300 ~ 400 MB |
| PG 数据（本地开发量级） | 100 MB ~ 1 GB |
| swap（按下文配置） | 4 GB |
| 合计 | **6 ~ 8 GB**，之后增长很慢 |

> 本项目推荐「DB 在 WSL、应用在 Windows（D 盘仓库）」，所以 WSL 里不需要装 Node/依赖，
> 也不会把 `node_modules` 塞进 C 盘。

---

## 2. 在 Ubuntu 里装 PG 与 Redis

```bash
sudo apt update
sudo apt install -y postgresql postgresql-contrib redis-server

sudo service postgresql start
sudo service redis-server start
```

### 2.1 建库建用户

```bash
sudo -u postgres psql <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'poker') THEN
    CREATE ROLE poker LOGIN PASSWORD 'poker';
  END IF;
END $$;
SQL

# 数据库已存在时 createdb 会报错，忽略即可
sudo -u postgres createdb -O poker poker
```

### 2.2 允许本机密码登录

Ubuntu 的 PG 默认 `peer` 认证，Windows 侧连不上。改两处：

```bash
# 监听 localhost
sudo sed -i "s/^#\?listen_addresses.*/listen_addresses = '127.0.0.1'/" /etc/postgresql/*/main/postgresql.conf

# 127.0.0.1 用 scram-sha-256
sudo sed -i -E "s|^(host\s+all\s+all\s+127\.0\.0\.1/32).*|\1 scram-sha-256|" /etc/postgresql/*/main/pg_hba.conf

sudo service postgresql restart
```

验证：

```bash
PGPASSWORD=poker psql -h 127.0.0.1 -U poker -d poker -c "select version();"
```

### 2.3 Redis 只监听本机

```bash
sudo sed -i 's/^#\?bind .*/bind 127.0.0.1 ::1/' /etc/redis/redis.conf
sudo sed -i 's/^#\?protected-mode .*/protected-mode yes/' /etc/redis/redis.conf
sudo service redis-server restart

redis-cli ping   # → PONG
```

> 想加密码就取消 `requirepass` 注释，并在 Windows 侧设 `REDIS_PASSWORD`。

---

## 3. 从 Windows 连过去

WSL2 对**本地回环**有自动端口转发，Windows 的 `127.0.0.1:5432` 通常直接可用：

```powershell
Test-NetConnection -ComputerName 127.0.0.1 -Port 5432
Test-NetConnection -ComputerName 127.0.0.1 -Port 6379
```

如果 `TcpTestSucceeded` 是 False（少数环境 / 开了「镜像网络」才反向）：

```bash
# 在 WSL 里拿 IP
wsl hostname -I
# 例如 172.24.123.4，则 Windows 侧用 172.24.123.4:5432
```

并把 PG 的 `listen_addresses` 改成 `'*'`、`pg_hba.conf` 增加对应网段（仅本地开发环境这样做）。
或在 `.wslconfig` 里关掉镜像网络：`[wsl2]` 段不要写 `networkingMode=mirrored`。

---

## 4. 配置项目

复制模板并填连接串：

```powershell
Copy-Item .env.example .env
```

`.env` 示例（WSL2 默认值就能用）：

```dotenv
STORE_DRIVER=pg
DATABASE_URL=postgres://poker:poker@127.0.0.1:5432/poker
DATABASE_SSL=0
PG_POOL_MAX=5

QUEUE_DRIVER=redis
REDIS_URL=redis://127.0.0.1:6379
SNAPSHOT_DRIVER=redis

JWT_SECRET=dev-change-me
```

> `npm run dev` / `db:migrate` / `db:check` 已经带 `--env-file-if-exists=.env`，无需手工 export。

然后：

```powershell
npm run db:migrate    # 建表 + 种子 + 记录 0001_init
npm run db:check      # 结构 / 种子 / 唯一键 / 负数 / Redis 命令
npm run dev           # 会打印 store: pg, queue: redis, snapshot: redis
```

打开 `http://localhost:8080`，走一遍登录 → 领币 → 快速匹配 → 进桌。

---

## 5. 接上后必跑的验证（对应已知风险）

| # | 验证 | 做法 | 期望 |
|---|---|---|---|
| 1 | 迁移幂等 | `npm run db:migrate` 连跑两次 | 不报错，`schema_migrations` 仍 1 行 |
| 2 | 领取并发 | 同一 token 并发 10 次 `POST /api/coins/daily-gift` | 1 个 200，9 个 409 |
| 3 | 钱包行锁 | 并发 hold/cashout | `Σbalance+held` 不变，无负数 |
| 4 | 重启续局 | 进桌 → Ctrl+C → `npm run dev` → 重连 | `table.state` 带回在局手牌 |
| 5 | Redis 断开 | `sudo service redis-server stop` | 服务报错可读，不静默丢单 |
| 6 | 手牌落库 | 打 10 手后查表 | `hands=10`，`hand_events` 每手 > 20 |

核对 SQL 见 `docs/real-db-setup.md` 第 5 节。

---

## 6. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| `password authentication failed` | `pg_hba.conf` 还是 `peer`，按 2.2 改成 scram 并重启 |
| `connection refused`（Windows 侧） | WSL 里服务没起（`sudo service postgresql status`），或 5432 被 Windows 本机 PG 占用 |
| `TcpTestSucceeded: False` | 用 `wsl hostname -I` 的 IP，或检查 `.wslconfig` 的 mirrored 网络 |
| `NOAUTH Authentication required` | Redis 设了 `requirepass`，需要 `REDIS_PASSWORD` |
| `too many clients` | 空闲连接堆积，`PG_POOL_MAX` 调小；WSL 里 `SELECT count(*) FROM pg_stat_activity` 看连接数 |
| 服务起了但牌桌丢 | `SNAPSHOT_DRIVER` 没设为 redis，或连的是不同 Redis DB |
