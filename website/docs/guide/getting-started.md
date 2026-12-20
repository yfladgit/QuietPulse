# 从 0 到 1 免费部署指南

> **适用版本**：QuietPulse Worker `v1.3.0`（D1 Migrations `0001`–`0006`） / Go Agent `v1.3.0`
>
> **安全提示**：首次部署前请先复制 `worker/wrangler.example.jsonc` 为 `worker/wrangler.jsonc` 并填入个人域名与 `database_id`（`worker/wrangler.jsonc` 已被 `.gitignore` 忽略，切勿提交到公开仓库）。

## 1. 环境前置准备

| 依赖项 | 最低要求 | 检查命令 |
| :--- | :--- | :--- |
| **Node.js** | `>= 22.13`（推荐 `24.x`，原生免标志支持 `node:sqlite` 单测） | `node -v` |
| **pnpm** | `>= 9.x`（推荐 `11.x`） | `pnpm -v` |
| **Cloudflare 账号** | 免费套餐即可，且至少有 1 个托管在 CF DNS 的域名 | 登录 `dash.cloudflare.com` |
| **Go 工具链**（可选） | `>= 1.23`（本机交叉编译 Agent 用；也可直接用 GitHub Actions） | `go version` |

克隆仓库并安装 Worker 依赖：

```bash
git clone https://github.com/yfladgit/QuietPulse.git
cd QuietPulse/worker
cp wrangler.example.jsonc wrangler.jsonc
pnpm install
```

## 2. （可选）本地启动与实盘预览

不登录 Cloudflare 即可在本机体验完整后端 + 6 节点 90 天模拟数据：

```bash
cd worker
pnpm run typecheck
pnpm test
pnpm run db:migrate:local
pnpm run dev
```

另开终端注入本地演示数据：

```bash
cd worker
pnpm run seed:local
```

浏览器打开 `http://127.0.0.1:8788`，本地调试默认口令为 `quietpulse-dev-admin`（仅 `127.0.0.1` / `localhost` 生效；公网域名下若未配置 `ADMIN_PASSWORD` 会自动 fail-closed 返回 `HTTP 503`）。

## 3. 创建生产 D1 数据库并执行迁移

1. 授权 Wrangler 登录 Cloudflare：

```bash
cd worker
npx wrangler login
npx wrangler whoami
```

2. 创建生产 D1 数据库（亚太区域推荐 `--location apac`）：

```bash
npx wrangler d1 create quietpulse-db --location apac
```

将终端输出的 `database_id` 填入 `worker/wrangler.jsonc` 的 `d1_databases[0].database_id`，同时核对：
- `workers_dev`: 保持 `false`（关闭默认 `*.workers.dev` 公网入口）。
- `routes[0].pattern`: 改为你的自定义监控子域名（如 `pulse.example.com`，`custom_domain: true`）。
- `vars.ALERT_EMAIL_PROVIDER`: 推荐 `cf_email`（或 `resend` / `brevo` / `none`）。
- `vars.ALERT_EMAIL_FROM`: 发件邮箱（如 `pulse@example.com`）。

3. 对远程与本地 D1 执行全部 6 份结构迁移（`0001`–`0006`）：

```bash
pnpm run db:migrate:remote
pnpm run db:migrate:local
```

## 4. 设置生产管理员口令与会话密钥

通过 Cloudflare Secret 盲输配置（不落盘到代码或配置文件）：

```bash
# 1. 设置管理员强口令
npx wrangler secret put ADMIN_PASSWORD

# 2. 生成并设置 256-bit 随机 SESSION_SECRET（用于 Cookie 签名与面板凭证 AES-256-GCM 加密）
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))" | npx wrangler secret put SESSION_SECRET

# 3. 核验 Secret 列表（仅展示名称，不输出明文）
npx wrangler secret list
```

::: tip 免命令行方式
Worker 首次部署后，也可登录 Cloudflare Dashboard → **Workers & Pages** → `quietpulse` → **Settings** → **Variables and Secrets** → **Add**（类型选 **Secret**）网页端直接维护所有 Secret。
:::

## 5. 配置多通道告警（邮件 / 企业微信 / Telegram）

QuietPulse 支持**多通道并行推送**，也可以完全关闭邮件、仅使用企业微信或 Telegram 推送：

### 方案 A：Cloudflare 原生邮件 (`cf_email`，免费推荐)

1. 确保发件域名已在同账号 Cloudflare 开启 **Email Routing（电子邮件路由）**。
2. 前往 **电子邮件 → 电子邮件路由 → 目标地址（Destination addresses）**，添加常用外部邮箱（如 QQ 邮箱 / Gmail / 163）并点击邮件中的验证链接至 **已验证（Verified）**。
3. 保留 `wrangler.jsonc` 中的 `send_email` 绑定，部署登录面板后在「节点接入与告警配置 → 告警通知通道」填写发件人与已验证外部收件邮箱，保存并点 **发送测试通知**。

::: info 同域邮箱说明
Cloudflare 免费版 `send_email` 仅允许发往已验证外部目标地址（不影响你同域名下现有的 Catch-all Worker 邮箱）。如需发往同域邮箱，请改用方案 B。
:::

### 方案 B：Resend / Brevo HTTP API

通过命令行或 Cloudflare Dashboard 添加 Secret `RESEND_API_KEY`（或 `BREVO_API_KEY`），然后在面板将邮件驱动切换为 `resend` / `brevo` 即可，不改动主域名 MX 记录。

### 方案 C：企业微信群机器人 & Telegram Bot（双轨兼容）

- **方式 1（QuietPulse 面板直配，推荐）**：登录面板 → **节点接入与告警配置 → 告警通知通道**，勾选企业微信和/或 Telegram，展开凭证区填入 Webhook URL / Bot Token / Chat ID 并保存。服务端使用基于 `SESSION_SECRET` 派生的 **AES-256-GCM** 加密存入 D1，接口只写不回显；随时可一键清除并回退环境变量。
- **方式 2（Cloudflare Secret）**：配置 `WECOM_WEBHOOK_URL`、`TG_BOT_TOKEN`、`TG_CHAT_ID`（及可选 `TG_API_BASE`）。

## 6. 准备双架构只读 Agent 二进制（同源托管）

QuietPulse 默认由你的 Worker 同源托管静态二进制（`https://<YOUR_DOMAIN>/releases/`），无需公开仓库：

- **方式 1（GitHub Actions，零本机 Go 依赖）**：推送 `v*` 标签或手动运行 `.github/workflows/build-agent.yml`，下载产物中的 `qp-agent-linux-amd64`、`qp-agent-linux-arm64`、`SHA256SUMS.txt`，放入 `worker/public/releases/`。
- **方式 2（本机 Go 1.23+ 交叉编译）**：

```bash
cd agent
CGO_ENABLED=0 go vet ./... && go test -v ./...
mkdir -p ../worker/public/releases
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o ../worker/public/releases/qp-agent-linux-amd64 ./cmd/qp-agent
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -ldflags="-s -w" -o ../worker/public/releases/qp-agent-linux-arm64 ./cmd/qp-agent
(cd ../worker/public/releases && sha256sum qp-agent-linux-amd64 qp-agent-linux-arm64 > SHA256SUMS.txt)
```

> 若希望从 GitHub Release 而非 Worker 静态资产下载二进制，可在 `worker/wrangler.jsonc` 配置 `AGENT_RELEASE_BASE_URL`。

## 7. 发布上线与 6 项强制验收

务必通过 `pnpm run deploy`（自动执行 `build:web`）发布，不要裸跑 `wrangler deploy`：

```bash
cd worker
pnpm run build:web
pnpm run typecheck
pnpm test
pnpm run deploy
```

部署完成后对你的域名（示例 `https://pulse.example.com`）执行 6 项快速验收：

| 验收项 | 检查命令 | 合格标准 |
| :--- | :--- | :--- |
| **首页与安全头** | `curl -sSI https://pulse.example.com/` | `HTTP 200`，含 `X-Frame-Options: DENY` 与 `script-src 'self'` CSP |
| **鉴权配置状态** | `curl -sS https://pulse.example.com/api/v1/auth/check` | `password_configured: true` 且 `default_dev_password: false` |
| **未登录拦截** | `curl -sS -o /dev/null -w "%{http_code}\n" https://pulse.example.com/api/v1/overview` | 必须返回 `401`（零 D1 读消耗） |
| **安装脚本探活** | `curl -sSI https://pulse.example.com/install-agent.sh` | `HTTP 200` + `Cache-Control: no-store` |
| **哈希校验文件** | `curl -fsSL https://pulse.example.com/releases/SHA256SUMS.txt` | 列出 `amd64` 与 `arm64` 两个 64 位十六进制 SHA-256 |
| **登录与测试推送** | 浏览器打开域名并登录 | 点击「发送测试通知」在 10 秒内收到告警 |
