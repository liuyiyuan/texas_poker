#!/usr/bin/env bash
# 在 WSL2 Ubuntu 里一键装好 PG + Redis 并建库建用户。
# 用法：bash scripts/wsl-bootstrap.sh
# 注意：这是给本地开发用的宽松配置（密码 poker、只监听 127.0.0.1）。
set -euo pipefail

if [[ "$(id -u)" -eq 0 ]]; then
  echo "请不要用 root 跑；脚本内部会用 sudo。"
  exit 1
fi

echo "==> 安装 PostgreSQL 与 Redis"
sudo apt update -y
sudo apt install -y postgresql postgresql-contrib redis-server

echo "==> 启动服务"
sudo service postgresql start
sudo service redis-server start

echo "==> 创建角色与数据库"
sudo -u postgres psql <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'poker') THEN
    CREATE ROLE poker LOGIN PASSWORD 'poker';
  END IF;
END $$;
SQL

if ! sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname = 'poker'" | grep -q 1; then
  sudo -u postgres createdb -O poker poker
fi

echo "==> 允许 Windows 侧密码登录"
sudo sed -i "s/^#\?listen_addresses.*/listen_addresses = '127.0.0.1'/" /etc/postgresql/*/main/postgresql.conf
sudo sed -i -E "s|^(host\s+all\s+all\s+127\.0\.0\.1/32).*|\1 scram-sha-256|" /etc/postgresql/*/main/pg_hba.conf
sudo service postgresql restart

echo "==> 限制 Redis 只监听本机"
sudo sed -i 's/^#\?bind .*/bind 127.0.0.1 ::1/' /etc/redis/redis.conf
sudo sed -i 's/^#\?protected-mode .*/protected-mode yes/' /etc/redis/redis.conf
sudo service redis-server restart

echo
echo "==> 自检"
PGPASSWORD=poker psql -h 127.0.0.1 -U poker -d poker -c "select 'pg ok' as status;" || true
redis-cli ping || true

cat <<'EOF'

完成。回到 Windows（PowerShell）：

  Copy-Item .env.example .env
  npm run db:migrate
  npm run db:check
  npm run dev

如果 Windows 侧连不上 127.0.0.1:5432，用 `wsl hostname -I` 拿 WSL IP 再试。
EOF
