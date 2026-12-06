# TODO / 待决策

> 维护约定：这里只放**尚未排期**的事项。已完成的进 README「当前状态」，正在做的进当次会话计划。
> 一条待办被确认要做时，先移到「进行中」并写清验收口径，做完再删。

---

## 📌 待办（下周末继续）

### 1. WSL2 环境修复 + PostgreSQL/Redis 安装（阻塞真库验证）

**状态**：⏸ 暂停 —— 2026-12-06 用户决定，今晚 `wsl --update` 下载太慢，下周末再继续。

**已排查结论（下次别重复查）**

- WSL2 平台本身正常：`LxssManager` / `vmcompute` / `HvHost` 均为 Running，`C:\Users\69076\.wslconfig` 已有 `[wsl2]` 配置
- `Ubuntu-24.04` 已注册（Version=2），但发行版目录 `C:\Users\69076\AppData\Local\wsl\{a1a51fd4-901f-4bc1-8dc9-cd8a6e04ab74}` 里**只剩 `shortcut.ico`，`ext4.vhdx` 丢失** → 进不去，且无数据可救
- C 盘只剩 **13.3 GB**；系统自带的 inbox WSL 是 `10.0.22000.1281`（Win11 21H2），**不支持** `--location` / `--move` / `--set-sparse`
- DSH 沙箱里执行 `wsl.exe` 一律「拒绝访问」（`Get-AppxPackage` 也被拒），**必须在用户自己的 PowerShell 里操作**

**下周末按顺序做**

1. `wsl --version`：有版本号说明已是 Store 版；只弹帮助则需升级
2. `wsl --update`（下载慢就改用 GitHub 的 `wsl.2.x.x.x64.msi` 离线安装）
3. `wsl --shutdown` → `wsl --unregister Ubuntu-24.04`（磁盘已丢，注销无损失）
4. 装到 D 盘：`wsl --install -d Ubuntu-24.04 --location D:\wsl\ubuntu`
   - 老版本 WSL 兜底：正常装 → `wsl --export` → `--unregister` → `--import` 到 D 盘
5. `.wslconfig` 把交换文件挪走：`swapFile=D:\\wsl\\swap.vhdx`（否则 4 GB 仍在 C 盘）
6. 开稀疏：`wsl --manage Ubuntu-24.04 --set-sparse true`
7. 进 WSL：`bash scripts/wsl-bootstrap.sh`
8. 回 Windows：`Copy-Item .env.example .env` → `npm run db:migrate` → `npm run db:check` → `npm run dev`
9. 跑 `docs/db-wsl2.md` 第 5 节的 6 项验证，把 `db:check` 输出贴回来

**验收**：`db:check` 全绿；服务启动日志显示 `store: pg, queue: redis, snapshot: redis`；6 项验证通过。

**备选**：WSL 仍装不上就走云托管（Neon + Upstash），代码不用改，只换 `.env`，同样能完成验收。

**参考**：[docs/db-wsl2.md](docs/db-wsl2.md)（含空间估算与三条安装路线）、[docs/real-db-setup.md](docs/real-db-setup.md)

---

## ✅ M2 深度（已完成 2026-12-06）

| 项 | 说明 |
|---|---|
| 增量重连（seq 补帧） | 环形缓冲 + 跨手牌回退快照 + 私密事件隔离；客户端按 `lastSeq` 重连 |
| 聊天 | 敏感词/联系方式打码 `***` + 每人 2 秒限流 + 全桌广播 + 快捷短语/表情 + 本地屏蔽 |
| AI 风格化 | 五风格参数 + 三档难度；只读 `view()`；模拟对局验证入池率/加注率 |

---

## 其他欠账（未排期）

- 鉴权仅游客：邮箱/验证码、OAuth、refresh token、注销
- `table.leave` 未实现：真人离线会占座，需 AI 接替/超时离座
- 荷官：接服务端配置、语音包、立绘资源（Spine/序列帧）
- 前端：移动端断点打磨、荷官页真正保存、构建产物（当前依赖运行时擦除类型）
- 底牌明文 JSONB → pgcrypto 加密；速率限制；审计日志落库
- 聊天未落库（`chat_messages` 表已建）、举报功能未做、屏蔽仅本地
- 真库验证：阻塞于上面的 WSL2 环境任务
