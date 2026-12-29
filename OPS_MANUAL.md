# QuietPulse 部署与运维排障手册（小白 & AI 实施版）

> **适用版本**：QuietPulse Worker `v1.7.0`（D1 Migrations `0001`–`0011`） / Go Agent `v1.7.0`（兼容 `v1.5.x` / `v1.6.x`）
> **适用对象**：零基础运维小白（按步骤复制执行即可） & 接手本项目的 AI Coding Agent（附机器可执行规范、约束红线与验收断言）  
> **文档范围**：覆盖从 0 到 1 部署、节点接入/升级/轮换/卸载、日常发版与备份回滚、12 类高频故障排查与速查命令。  
> **安全声明**：本文档不含任何密码、Token、私钥、真实域名或个人邮箱；首次部署前请先执行 `cp worker/wrangler.example.jsonc worker/wrangler.jsonc` 并按实际环境替换其中的 `<YOUR_DOMAIN>` / `<YOUR_D1_DATABASE_ID>`（`worker/wrangler.jsonc` 已被 `.gitignore` 忽略，切勿提交个人生产配置）。

---

## 阅读导航

| 角色 / 场景 | 建议阅读章节 |
| :--- | :--- |
| **小白首次从零部署** | 第 1 章（1 分钟看懂）→ 第 2 章（按步操作）→ 第 3 章（接入服务器） |
| **日常接入 / 升级 / 改配置** | 第 3 章（接入/升级/云商计费口径）→ 第 4 章（发版与备份） |
| **线上出问题要排查** | 直接跳 **第 5 章（按现象速查）** + **第 6 章（D1/Linux 诊断命令）** |
| **AI Agent 接手开发/运维** | 必读 **1.3 安全红线** + **1.4 AI 执行协议** + **第 4 章标准发版流** + **6.1 API/表结构速查** |

---

## 第一章：系统全景与核心红线

### 1.1 系统架构与数据流

```text
[被监控 Linux VPS (多台，支持国内 + 海外)]
   │  Go 静态只读 Agent (/usr/local/bin/qp-agent)
   │  · 独立低权用户 qpagent + systemd 只读沙箱 (MemoryMax=32M, CPUQuota=5%)
   │  · 零入站监听端口、无 Ping 拨测、无 WebSSH、无自动更新
   │  · 每 60s 发起 1 次 HTTPS POST (关闭 HTTP Keep-Alive，发完即断)
   │  · 断网时内存环形缓存 120 点 (2 小时)，恢复后按请求体积拆批补传
   ▼  HTTPS POST /api/v1/report  (Header: Authorization: Bearer <每机独立Token>)
[Cloudflare Workers + Static Assets]
   ├── 静态前端 (worker/public/* + _headers CSP 安全头) ──► 浏览器管理面板
   ├── 鉴权与 API (worker/src/*.ts) ──► 未登录请求在查 D1 前直接返回 401 (零读消耗)
   ├── 1 分钟 Cron (* * * * *) ──► 仅扫 servers 热表判离线 / 每小时归档 / 每日清理+续费提醒
   ├── Cloudflare D1 (quietpulse-db)
   │     ├── servers        (热快照表：在线状态、CPU/内存/Swap/磁盘、月流量、硬件规格)
   │     ├── metrics_raw    (1m 原始采样，保留 8 天，支撑 24h 图表与实时尾段/回溯重算)
   │     ├── metrics_hourly (1h 聚合归档，保留 180 天，配合实时尾段支撑 7d/30d/90d 图表)
   │     ├── billing_cycle_history (账单周期历史归档，保留 24 期，支撑明细查看与 CSV 导出)
   │     ├── events         (告警与系统事件流，保留 365 天)
   │     └── kv_meta        (告警配置、Cron 游标、单次接入码 SHA-256 哈希)
   └── 告警推送 (notify.ts + smtp.ts) ──► Cloudflare 原生 SEND_EMAIL / 通用直连 SMTP / Resend / Brevo + 企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy / 自定义模板 Webhook 并行推送
```

### 1.2 核心目录与文件清单

| 路径 | 职责说明 |
| :--- | :--- |
| `worker/wrangler.example.jsonc` | Cloudflare Worker 配置模板（复制为被 `.gitignore` 忽略的 `worker/wrangler.jsonc` 使用） |
| `worker/package.json` | 构建、类型检查、迁移、测试、发布脚本（`build:web`、`typecheck`、`dev`、`db:migrate:*`、`test`、`deploy`） |
| `worker/migrations/0001_init.sql` | 初始 5 张核心表与索引（`servers`、`metrics_raw`、`metrics_hourly`、`events`、`kv_meta`） |
| `worker/migrations/0002_reliability.sql` | 抗时钟偏移游标 `last_sample_ts` 与离线发信标记 `offline_notified` |
| `worker/migrations/0003_host_specs.sql` | 主机硬件与运行信息列（`cpu_model`、`virt_type`、`agent_version`、`load_15`） |
| `worker/migrations/0004_optimize_d1_indexes.sql` | 移除 `metrics_raw`/`metrics_hourly` 冗余时间戳二级索引，D1 稳态日写入直降 ~40% |
| `worker/migrations/0005_drop_unused_events_index.sql` | 移除 `events` 表闲置的 `idx_events_srv_ts` 二级索引，消除事件写入额外写放大 |
| `worker/migrations/0006_v130_precision_and_alerts.sql` | 新增单节点进制基准、账单时区、独立流量池开关、`cpu_steal_pct` 与持续资源异常状态位 |
| `worker/migrations/0007_v140_telemetry_mute_and_channels.sql` | 新增 OOM 累计计数、双栈 TCP 计数、多挂载点磁盘、维护静音窗与多通道通知状态 |
| `worker/migrations/0008_v150_billing_and_alerts.sql` | 新增固定 N 天滚动计费周期、自动顺延到期日与持续 TCP 连接异常连击计数 |
| `worker/migrations/0009_report_reliability.sql` | 新增网卡有效计数基线、启动周期样本游标与报告并发修订号 |
| `worker/migrations/0010_v160_governance_and_archive.sql` | 新增节点标签、单节点告警覆盖、`cpu_iowait_pct` / `disk_inode_pct` / `disk_ro_mounts_json` / `temp_c` 列，以及 24 期账单周期归档表 `billing_cycle_history` |
| `worker/migrations/0011_v170_alert_context.sql` | 新增 `servers.resource_alert_state_json`（≤512B 有界 JSON 状态机），为 7 类资源告警恢复通知提供持续时长与峰值追踪（稳态零额外 D1 写） |
| `worker/src/index.ts` | Worker 路由入口、同源 CSRF 防护、`qpro_` 只读令牌 4 路由白名单与节点范围隔离、`Cache-Control: no-store` 安全响应头、`/releases/*` 边缘代理分发与 `scheduled` Cron 入口 |
| `worker/src/governance.ts` | 节点标签规范化、单节点告警阈值覆盖解析与夜间静默窗口（Quiet Hours）跨日区间判定 |
| `worker/src/auth.ts` | HMAC-SHA256 签名 Cookie 鉴权、内存态 IP 登录与 Passkey 挑战限流、生产 fail-closed 保护 |
| `worker/src/passkey.ts` | 零依赖原生 WebAuthn / Passkey 硬件免密注册与登录验签（Web Crypto ES256 / Ed25519、防克隆） |
| `worker/src/ro-tokens.ts` | 可吊销只读 API 令牌（`qpro_` 前缀 0 D1 读快速拦截、可选节点白名单 `allowed_server_ids`、SHA-256 哈希、读取零 D1 写、独立防爆破限流） |
| `worker/src/cf-usage.ts` | 可选 Cloudflare GraphQL 真实 UTC 日 D1/Workers 用量自观测（AES-256-GCM 密文库 + 5 分钟 Isolate 缓存） |
| `worker/src/api.ts` | 管理端 REST API（总览含只读脱敏投影、历史曲线、节点增删改排序/维护静音、Token 轮换、多通道通知、只读令牌与 CF 用量管理） |
| `worker/src/ingest.ts` | Agent 心跳写入、HTTP `Date` 快钟回调兼容、NTP 回拨恢复、启动周期样本去重、碰撞时间戳合并、网卡变更重设基线、流量/资源/OOM/TCP 持续边沿告警与恢复通知 |
| `worker/src/enroll.ts` | 单次自动接入码管理与原子核销（`DELETE ... RETURNING` 用过即作废 + CF 原生地理判别） |
| `worker/src/cron.ts` | 1 分钟乐观锁离线检测与并发恢复闭环、3h 回溯每小时汇总、每周健康周报、每日 09:00（UTC+8）自动续期/续费提醒与主键范围清理 |
| `worker/src/billing.ts` | 自然月与固定 N 天滚动周期计算、开机重启 `boot_id` 续算、换网卡重设基线、单/双向计费与历史增量回溯重算 |
| `worker/src/notify.ts` | 多路并行告警驱动（`cf_email` / 直连 `smtp` / `resend` / `brevo` / 企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy / 自定义模板 Webhook）与 3 套邮件模板 |
| `worker/src/smtp.ts` | 零依赖 `cloudflare:sockets` 直连 SMTP 客户端（仅 `465`/`587`/`2525`、反 SSRF、`AUTH PLAIN`/`LOGIN`、RFC 5321 点填充与 12s 超时） |
| `worker/src/releases.ts` | `/releases/*` 静态资产优先 + 可选版本锁定 GitHub Release 边缘缓存代理（`AGENT_RELEASE_EDGE_PROXY=true`，严格白名单含可选 `linux-armv7` 与 ELF 校验） |
| `worker/src/updates.ts` | 隐私优先的 GitHub 稳定版只读检测（边缘匿名代理、10 分钟 Isolate 内存缓存、防 SSRF 与可禁用开关） |
| `worker/src/installer.ts` | 动态生成纯 POSIX `/bin/sh` 安装脚本（systemd/LXC、OpenRC、OpenWrt procd、FreeBSD rc.d、Fail-Closed ELF + SHA-256 校验） |
| `worker/web/*` | 模块化前端源码（`index.html`、`styles.css`、`types.ts`、`state.ts`、`format.ts`、`csv.ts`、`charts.ts`、`reorder.ts`、`i18n.ts`、`overview.ts`、`events.ts`、`modals.ts`、`manage-nodes.ts`、`manage-notify.ts`、`manage-system.ts`、`app.ts`、`manifest.webmanifest`、`_headers`） |
| `worker/scripts/build-web.mjs` | 使用 esbuild 将 `worker/web/*` 构建并复制到 `worker/public/`（含 PWA 图标生成） |
| `worker/scripts/deploy-lib.mjs` | 零依赖共享部署底座（JSONC 解析、代理感知与 120s 限幅重试拉取、ELF64/SHA-256 原子校验、多测试套件执行与 6 项线上冒烟检测） |
| `worker/scripts/check-version.mjs` | 跨模块版本号一致性校验（`pnpm run check:version`，校验 Worker/Web/Agent/官网/Demo 与可选 `CHANGELOG.md`） |
| `worker/scripts/bump-version.mjs` | 一键跨模块版本号更新脚本（`pnpm run version:bump -- X.Y.Z`） |
| `worker/scripts/setup.mjs` | 本机交互式首装向导（`pnpm run setup`：自动登录、建库、写配置、设 Secret、迁移、校验发布与线上冒烟） |
| `worker/scripts/upgrade.mjs` | 一键跨平台版本升级助手（`pnpm run upgrade`：拉取 Tag、远程 D1 迁移、原子校验二进制、全量测试、发布与自动冒烟） |
| `worker/scripts/predeploy-check.mjs` | `pnpm run deploy` 前置防呆守卫（确保 `database_id` 有效且静态托管模式下 `public/releases/` 资产完整未篡改） |
| `worker/scripts/smoke-check.mjs` | 独立生产 6 项冒烟验收脚本（`pnpm run smoke`，本机与云端工作流复用） |
| `worker/public/releases/` | 同源托管的静态 Agent 二进制（Linux/FreeBSD × `amd64`/`arm64` 与 `SHA256SUMS.txt`，已被 `.gitignore` 忽略） |
| `worker/test/*.test.mjs` | 模块化单测与 `node:sqlite` 集成测试套件（共享 `test/helpers/harness.mjs`，自动按序加载全部迁移 SQL，覆盖可靠性、计费上报、鉴权安全、多通道通知、安装器/部署与 UI 完整性校验） |
| `docs/widgets/quietpulse-scriptable.js` | 官方零依赖 iOS Scriptable 桌面小组件脚本（配合 `qpro_` 只读令牌使用） |
| `docs/widgets/quietpulse-swiftbar.1m.sh` | 官方 macOS SwiftBar 菜单栏监控插件模板（配合 `qpro_` 只读令牌使用） |
| `docs/widgets/homepage-customapi.yaml` | 官方 Homepage Dashboard `customapi` 卡片配置模板（配合节点范围 `qpro_` 只读令牌使用） |
| `agent/cmd/qp-agent/main.go` | Go Agent 主程序（无 Keep-Alive 短连接、HTTP `Date` 零外联校时、停机信号排空补采、`--version`/`--dry-sample` 本地只读自检、多优选 IP 故障切换与 120–180 点内存缓冲） |
| `agent/internal/collector/collector.go` | Linux/FreeBSD 只读采集器（sysfs 虚拟网卡过滤、嵌套 cgroup 核数/内存配额、ZFS 同池去重、`CPU Steal / IO Wait %`、Inode / 只读挂载 `ROFS`、可选硬件温度、OOM Kill、双栈 TCP 与多挂载点磁盘） |
| `agent/deploy/qp-agent.service` | 参考 systemd 最小权限沙箱服务单元文件 |
| `.github/workflows/ci.yml` | PR / Push 全栈自动化 CI（Worker/Web `typecheck` + `test`、Linux/FreeBSD Go 交叉编译与 `test -race`、Website 构建） |
| `.github/workflows/build-agent.yml` | GitHub Actions 自动校验、交叉编译 4 平台（及可选 `linux-armv7`）静态二进制并随 `v*` Tag 发布 GitHub Release |
| `.github/workflows/deploy-cloudflare.yml` | 手动触发的云端零本机环境部署/升级工作流（Fork 后配置 Cloudflare Secrets 即可在网页一键迁移、测试并发布） |

### 1.3 核心安全与业务红线（绝对不可违背）

1. **零反向控制**：Agent 永远是纯只读、单向出站上报进程，**禁止**加入 WebSSH、远程命令执行、远程配置拉取或自动更新。
2. **零入站端口与零主动探测**：Agent **不得**监听任何 TCP/UDP 端口，**不得**执行 ICMP/TCP Ping 拨测，**不得**外连第三方 IP 地理查询接口（保护代理/敏感节点 IP 纯净度）。
3. **零默认口令公网暴露**：`workers_dev` 保持 `false`；公网域名下若未设置 `ADMIN_PASSWORD` Secret，登录接口自动 fail-closed 返回 `503`，`quietpulse-dev-admin` 仅限本机 `127.0.0.1` / `localhost` 调试生效。
4. **单机隔离与最小权限**：每台 VPS 独立 Token（D1 仅存 SHA-256 哈希）；单次接入码用过即焚且绝不落盘；VPS 上以无登录账号 `qpagent` 运行，`/etc/quietpulse/agent.env` 权限为 `0640 root:qpagent`。
5. **保护 Cloudflare D1 免费配额**：未鉴权的 `/api/*` 请求在触达 D1 前即返回 `401`；1 分钟 Cron 仅全扫 `servers` 小热表。

### 1.4 AI Coding Agent 实施协议（给未来接手的 AI）

当 AI 接手维护、排障或迭代本仓库时，必须严格遵守以下执行规则：

- **禁止凭记忆改代码或猜测线上状态**：改动前先读相关源码；排查线上问题先用只读 `wrangler d1 execute --remote --command "SELECT ..."` 与 `curl` / `ssh` 实测取证。
- **严禁输出或写入明文凭据**：不得在聊天记录、脚本文件、Markdown 文档或 Git 提交中打印或硬编码 `ADMIN_PASSWORD`、`SESSION_SECRET`、各节点 Bearer Token、API Key 或 SSH 私钥；设置 Secret 一律让用户在自己终端执行 `npx wrangler secret put ...`。
- **发版硬顺序（不可颠倒）**：
  1. 若改了 Go 代码：`go vet ./...` → `go test -v ./...` → 交叉编译 `amd64` + `arm64` → 重新生成无 BOM UTF-8 的 `worker/public/releases/SHA256SUMS.txt`。
  2. 前端与 Worker：`pnpm run build:web` → `pnpm run typecheck` → `pnpm test`（全绿通过）。
  3. 若新增了 D1 迁移 SQL：**必须先** `pnpm run db:migrate:remote`（再 `db:migrate:local`），**后** `pnpm run deploy`。
  4. 部署后必须做线上实测（首页 `200` + CSP/_headers、`/api/v1/auth/check`、`/api/v1/overview` 未登录 `401`、`/install-agent.sh` 与 `/releases/SHA256SUMS.txt`、D1 只读检查心跳入库）。
- **修改 systemd 服务重启规范**：更新 `/usr/local/bin/qp-agent` 或 `/etc/quietpulse/agent.env` 后，必须执行 `systemctl restart qp-agent.service`（不要只跑 `systemctl enable --now`，它在服务已运行时不会重启）。
- **Windows PowerShell 5.1 避坑**：本机默认终端是 Windows PowerShell 5.1，**不支持 `&&` / `||`**，需用 `;` 并判断 `$LASTEXITCODE`；向 Linux `ssh bash -s` 管道传输脚本时注意避免 PowerShell UTF-8 BOM；写入 `SHA256SUMS.txt` 或 `.sh` 脚本务必用无 BOM UTF-8 与 LF 换行（`\n`）。
- **涉及前端 HTML/CSS/JS 改动**：修改交互、弹窗、响应式布局或样式前先检索并遵循 Modern Web Guidance，保持零布局抖动（CLS=0）与严格 `script-src 'self'` CSP（勿在 `index.html` 写内联 `<script>`）。

---

## 第二章：从 0 到 1 完整部署指南

### 2.1 环境前置准备

| 依赖项 | 最低要求 | 检查命令（Windows PowerShell） |
| :--- | :--- | :--- |
| **Node.js** | `>= 22.13`（推荐 `24.x`，原生免标志支持 `node:sqlite` 单测） | `node -v` |
| **pnpm** | `>= 9.x` | `pnpm -v` |
| **Cloudflare 账号** | 免费套餐即可，且至少有 1 个托管在 CF DNS 的域名 | 浏览器可登录 `dash.cloudflare.com` |
| **Go 工具链**（可选） | `>= 1.23`（仅本地编译 Agent 需要；也可改用 GitHub Actions） | `go version` |

安装 Worker 依赖（在项目 `worker` 目录执行）：

```powershell
Set-Location "<PROJECT_DIR>\worker"
pnpm install
```

### 2.2 （可选）本地预览与体验

想先在自己电脑上看效果，不需要登录 Cloudflare，执行 4 步即可：

```powershell
Set-Location "<PROJECT_DIR>\worker"
pnpm test
pnpm run db:migrate:local
pnpm run dev
```

另开一个 PowerShell 窗口可注入 6 台 90 天演示数据：

```powershell
Set-Location "<PROJECT_DIR>\worker"
pnpm run seed:local
```

浏览器打开 `http://127.0.0.1:8788`，本地调试默认口令为 `quietpulse-dev-admin`（仅本机生效，公网自动禁用）。

### 2.3 登录 Cloudflare 并创建/迁移生产 D1 数据库

1. **授权 Wrangler 登录 Cloudflare**（会弹出浏览器点击允许）：

```powershell
Set-Location "<PROJECT_DIR>\worker"
npx wrangler login
npx wrangler whoami
```

> **预期结果**：`whoami` 输出你的 Cloudflare 账号邮箱和 Account ID。

2. **创建生产 D1 数据库**（如果是首次部署新环境；如果复展现有环境且 `worker/wrangler.jsonc` 已有 `database_id`，跳过本步直接执行第 3 步迁移）：

```powershell
Set-Location "<PROJECT_DIR>\worker"
npx wrangler d1 create quietpulse-db --location apac
```

> 将终端输出的 `database_id` 填入 `worker/wrangler.jsonc` 的 `d1_databases[0].database_id`。

3. **对远程与本地 D1 执行全部表结构迁移**（当前包含 `0001_init.sql`–`0011_v170_alert_context.sql` 共 11 份）：

```powershell
Set-Location "<PROJECT_DIR>\worker"
$env:WRANGLER_HIDE_BANNER = "true"
pnpm run db:migrate:remote
pnpm run db:migrate:local
```

> **预期结果**：11 份迁移均已应用。升级已有库时，Wrangler 只执行新增的迁移。

### 2.4 配置域名、变量与生产 Secret

1. **从模板生成并核对 `worker/wrangler.jsonc`**（`Copy-Item wrangler.example.jsonc wrangler.jsonc`）：
   - `workers_dev`: 必须为 `false`（关闭默认 `*.workers.dev` 暴露）。
   - `routes[0].pattern`: 填你的监控面板自定义子域名（如 `pulse.example.com`，`custom_domain: true`，Cloudflare 会自动签发 HTTPS 证书并创建 DNS 记录）。
   - `vars.ALERT_EMAIL_PROVIDER`: 推荐 `cf_email`（或 `resend` / `brevo` / `console` / `none`）。
   - `vars.ALERT_EMAIL_FROM`: 发件邮箱（如 `pulse@example.com`，域名需已在同账号 CF 启用 Email Routing，或在 Resend/Brevo 完成验证）。
   - `vars.UPDATE_CHECK_ENABLED` / `vars.UPDATE_CHECK_REPO`（可选）：控制面板「检查 GitHub 新版本」与周报附带版本提醒；设为 `"false"` 可彻底关闭所有上游版本查询（内网/高隐私场景）；二次开发 Fork 仓库可将 `UPDATE_CHECK_REPO` 设为 `"<owner>/<repo>"`。
   - `vars.AGENT_RELEASE_BASE_URL`（可选）：留空则由本 Worker `/releases/` 同源托管二进制；取消注释可改为直连官方 GitHub Release 下载。
   - `send_email`: `[{ "name": "SEND_EMAIL" }]`（使用 `cf_email` 时保留；若 CF 账号未开启 Email Routing 且仅用企微 / Telegram / Resend，删除此块即可）。

2. **设置生产管理员强密码（密码盲输，不经聊天或配置文件）**：

```powershell
Set-Location "<PROJECT_DIR>\worker"
npx wrangler secret put ADMIN_PASSWORD
```

3. **设置 256-bit 随机 `SESSION_SECRET`（用于签发 Cookie，避免直接依赖管理员密码签名）**：

```powershell
Set-Location "<PROJECT_DIR>\worker"
$secret = node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
$secret | npx wrangler secret put SESSION_SECRET
Remove-Variable secret
```

4. **核验 Secret 已写入**：

```powershell
Set-Location "<PROJECT_DIR>\worker"
npx wrangler secret list
```

> **预期结果**：列表中包含 `ADMIN_PASSWORD` 和 `SESSION_SECRET`。
>
> **网页端等价方式**：`ADMIN_PASSWORD` 与 `SESSION_SECRET` 同样可以在 Cloudflare Dashboard（`Workers & Pages` → `quietpulse` → `Settings` → `Variables and Secrets` → `Add` → 选 **Secret**）中直接添加，无需命令行（首次部署完 Worker 后即可在网页端维护所有 Secret）。

### 2.5 配置邮件告警通道（二选一）

#### 方案 A：Cloudflare 原生 `cf_email`（免费、零第三方依赖，推荐）

- **前提**：发件域名（例如 `example.com`）已在同账号 Cloudflare 开启 **Email Routing（电子邮件路由）**。
- **与 `cloud-mail` 等自建 Worker 邮箱共存说明**：完全不冲突，**不需要**在 `cloud-mail` 后台新建 `pulse@example.com` 账号，也不会改动 Catch-all 路由规则。
- **唯一硬性要求**：Cloudflare 免费版 `send_email` 只允许发往「已验证的外部目标地址」（不能直接发给发件域名自身后缀邮箱）。
- **操作步骤**：
  1. 登录 Cloudflare 控制台 → 选中发件域名（如 `example.com`）→ **电子邮件 → 电子邮件路由 → 目标地址（Destination addresses）**。
  2. 点击 **添加目标地址** → 填你的常用外部邮箱（如 QQ 邮箱 / Gmail / 163，QQ 邮箱可配合微信提醒实现秒级推送）→ 去收件箱点验证链接，确认后台变为 **已验证（Verified）**。
  3. Worker 部署上线并登录面板后 → 进入 **「设置 → 通知」** → 邮件发送方式选 `Cloudflare Email`，发件地址填 `pulse@example.com`，收件地址填刚才验证通过的外部邮箱 → 点击右侧 **保存** → 点击 **发送测试**。

#### 方案 B：Resend / Brevo HTTP API（可发往任意收件箱，含同域邮箱）

1. 上传 API Key 到 Cloudflare Secret（以下两种方式任选其一）：
   - **网页端（免命令行）**：登录 Cloudflare Dashboard → **Workers & Pages** → `quietpulse` → **Settings** → **Variables and Secrets** → **Add** → 类型选 **Secret** → 添加 `RESEND_API_KEY`（或 `BREVO_API_KEY`）并保存部署。
   - **CLI 命令行**：

```powershell
Set-Location "<PROJECT_DIR>\worker"
npx wrangler secret put RESEND_API_KEY
# 若使用 Brevo 则改为: npx wrangler secret put BREVO_API_KEY
```

2. 在面板 **「设置 → 通知」** 将邮件发送方式切换为 `Resend`（或 `Brevo`），填写已验证的发件地址与任意收件地址，点击 **保存** → **发送测试**。

#### 方案 C（可与邮件并行或独立使用）：7 路 IM / Webhook 通道（企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy）

全部 7 路 IM / Webhook 通道均支持 **面板加密直配** 与 **Cloudflare Secret** 双轨兼容（面板填入后优先使用；点「清除面板凭证」可一键回退到 Cloudflare Secret），以下三种方式任选其一：

1. **方式 1：直接在 QuietPulse 面板配置（免命令、即改即测，推荐）**
   1. 登录监控面板 → 进入 **「设置」** → 切换到 **「通知」** 子标签。
   2. 按需勾选对应通道并展开凭证折叠面板填入：
      - **企业微信**：官方 Webhook 地址（`https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...`）。
      - **Telegram**：`@BotFather` 申请的 Bot Token、目标 Chat ID（数字 ID / `-100...` 群组 ID / `@频道名`），以及可选公网 HTTPS 反代基址（变更自定义反代基址时需同次填写 Bot Token，防止旧 Token 被重定向外带）。
      - **Bark (iOS 强提醒)**：推送基址（如 `https://api.day.app/<your_key>` 或自建 HTTPS Bark 地址，自动发送 `timeSensitive` 级别提醒）。
      - **飞书 / Lark**：自定义机器人 Webhook 地址，及可选的 **签名校验 Secret**（自动计算 HMAC-SHA256 签名）。
      - **钉钉**：自定义机器人 Webhook 地址，及可选的 **加签 Secret（`SEC...`）**（自动附加 `timestamp` 与 HMAC-SHA256 `sign`）。
      - **Discord**：频道 Webhook 地址（`https://discord.com/api/webhooks/...`）。
      - **Ntfy**：订阅主题 URL（如 `https://ntfy.sh/<topic>` 或自建 HTTPS 地址）及可选访问令牌（Bearer Token，JSON UTF-8 安全发送）。
   3. 点击右侧 **保存** → **发送测试** 即可并行验证全部已启用通道。
   > **安全说明**：全部 7 路通道凭证均由 Worker 基于 `SESSION_SECRET`（未配时回退 `ADMIN_PASSWORD`）派生的 **AES-256-GCM** 密钥加密后存入 D1，接口**只写不回显**（仅展示尾号掩码与来源标记）；后端强制校验域名/协议白名单、拦截私网/环回 SSRF 地址、禁止重定向跟随，并将环境变量 `TG_BOT_TOKEN` 与面板自定义反代基址严格隔离。建议务必按 2.4 节配置固定的 `SESSION_SECRET`，日后修改 `ADMIN_PASSWORD` 也不会导致面板密文失效。

2. **方式 2：Cloudflare 网页控制台配置 Secret（免命令 / 免 `npx`）**
   1. 登录 `https://dash.cloudflare.com/` → 左侧进入 **Workers & Pages** → 点击 `quietpulse`。
   2. 切到 **Settings（设置）** → **Variables and Secrets（变量和机密）** → 点击 **Add（添加）**。
   3. 类型选 **Secret（机密）**，按需添加以下条目并点击 **Deploy / Save**：
      - 企业微信：`WECOM_WEBHOOK_URL`
      - Telegram：`TG_BOT_TOKEN`、`TG_CHAT_ID`、`TG_API_BASE`（可选反代基址，选 Text 即可，留空默认直连 `https://api.telegram.org`）
      - Bark：`BARK_WEBHOOK_URL`
      - 飞书 / Lark：`FEISHU_WEBHOOK_URL`、`FEISHU_SIGN_SECRET`（可选加签密钥）
      - 钉钉：`DINGTALK_WEBHOOK_URL`、`DINGTALK_SIGN_SECRET`（可选加签密钥）
      - Discord：`DISCORD_WEBHOOK_URL`
      - Ntfy：`NTFY_TOPIC_URL`、`NTFY_TOKEN`（可选 Bearer 访问令牌）

3. **方式 3：CLI 命令行（适合自动化/批量脚本）**

```powershell
Set-Location "<PROJECT_DIR>\worker"
# 按需执行以下对应通道命令（粘贴值后回车）
npx wrangler secret put WECOM_WEBHOOK_URL
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_CHAT_ID
# 其他可选通道：BARK_WEBHOOK_URL / FEISHU_WEBHOOK_URL / FEISHU_SIGN_SECRET
# DINGTALK_WEBHOOK_URL / DINGTALK_SIGN_SECRET / DISCORD_WEBHOOK_URL / NTFY_TOPIC_URL / NTFY_TOKEN
```

配置完成后在面板 **「设置 → 通知」** 勾选对应通道（若无需邮件可将邮件发送方式选为「不使用邮件」），点击 **保存** → **发送测试** 即可一次验证全部已启用通道。

### 2.6 准备或构建 4 平台只读 Agent 二进制（同源托管）

QuietPulse 默认通过你的 Worker 同源托管 **4 平台静态二进制（`linux/freebsd` × `amd64/arm64`）**（`https://<YOUR_DOMAIN>/releases/`），国内与海外主机安装均更快速稳定（也可在 `wrangler.jsonc` 配置 `AGENT_RELEASE_BASE_URL` 直连官方 Release）。以下三种方式任选其一：

#### 方式 0（最简推荐，免安装 Go）：一键拉取并校验官方预编译二进制

- **全自动（推荐，同时完成构建、全量测试与部署）**：
```powershell
Set-Location "<PROJECT_DIR>\worker"
pnpm run upgrade -- --skip-git
```
- **或仅手工拉取至 `worker/public/releases/` 并核验哈希**：
```powershell
$outDir = "<PROJECT_DIR>\worker\public\releases"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$base = "https://github.com/yfladgit/QuietPulse/releases/latest/download"
foreach ($f in @("qp-agent-linux-amd64","qp-agent-linux-arm64","qp-agent-freebsd-amd64","qp-agent-freebsd-arm64","SHA256SUMS.txt")) {
  curl.exe -fsSL "$base/$f" -o "$outDir\$f"
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
Get-Content "$outDir\SHA256SUMS.txt"
```
> 若仅需 Linux 两平台，可只下载 `qp-agent-linux-amd64`、`qp-agent-linux-arm64` 与 `SHA256SUMS.txt`；在 Linux/macOS 终端校验部分文件时执行 `(cd public/releases && sha256sum -c --ignore-missing SHA256SUMS.txt)`。

#### 方式 1：本机 Go 交叉编译（推荐，30 秒完成）

```powershell
$ErrorActionPreference = "Continue"
Set-Location "<PROJECT_DIR>\agent"
$env:CGO_ENABLED = "0"
go vet ./...
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
go test -v ./...
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$outDir = "<PROJECT_DIR>\worker\public\releases"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$targets = @(
  @{ os = "linux";   arch = "amd64" },
  @{ os = "linux";   arch = "arm64" },
  @{ os = "freebsd"; arch = "amd64" },
  @{ os = "freebsd"; arch = "arm64" }
)
$lines = @()
foreach ($t in $targets) {
  $env:GOOS = $t.os; $env:GOARCH = $t.arch
  $name = "qp-agent-$($t.os)-$($t.arch)"
  go build -trimpath -ldflags="-s -w" -o "$outDir\$name" ./cmd/qp-agent
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  $h = (Get-FileHash "$outDir\$name" -Algorithm SHA256).Hash.ToLower()
  $lines += "$h  $name"
}
# 生成无 BOM、LF 换行的 SHA256SUMS.txt
[System.IO.File]::WriteAllText("$outDir\SHA256SUMS.txt", (($lines -join "`n") + "`n"), (New-Object System.Text.UTF8Encoding($false)))
Get-Content "$outDir\SHA256SUMS.txt"
```

#### 方式 2：使用 GitHub Actions 构建（本机未装 Go 时）

1. 将仓库推送到私有或公开 GitHub 仓库，手动触发 `.github/workflows/build-agent.yml`（或打 `v*` 标签）。
2. 下载构建产物中的 4 平台二进制（`qp-agent-linux-*`、`qp-agent-freebsd-*`）与 `SHA256SUMS.txt`，放入 `<PROJECT_DIR>\worker\public\releases\`。

### 2.7 发布上线与 6 项强制验收

1. **构建、静态类型检查、运行单测并部署**：

```powershell
$ErrorActionPreference = "Continue"
Set-Location "<PROJECT_DIR>\worker"
$env:WRANGLER_HIDE_BANNER = "true"
pnpm run build:web
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run typecheck
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm test
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run deploy
```

2. **上线后 6 项强制验收**（将 `pulse.example.com` 替换为你的实际域名）：

```powershell
$domain = "https://pulse.example.com"
Write-Output "1. 首页安全头与 200:"
curl.exe -sSI --max-time 25 "$domain/" | Select-String -Pattern "HTTP/|x-frame-options|x-content-type-options|content-security-policy|referrer-policy"
Write-Output "2. 鉴权检查 (应返回 password_configured:true):"
curl.exe -sS --max-time 25 "$domain/api/v1/auth/check"
Write-Output "`n3. 未登录拦截 (均必须返回 401):"
curl.exe -sS -o NUL -w "overview HTTP %{http_code}`n" --max-time 25 "$domain/api/v1/overview"
curl.exe -sS -o NUL -w "update-check HTTP %{http_code}`n" --max-time 25 "$domain/api/v1/system/update-check"
Write-Output "4. 安装脚本可达且含重启与校验:"
curl.exe -fsSL --max-time 25 "$domain/install-agent.sh" | Select-String -Pattern "systemctl restart qp-agent.service|SHA256SUMS.txt"
Write-Output "5. SHA256SUMS.txt:"
curl.exe -fsSL --max-time 25 "$domain/releases/SHA256SUMS.txt"
Write-Output "6. theme-init.js 状态 & Passkey 同源拦截 (无 Origin 必须 403):"
curl.exe -sS -o NUL -w "theme-init.js HTTP %{http_code}`n" --max-time 25 "$domain/theme-init.js"
curl.exe -sS -X POST -o NUL -w "passkey(no-origin) HTTP %{http_code}`n" --max-time 25 "$domain/api/v1/auth/passkey/login-options"
```

| 验收项 | 合格标准 |
| :--- | :--- |
| `GET /` | `HTTP 200`，响应头包含 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy` |
| `GET /api/v1/auth/check` | `password_configured: true` 且 `default_dev_password: false` |
| `GET /api/v1/overview` / `/api/v1/system/update-check`（无 Cookie） | 必须返回 `HTTP 401`（零 D1 读） |
| `GET /install-agent.sh` | `HTTP 200`，包含 `systemctl restart qp-agent.service` 与 `SHA256SUMS.txt` |
| `GET /releases/SHA256SUMS.txt` | `HTTP 200`，列出 4 平台（`linux/freebsd` × `amd64/arm64`）64 位十六进制哈希 |
| `GET /theme-init.js` & `POST /api/v1/auth/passkey/login-options` | 静态脚本 `HTTP 200`；无 `Origin` 的 Passkey 请求返回 `HTTP 403` |
| 浏览器登录面板 + 测试通知 | 密码登录成功，在「设置 → 通知」点击「发送测试」在 10 秒内收到测试推送，在「设置 → 系统」点击「检查更新」返回当前版本号 |

---

## 第三章：Linux 服务器接入、升级、轮换与卸载 SOP

### 3.1 方式一（推荐）：单次自动接入（用过即作废）

最适合快速接入多台 Linux VPS，**零第三方 IP 查询、用完瞬间作废**：

1. 登录面板 → 点击总览工具栏 **`+ 添加节点` →「一键接入命令」**（或进入 **「设置 → 节点」** 顶部的「一键接入新节点」卡片）。
2. （可选）填写「节点名称（可选）」（保存在服务端 D1，不会拼进命令行），选择有效期（默认 30 分钟），点 **「生成接入命令」**。
3. 复制命令粘贴到目标 Linux 服务器 SSH 中运行：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
  --enroll-key "qpe_<单次接入码>"
```

4. **执行机制**：脚本会**先下载并校验 SHA-256 静态二进制**，确认下载成功后再向 `/api/v1/enroll` 原子核销接入码（防止国内机偶发下载超时浪费接入码），Cloudflare 边缘根据 `request.cf` 自动判别国内/海外并设置推荐离线阈值（国内 `12m` / 海外 `3m`），签发该机独立 Token 写入 `/etc/quietpulse/agent.env` 并启动服务。
5. 回到面板点击该卡片右下角 **`⋯` →「编辑节点」**（或点击卡片打开详情弹窗后点「编辑」），按需补充月流量配额、计费方式、每月重置日、到期日、价格与备注。

### 3.2 方式二：手动新建节点接入

1. 面板点击 **`+ 添加节点` →「手动配置」**（或在「设置 → 节点」点击 **`+ 手动添加`**），填好显示名称、地区、月流量计费、续费与备注并保存。
2. 面板会自动弹出居中脚本弹窗并展示带明文独立 Token 的一键安装命令（明文仅展示一次），复制到目标 VPS 执行即可。

#### `install-agent.sh` 支持的全部参数

| 参数 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--enroll-key <key>` | 单次自动接入码（与 `--token` 二选一） | 空 |
| `--token <token>` | 节点独立永久 Token（与 `--enroll-key` 二选一） | 空 |
| `--endpoint <url>` | 心跳上报接口 URL | `https://<当前域名>/api/v1/report` |
| `--enroll-url <url>` | 自动接入接口 URL | `https://<当前域名>/api/v1/enroll` |
| `--name <name>` | 覆盖自动注册时的节点显示名 | 优先用服务端预设名或 `hostname` |
| `--interval <dur>` | 采样与上报周期（最低 `30s`） | `60s` |
| `--buffer-points <n>` | 断网内存环形缓冲点数（`10`–`180`） | `120`（60s 下约 2 小时） |
| `--iface <csv>` | 手动指定采集网卡（逗号分隔），留空自动过滤虚拟接口 | 空（自动） |
| `--disk-path <path>` | 监控磁盘挂载点 | `/` |
| `--resolve-ip <csv>` | 优选 Cloudflare 边缘 IP（逗号分隔，自动 DNS 回退） | 空 |
| `--cf-access-id <id>` | Cloudflare Access Service Token Client ID（需配合 `--cf-access-secret`） | 空 |
| `--cf-access-secret <sec>` | Cloudflare Access Service Token Client Secret | 空 |
| `--ip-family <mode>` | 出站网络协议栈偏好：`auto` / `v4` / `v6` | `auto` |
| `--cgroup-cpu` | 启用容器 cgroup v2/v1 CPU 真实配额统计（`--no-cgroup-cpu` 可关闭） | 关闭 |
| `--release-base <url>` | 自定义二进制下载基址 | `https://<当前域名>/releases` |
| `--binary <path>` | 使用本机已有二进制路径（离线安装，强制校验 ELF 架构） | 空 |
| `--skip-checksum` | 显式跳过 SHA-256 校验（默认 Fail-Closed 强校验，仅应急使用） | 关闭 |
| `--upgrade-only` | 原地无感升级二进制与服务配置（systemd/OpenRC/procd/rc.d）；不传覆写参数时保持 `/etc/quietpulse/agent.env` 原封不动，叠加 `--interval 120s` 等显式参数时保留 `QP_TOKEN`/`QP_ENDPOINT` 等全部原配置仅原子覆写指定项 | 关闭 |
| `--uninstall` | 彻底卸载服务、二进制与配置目录 | 关闭 |

### 3.3 已有节点无感原地升级 Agent（不更换 Token，通用一条命令）

升级到 `v1.7.0` 时，**先执行远程 D1 迁移 `0011`**（`pnpm run db:migrate:remote`），再部署 Worker 并完成冒烟验收，最后按需升级 Agent（已有 `v1.5.x` / `v1.6.x` Agent 100% 兼容；升级至 `v1.7.0` 后心跳将自动把实际 `QP_INTERVAL` 同步回面板 D1 预算与 `3×` 离线阈值护栏，且支持 `--upgrade-only --interval 120s` 无损调参）。静态托管时，请确认 `worker/public/releases/` 中的二进制和校验清单来自本次构建或同一版本的 Release。

在已接入的 `amd64` 或 `arm64` 主机执行以下命令。安装器会校验 ELF 与 SHA-256，沿用 `/etc/quietpulse/agent.env` 中的 Token、优选 IP 和挂载点配置。流量累计保存在 D1。

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --upgrade-only
```

> **验收标准**：输出 `Verified binary SHA-256`、`--upgrade-only mode: preserved existing /etc/quietpulse/agent.env untouched.` 且服务为 `Active: active (running)`；1 分钟内面板详情弹窗可见最新版本与硬件信息。

### 3.4 安全轮换单机 Token

若某台机器的永久 Token 曾在聊天框或日志中明文露出，按以下 3 步收口：

1. 面板 → 点击对应节点卡片右下角 **`⋯` →「安装 / 升级命令」**（或进入 **「设置 → 节点」** 点击 **「安装 / 升级」**）打开居中脚本弹窗 → 点击 **「轮换 Token」**（旧 Token 立即失效）。
2. 点击 **「复制安装命令」**。
3. 在对应 VPS 上粘贴执行该命令——新版 `install-agent.sh` 会自动更新 `/etc/quietpulse/agent.env` 并执行 `systemctl restart qp-agent.service`。
4. 1 分钟后在 VPS 执行 `sudo journalctl -u qp-agent -n 10 --no-pager` 确认无 `HTTP 403`，且面板心跳秒数正常刷新。

### 3.5 主机端环境变量配置（`/etc/quietpulse/agent.env`）

> **重要提醒**：Agent 为纯单向只读进程。在 Web 面板修改「上报间隔」或「指定主网卡」**不会**远程下发到主机；需手动编辑 `/etc/quietpulse/agent.env`（或重跑部署脚本）并重启服务生效。

| 环境变量 | 对应 CLI Flag | 说明 | 默认值 |
| :--- | :--- | :--- | :--- |
| `QP_ENDPOINT` | `--endpoint` | Worker 上报地址 | 必填 |
| `QP_TOKEN` | `--token` | 该机独立 Bearer Token | 必填 |
| `QP_INTERVAL` | `--interval` | 采样间隔（如 `60s`，最小 `30s`） | `60s` |
| `QP_BUFFER_POINTS` | `--buffer-points` | 断网内存缓存点数（`10`–`180`） | `120` |
| `QP_IFACE` | `--iface` | 显式指定物理网卡（如 `eth0`），留空自动过滤网桥/TUN/虚拟网卡 | 空 |
| `QP_DISK_PATH` | `--disk-path` | 监控磁盘挂载点 | `/` |
| `QP_RESOLVE_IP` | `--resolve-ip` | 国内机指定优选 Cloudflare 边缘 IP（支持逗号分隔多 IP 故障切换与默认 DNS 回退，保留完整 HTTPS SNI 校验） | 空 |
| `QP_CF_ACCESS_CLIENT_ID` | `--cf-access-id` | Cloudflare Access Service Token Client ID | 空 |
| `QP_CF_ACCESS_CLIENT_SECRET` | `--cf-access-secret` | Cloudflare Access Service Token Client Secret | 空 |
| `QP_IP_FAMILY` | `--ip-family` | 出站 IP 协议栈锁定（`auto` / `v4` / `v6`） | `auto` |
| `QP_CGROUP_CPU` | `--cgroup-cpu` | 设为 `1` 时优先按容器 cgroup v2/v1 配额口径统计 CPU% | `0` |

修改后生效命令：

```bash
sudo nano /etc/quietpulse/agent.env
sudo systemctl restart qp-agent.service
```

### 3.6 国内服务器特别优化

1. **离线告警阈值**：自动接入识别为 `CN` 时默认设为 **`12 分钟`（720s）**，配合 Agent 120 点内存缓存，可无感扛过晚高峰跨境抖动并自动补传（不误报离线、不丢历史曲线）。
2. **直连优选 Cloudflare IP**：若某台国内机默认解析到的 CF IP 丢包严重，在 `/etc/quietpulse/agent.env` 追加一行 `QP_RESOLVE_IP=<优选CF_IP>` 后 `sudo systemctl restart qp-agent.service` 即可。
3. **备用子域名兜底**：若个别省份机房 DNS 拦截纯数字 `.xyz` 域名，可在 `worker/wrangler.jsonc` 的 `routes` 数组中给**同一个 Worker** 追加第二个自定义域名（如 `qp.example.com`）并部署，仅把受影响国内机的 `QP_ENDPOINT` 改为新域名，无需新建数据库或 Worker。

### 3.7 常见云商月流量计费口径与校准速查

| 云厂商 / 机型 | 推荐计费口径 (`billing_mode`) | 重置日 (`billing_reset_day`) | 说明 |
| :--- | :--- | :--- | :--- |
| **腾讯云轻量（Lighthouse）** | `单向出站 (tx_only)` | **购买日**（如到期日 `2027-06-11` → `11`） | 仅扣公网出方向 TX；同地域内网与公网入方向免费（`eth0` 会略偏保守包含内网 TX） |
| **阿里云 / 华为云轻量** | `单向出站 (tx_only)` 或按套餐页为准 | 购买日或每月 `1` 日（以控制台流量包页为准） | 首次接入后可在面板「校准当前已用流量」抄一次后台数字对齐 |
| **Oracle Cloud ARM 免费机** | `单向出站 (tx_only)` | `1`（配额 `10000 GB`） | 永久免费，到期日留空，价格备注填 `永久免费` |
| **常见海外 KVM（如日本/美国 VPS）** | `双向 (bidirectional)`（部分商家为 `tx_only` 或 `max_dir`） | 账单开通日（如 `18` / `19`） | 以商家控制台流量条口径为准 |

- 首次有效读数建立网卡基线，保留新建时的手动校准值。更换网卡后重新建立基线。新 Agent 上报 `nic_counters_valid: false` 时，Worker 保留网卡名、计数和采样时间，继续记录 CPU、内存等指标。旧 Agent 省略该字段时沿用原有计数逻辑，空读与真实归零可能呈现相同的零值。
- Worker 按当前时间和节点账单时区确定计费周期。上周期补传的增量进入历史曲线，并更新网卡基线。当前账单只累加本周期的增量。
- Agent 默认缓存 120 点，最多 180 点。队列存放在内存中，进程退出会丢失未送达的点，队列满时新采样会挤出最早的点。每次请求最多 256 KiB。Worker 在整批写入成功或识别为重传后返回 `acknowledged`，表示从队首起已处理的样本数。Agent 仅移除确认的前缀，响应丢失或收到 HTTP 409 时保留待发样本。
- Worker 用 `boot_id` 和 `uptime_sec` 识别样本，保留最近 180 个样本的身份和最近 180 个启动周期的游标。同秒不同样本的流量增量合并到一条历史记录。请求确认时，若较早的运行时间缺少接收记录，Worker 返回 HTTP 409，Agent 保留队列。
- 缺少启动标识或有效运行时间时，以采样秒数去重，同秒样本可能合并为一次。新 Agent 会保留这类待确认样本的原始时间戳。旧 Worker 仅在整批接收或明确整批去重时兼容确认。

### 3.8 彻底卸载 Agent

1. 在目标 Linux 主机执行（清理服务、二进制与 `/etc/quietpulse` 目录）：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --uninstall
```

2. 在 Web 面板点击对应节点 **「配置」→「删除节点」**，同步清理该节点在 D1 中的主记录与历史时序数据（`events` 审计记录保留）。

---

## 第四章：日常运维、升级、备份与回滚 SOP

### 4.1 Worker 与前端代码标准发版流

> **防踩坑提示**：改过 `worker/web/*` 后务必用 `pnpm run deploy`（会自动先跑 `build:web` 同步 `worker/public/`），不要直接裸跑 `npx wrangler deploy`。

- **日常跟随上游新版本一键升级（推荐）**：自动拉取最新代码、下载并校验 4 平台 Agent 二进制、执行 D1 增量迁移、运行全量测试并部署 Worker（仅改本地代码时可加 `-- --skip-git`）：

```powershell
Set-Location "<PROJECT_DIR>\worker"
$env:WRANGLER_HIDE_BANNER = "true"
pnpm run upgrade
```

- **手工分步发版（适合本地二次开发或精确排错）**：

```powershell
$ErrorActionPreference = "Continue"
Set-Location "<PROJECT_DIR>\worker"
$env:WRANGLER_HIDE_BANNER = "true"

# 1. 构建前端并执行全栈（Worker + Web UI）严格类型检查
pnpm run build:web
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run typecheck
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 2. 运行全部单测与 SQLite 集成测试
pnpm test
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 3. 如有新增 migrations/*.sql，先应用远程迁移再部署！
pnpm run db:migrate:remote
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 4. 发布 Worker 与静态资产
pnpm run deploy
```

### 4.2 数据库备份、Time Travel 恢复与 Worker 一键回滚

1. **手动导出生产 D1 备份（`.sql` 快照）**：

```powershell
Set-Location "<PROJECT_DIR>\worker"
$env:WRANGLER_HIDE_BANNER = "true"
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
npx wrangler d1 export quietpulse-db --remote --output "quietpulse-backup-$stamp.sql"
```

> 备份文件包含服务器配置与历史监控数据，请存放在安全位置，**切勿提交到公开 Git 仓库**。

2. **D1 时间点恢复（Time Travel，误删数据时救命）**：

```powershell
Set-Location "<PROJECT_DIR>\worker"
# 查看可恢复书签信息（时间戳为 RFC3339 UTC）
npx wrangler d1 time-travel info quietpulse-db --timestamp="2026-12-19T05:00:00Z"
# 确认无误后执行恢复（会覆盖当前远程库，操作前建议先 export 备份！）
# npx wrangler d1 time-travel restore quietpulse-db --timestamp="2026-12-19T05:00:00Z"
```

3. **Worker 发版异常秒级回滚**：

```powershell
Set-Location "<PROJECT_DIR>\worker"
# 查看最近 10 次部署版本号
npx wrangler deployments list
# 回滚到上一个稳定版本（或传入具体 version-id）
npx wrangler rollback
```

### 4.3 D1 免费配额预算与容量边界

Cloudflare D1 免费套餐硬限制：**每日 500 万行读（5M rows read） / 每日 10 万行写（100K rows written） / 5 GB 存储**。

> **索引写放大优化说明（`0004_optimize_d1_indexes.sql`）**：移除 `metrics_raw` 与 `metrics_hourly` 上冗余的时间戳二级索引后，历史查询、小时归档与每日清理全部命中 `WITHOUT ROWID` 复合主键 `(server_id, ts/hour_ts)`，稳态单节点 60s 采样写入公式降至 `~4,416N + 25` 行/天（较优化前立降约 40%）。

| 规模（60s 上报间隔） | 预估日写入（raw + servers + 每日清理 + 4h回溯小时归档） | 占 10 万日写额度 | 预估日读取 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **5–6 台服务器** | `~22,100 – 26,600 行/天` | `~22% – 27%` | `~1.3%` | 极其宽裕，可长期免费稳跑 |
| **10–15 台服务器** | `~44,200 – 66,300 行/天` | `~44% – 66%` | `~3.0%` | 安全范围（60s 采样最高可稳跑约 22 台） |
| **23+ 台服务器** | `~101,600+ 行/天` | `> 100%` | `~4.5%` | 建议将各机 `QP_INTERVAL` 调为 `120s` 即可将写入减半 |

### 4.4 生产安全加固核对清单

- [ ] **Cloudflare 账号开启 2FA 两步验证**（安装脚本的信任根是你的 CF 账号）。
- [ ] **保持 `workers_dev: false`**（仅通过自定义域名访问）。
- [ ] **保留 `worker/web/_headers`**（`build:web` 会复制到 `worker/public/_headers`，为静态页注入 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer` 与严格 `script-src 'self'` CSP）。
- [ ] **可选：Cloudflare 免费版 WAF Rate Limiting**：针对 `/api/v1/auth/login`、`/api/v1/auth/passkey/login-options` 与 `/api/v1/enroll` 设置限流规则（例如单 IP 每 10 秒超过 10 次拦截），彻底防密码爆破与垃圾请求刷 D1。
- [ ] **可选：若整站叠加 Cloudflare Access (Zero Trust)**，务必将以下 **4 条路径**设为 **Bypass**，否则 Linux Agent 无法安装或上报：
  1. `/api/v1/report`
  2. `/api/v1/enroll`
  3. `/install-agent.sh`
  4. `/releases/*`（若二进制同源托管在 Worker 上）
- [ ] **严禁将个人配置与数据备份提交到 Git**：`.gitignore` 已默认忽略 `worker/wrangler.jsonc`、`worker/.dev.vars`、`worker/public/`、`quietpulse-backup-*.sql` 与 `.wrangler/`；每次 `git push` 前请执行 `git status` 确认无敏感文件被跟踪。

---

## 第五章：高频故障排查手册（按现象速查）

### 5.1 邮件告警报错：`destination address is not a verified address`

- **原因**：使用 Cloudflare 原生 `cf_email`（`SEND_EMAIL` 绑定）时，收件邮箱未在 Cloudflare「电子邮件路由 → 目标地址」中验证，或填了发件域名自身的同域邮箱（如 `@example.com`）。
- **解决**：
  1. 去 Cloudflare 控制台 → 发件域名 → **电子邮件 → 电子邮件路由 → 目标地址** → 添加常用**外部邮箱**并点验证邮件直至状态为 **已验证**（不影响 `cloud-mail` 等现有 Worker 邮箱收发）。
  2. 回面板 **「设置 → 通知」** 将收件地址改为该已验证外部邮箱，点 **保存** 后再点 **发送测试**。
  3. 若必须发到同域邮箱，改用 **Resend / Brevo**（见 2.5 方案 B）。

### 5.2 登录报 `503`、`401` 或忘记管理员密码

- **现象 A（`503`：生产环境尚未设置 `ADMIN_PASSWORD`）**：公网安全锁生效，在本机 `<PROJECT_DIR>\worker` 执行 `npx wrangler secret put ADMIN_PASSWORD` 设强口令即可，无需重部署。
- **现象 B（`401` 或忘记密码）**：在本地直接重跑一次 `npx wrangler secret put ADMIN_PASSWORD` 覆写新密码；如需强制踢掉所有已登录浏览器的旧会话，再同时轮换一次 `SESSION_SECRET`（见 2.4 第 3 步）。

### 5.3 节点一直显示「待首次上报」或突然「离线」

在对应 Linux 主机按顺序执行诊断：

```bash
sudo systemctl status qp-agent.service --no-pager -n 10
sudo journalctl -u qp-agent -n 30 --no-pager
sudo ls -la /etc/quietpulse/agent.env
```

按日志对照处理：

| 日志关键词 | 原因 | 修复方式 |
| :--- | :--- | :--- |
| `HTTP 403` / `HTTP 401` | Token 已轮换、写错或节点已在面板被删除 | 在面板轮换/查看 Token，重跑安装命令或更新 `/etc/quietpulse/agent.env` 后 `systemctl restart qp-agent` |
| `context deadline exceeded` / `i/o timeout` / `no such host` | 国内机跨境抖动或 DNS 解析受阻 | 先 `curl -Iv https://<你的域名>/api/v1/auth/check` 测连通；国内机在 `agent.env` 配 `QP_RESOLVE_IP=<优选CF_IP>` 后重启 |
| `OOMKilled` / `status=137` | 极端情况触发 `MemoryMax=32M` | 检查 `qp-agent.service` 是否包含 `Environment=GOMEMLIMIT=16MiB`（新版脚本已内置） |
| 服务 `inactive (dead)` | 未启开机自启或被手工停掉 | `sudo systemctl enable qp-agent.service && sudo systemctl restart qp-agent.service` |

### 5.4 国内机晚高峰偶发掉线但其实机器没宕机

- **排查**：在面板点击该节点 **`⋯` →「编辑节点」** → 展开 **「高级设置」**，查看「离线判定 (分钟)」是否错设成了海外默认的 `3` 分钟。
- **修复**：改为 **`12` 分钟**，并确认「网络位置」为「中国大陆」。若长期丢包，见 3.6 配置 `QP_RESOLVE_IP`。

### 5.5 月流量统计翻倍或异常暴涨

- **排查**：点击节点卡片打开详情弹窗，查看右栏 **「网卡」**，或在 D1 查 `detected_nic`：
  - 若看到类似 `eth0,safeline-ce`、`eth0,xxx-br` 等多个网卡名，说明宿主机装了自定义命名的容器/WAF 网桥或 TUN 接口，且 Agent 仍是旧版本 `v1.0`。
- **修复**：
  1. 先按 **3.3 节**将主机 Agent 升级到 `v1.6.0`（已内置 Linux sysfs `/bridge`、`/tun_flags` 与 `uevent` 虚拟接口自动排除，覆盖自定义网桥、TUN 与 WireGuard/VXLAN 接口；亦可用 `/usr/local/bin/qp-agent --dry-sample` 离线核对采集到的网卡与挂载点）。
  2. 若仍有双物理网卡（如公网 `eth0` + 内网 `eth1`）只想采公网口，在 `/etc/quietpulse/agent.env` 设置 `QP_IFACE=eth0` 并执行 `sudo systemctl restart qp-agent.service`。
  3. 后端检测到 `detected_nic` 变化会自动静默重设基线（不叠加历史流量），最后在面板编辑弹窗 **「高级设置 → 校准已用流量」** 按云商后台对齐一次即可。

### 5.6 修改账单重置日或校准已用流量后数值不对

- 修改计费周期后，若本期起点相同，系统保留已校准的累计值。若起点超出 180 天保留窗口，或重算时缺少记录、小时归档跨越账单边界且无法拆分，系统保留原有累计并提示重新校准。请对照云商账单，在「编辑节点 → 高级设置 → 校准已用流量」填写当前用量。
- 每次最多导入 200 个节点，备份内的节点 ID 必须唯一。已有节点按完整 ID 恢复配置，计费周期变更时保留累计并列出需校准的节点。若保存或导入时提示数据已变更，请刷新后重试。
- **排查**：若数值与预期不符，先核对 D1 中该节点的 `billing_mode`、`billing_reset_day`、`current_cycle_key`、`cycle_rx_bytes`、`cycle_tx_bytes`（见 6.2 诊断 SQL #1），确认 `billing_mode` 没有选错（例如腾讯云轻量错选成 `bidirectional` 会把入站 RX 也加进去）。

### 5.7 自动接入后国内服务器显示的城市不对（例如上海机显示成北京）

- **原因**：QuietPulse 为保护隐私不让 VPS 外连第三方查 IP，而是直接读取 Cloudflare 边缘自带的国际 GeoIP（MaxMind）城市字段，国内云商 IP 段常被统一标为公司总部城市。**国家代码 `CN` 与国内 `12m` 阈值仍然是准确的，不影响监控与告警。**
- **修复**：在面板该卡片点击 **`⋯` →「编辑节点」**，手动改一下「位置备注」保存即可，无需动服务器。

### 5.8 运行 `install-agent.sh` 报错 `not a valid Linux ELF binary` 或 `SHA-256 mismatch`

- **常见原因**：
  1. 域名套了 Cloudflare Access 但未把 `/releases/*` 设为 Bypass，导致下载回来的是登录跳转 HTML 页面（ELF 校验成功拦截了损坏覆盖）。
  2. 本地重新编译二进制后忘记同步更新 `worker/public/releases/SHA256SUMS.txt` 或忘记执行 `pnpm run deploy`。
  3. 宿主机网络存在劫持或下载中途被截断。
- **排查**：在目标 VPS 执行 `curl -sSI https://<YOUR_DOMAIN>/releases/qp-agent-linux-amd64` 确认返回 `HTTP 200` 且 `content-type` 不是 `text/html`。

### 5.9 轮换 Token 后节点不再上报

- **原因**：老版脚本误用 `systemctl enable --now` 不会重启已在运行的服务，导致内存里仍是旧 Token（新版 `installer.ts` 已修复为 `systemctl restart`）。
- **修复**：在目标主机执行 `sudo systemctl restart qp-agent.service` 并查 `sudo journalctl -u qp-agent -n 10 --no-pager` 确认不再出现 `HTTP 403`。

### 5.10 详情弹窗里处理器显示「待升级 Agent 获取」或版本为 `v1.0`

- **原因**：该主机运行的是早期 `v1.0` 二进制（只读请求头识别出 `v1.0`，尚未上报 `cpu_model`、`virt_type`、`load_15`）。
- **修复**：在该主机执行 **3.3 节**的一键升级命令即可平滑升到 `v1.6.0`，1 分钟内字段全部补齐。

### 5.11 7 天 / 30 天 / 90 天历史图表异常，或怀疑 Cron 未执行

- **排查**：
  1. 新上线不足 1 小时时 `metrics_hourly` 为空属正常（整点后由 Cron 从 `metrics_raw` 聚合并写入 `kv_meta.last_hourly_rollup`）。
  2. 执行 6.2 诊断 SQL #2 检查 `kv_meta` 中的 `last_hourly_rollup` 与 `last_daily_maint` 是否在持续推进。
  3. 在面板 **「设置 → 系统」** 点击 **「立即巡检」**（触发 `POST /api/v1/cron/run`），或本地用 `npx wrangler tail` 观察 Cron 实时日志。

### 5.12 Windows 本地 PowerShell 5.1 常见操作报错

- **`&&` 报错**：PowerShell 5.1 不支持 `&&`，改用分号 `;` 或分行写，每步后判断 `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`。
- **`$ErrorActionPreference = "Stop"` 导致 `npx` / `pnpm` 误中断**：PowerShell 5.1 中 `npx` 输出的 `npm notice` 走 stderr，若开了 `"Stop"` 并合并 `2>&1` 会被当成致命异常中断；保持默认 `"Continue"` 并检查 `$LASTEXITCODE` 即可。
- **把脚本通过管道传给 `ssh ... bash -s` 报 `sudo: command not found`（前面带不可见字符）**：PowerShell 编码带 UTF-8 BOM；改用单行命令或先用 `[System.IO.File]::WriteAllText(..., [System.Text.UTF8Encoding]::new($false))` 写无 BOM 文件。
- **Wrangler / `pnpm run upgrade` / `curl.exe` 偶发超时或连不上 CF / GitHub**：Windows 系统代理不会自动注入 PowerShell 环境变量；执行前可先一键从注册表读取系统代理并注入当前会话（不使用代理时直接跳过），查看实时 Worker 日志用 `npx wrangler tail --format pretty`：
  ```powershell
  $proxy = (Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings").ProxyServer
  if ($proxy) {
    if ($proxy -notmatch "^https?://") { $proxy = "http://$proxy" }
    $env:HTTP_PROXY = $proxy; $env:HTTPS_PROXY = $proxy
  }
  ```
- **改了前端页面但线上没变化**：确认改的是 `worker/web/*`（不是会被覆盖的 `worker/public/*`）并且用的是 `pnpm run deploy`（而非裸 `wrangler deploy`），浏览器按 `Ctrl + F5` 强刷。

---

## 第六章：运维速查表（一页纸索引）

### 6.1 Worker API 路由与鉴权速查

| 路径 | 方法 | 鉴权方式 | 用途 |
| :--- | :--- | :--- | :--- |
| `/install-agent.sh` | `GET` / `HEAD` | 公开（CF Access 可 Bypass 或用 Service Token） | 动态生成只读安装脚本（兼容 systemd/LXC、OpenRC、OpenWrt procd 与 FreeBSD rc.d） |
| `/releases/*` | `GET` | 公开静态资产（CF Access 需 Bypass） | 托管 4 平台静态二进制（Linux/FreeBSD × `amd64`/`arm64` 及可选 `linux-armv7`）与 `SHA256SUMS.txt` |
| `/api/v1/report` | `POST` | `Authorization: Bearer <节点Token>`（需 Bypass） | Agent 60s 心跳与批量补传 |
| `/api/v1/enroll` | `POST` | `Authorization: Bearer <qpe_单次码>`（需 Bypass） | 单次自动注册建档（原子销毁） |
| `/api/v1/auth/login` | `POST` | 管理员口令（生产 fail-closed） | 签发 `HttpOnly; SameSite=Strict` 会话 Cookie |
| `/api/v1/auth/logout` | `POST` | 同源 `Origin` | 清除会话 Cookie |
| `/api/v1/auth/check` | `GET` | 公开（零 D1 读） | 返回登录态与密码配置状态 |
| `/api/v1/auth/passkey/login-options` | `POST` | 严格同源 + 内存限流 + 全局 100 活跃挑战上限 | 签发一次性 WebAuthn / Passkey 免密登录挑战 |
| `/api/v1/auth/passkey/login-verify` | `POST` | 严格同源 | 校验 Passkey 签名与 `signCount` 并签发会话 Cookie |
| `/api/v1/auth/passkeys` | `GET` | 会话 Cookie | 列出已绑定的硬件 Passkey（最多 5 把）及 Signal API 元数据 |
| `/api/v1/auth/passkeys/register-options` / `register-verify` | `POST` | 会话 Cookie + 当前管理员口令二次确认 | 签发 Passkey 注册挑战（独立 16 上限）并校验落库 |
| `/api/v1/auth/passkeys/:id/delete`（兼容 `DELETE .../:id`） | `POST` / `DELETE` | 会话 Cookie + 当前管理员口令二次确认 | 解绑移除指定 Passkey 并记录安全审计事件 |
| `/api/v1/overview` | `GET` | 会话 Cookie | 总览数据、全部节点快照、最近事件与 D1 预算 |
| `/api/v1/servers` | `POST` | 会话 Cookie | 手动创建节点并签发独立 Token |
| `/api/v1/servers/:id` | `PUT` / `DELETE` | 会话 Cookie | 编辑节点参数/校准流量/时区 / 删除节点及历史 |
| `/api/v1/servers/:id/history?range=24h\|7d\|30d\|90d` | `GET` | 会话 Cookie / `qpro_` 只读令牌（受范围约束） | 读取 `metrics_raw`（24h）或 `metrics_hourly` + 实时未归档尾段（7d/30d/90d），含 Isolate 短期缓存 |
| `/api/v1/servers/:id/billing-history?limit=12` | `GET` | 会话 Cookie / `qpro_` 只读令牌（受范围约束） | 查询最近最多 24 期历史账单归档（`billing_cycle_history`），供详情抽屉展示与 CSV 导出 |
| `/api/v1/servers/:id/mute` | `POST` | 会话 Cookie | 设置或取消节点维护静音窗口（`1h / 6h / 24h`） |
| `/api/v1/servers/:id/rotate-token` | `POST` | 会话 Cookie | 轮换单机独立 Token |
| `/api/v1/servers/reorder` | `POST` | 会话 Cookie | 持久化卡片自定义排序 |
| `/api/v1/enroll-tokens` | `GET` / `POST` | 会话 Cookie | 查看未核销单次码 / 生成新单次码 |
| `/api/v1/enroll-tokens/:id` | `DELETE` | 会话 Cookie | 立即作废未使用的单次接入码 |
| `/api/v1/events?category=all\|offline\|traffic\|resource\|expiry` | `GET` | 会话 Cookie | 查询历史事件与告警投递记录 |
| `/api/v1/settings` | `GET` / `PUT` | 会话 Cookie | 读取/保存 8 通道通知、双语告警模板、持续资源异常阈值、独立上报域名与 Cron 健康度 |
| `/api/v1/notify/test` | `POST` | 会话 Cookie | 手动触发全通道并行测试通知（邮件 / 企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy） |
| `/api/v1/notify/digest` | `POST` | 会话 Cookie | 立即触发并发送一次每周健康与续费摘要周报 |
| `/api/v1/backup/export` | `GET` | 会话 Cookie | 导出脱敏 JSON 配置备份（不含 Token 哈希与密钥密文） |
| `/api/v1/backup/import` | `POST` | 会话 Cookie | 导入脱敏 JSON 配置（原地更新保留 Token/流量/密文，新建缺失节点） |
| `/api/v1/cron/run` | `POST` | 会话 Cookie | 手动触发一次离线巡检、小时归档与每日维护 |
| `/api/v1/system/update-check` | `GET` | 会话 Cookie | 由 CF 边缘匿名只读检查 GitHub 最新稳定版（内存缓存 10m，可通过 `UPDATE_CHECK_ENABLED=false` 禁用） |

### 6.2 生产 D1 只读诊断 SQL（在 `<PROJECT_DIR>\worker` 执行）

> 执行模板：`npx wrangler d1 execute quietpulse-db --remote --command "<SQL>"`

```sql
-- 1. 全节点状态、网卡、Agent 版本、计费周期与流量总览
SELECT id, name, status, agent_version, detected_nic, cpu_cores, arch, cpu_model, virt_type,
       billing_mode, billing_reset_day, current_cycle_key,
       ROUND(cycle_rx_bytes / 1073741824.0, 2) AS rx_gb,
       ROUND(cycle_tx_bytes / 1073741824.0, 2) AS tx_gb,
       monthly_quota_gb, expiry_date, price_label, last_seen_at, last_sample_ts, offline_notified
FROM servers
ORDER BY sort_order ASC, created_at ASC;

-- 2. 检查告警配置、Cron 游标与未核销的单次接入码
SELECT key, value, updated_at FROM kv_meta ORDER BY key ASC;

-- 3. 检查各表行数（监控存储与保留期清理是否正常）
SELECT
  (SELECT COUNT(*) FROM servers) AS servers_cnt,
  (SELECT COUNT(*) FROM metrics_raw) AS raw_cnt,
  (SELECT COUNT(*) FROM metrics_hourly) AS hourly_cnt,
  (SELECT COUNT(*) FROM events) AS events_cnt;

-- 4. 查看最近 20 条事件与告警投递状态 (notified: 1=成功, -1=失败, 0=静默)
SELECT id, ts, server_id, category, severity, title, detail, notified, notify_channel
FROM events
ORDER BY ts DESC
LIMIT 20;
```

### 6.3 Linux 被监控主机常用排障命令

```bash
# 查看服务状态与资源占用 (内存应 < 15MB / 上限 32MB)
sudo systemctl status qp-agent.service --no-pager -n 10

# 查看 Agent 实时/最近运行日志
sudo journalctl -u qp-agent -n 50 --no-pager

# 核验零入站监听端口 & 无常驻长连接
sudo ss -tulpn | grep qp-agent || echo "OK: zero inbound ports"
sudo ss -tnp | grep qp-agent || echo "OK: zero persistent outbound connections"

# 核验最小权限配置
sudo ls -la /etc/quietpulse/agent.env

# 检查本机系统时间与 NTP 同步状态
timedatectl status

# 查看系统物理与虚拟网卡及桥接属性
for i in /sys/class/net/*; do n=$(basename "$i"); b=no; t=no; [ -d "$i/bridge" ] && b=yes; [ -e "$i/tun_flags" ] && t=yes; echo "$n bridge=$b tun=$t"; done
```

### 6.4 本地 Windows PowerShell 常用运维命令

```powershell
# 进入 Worker 目录并隐藏 Wrangler 提示横幅
Set-Location "<PROJECT_DIR>\worker"; $env:WRANGLER_HIDE_BANNER = "true"

# 实时查看线上 Worker 与 Cron 日志
npx wrangler tail --format pretty

# 查看已配置的 Secret 名称列表（不显示明文）
npx wrangler secret list

# 查看最近部署历史 / 一键回滚
npx wrangler deployments list
npx wrangler rollback

# 导出生产 D1 SQL 备份
npx wrangler d1 export quietpulse-db --remote --output "quietpulse-backup-$(Get-Date -Format 'yyyyMMdd-HHmmss').sql"
```
