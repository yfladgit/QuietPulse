# 图解从 0 到 1 免费部署指南

> **适用版本**：QuietPulse Worker `v1.6.1`（D1 Migrations `0001`–`0010`） / Go Agent `v1.6.1`

## 先搞懂一件事：为什么不能直接把 GitHub 源码上传到 Cloudflare？

很多刚接触 Cloudflare Workers 的朋友都会疑惑：**「我把 GitHub 代码克隆下来或者传到 Cloudflare 不就行了吗？为什么教程里要提 Node.js 和 pnpm？」**

用一句话讲透：
- **GitHub 仓库里装的是「设计图纸与原材料」**：包括 TypeScript 源码（`worker/src/*.ts`、`worker/web/*.ts`）和 10 份 D1 建表 SQL（`migrations/0001–0010.sql`）——浏览器和 Cloudflare 边缘节点并不能直接执行未编译的 `.ts` 文件，也不会自己帮你建数据库表。
- **Node.js + pnpm + Wrangler 只是「一次性施工工具」**：它们负责把前端打成 `app.js`、在你的 Cloudflare 账号里自动建 D1 表、加密写入管理员密码 Secret、并把成品推送到全球边缘节点。
- **部署完成后，你可以直接关掉电脑**：运行期 **0 本地依赖**，QuietPulse 会 7×24 运行在 Cloudflare 免费套餐上；只有将来升级版本时才需要再运行一次推送。

![为什么需要 Node.js 和 pnpm：一张图看懂从 GitHub 源码到 Cloudflare 上线](/diagrams/deploy-workflow.png)

### 三种部署方式对比（按你的习惯任选其一）

| 部署方式 | 是否需要本机装 Node.js / pnpm | 适合人群 | 耗时 |
| :--- | :--- | :--- | :--- |
| **方式 A：[🤖 AI Agent 一键自动部署](/guide/ai-deploy)（最推荐）** | 交由 AI Agent 自动检测与代劳 | **所有使用 Antigravity / Claude Code / Cursor / Codex 的用户**，零命令行记忆成本 | ~3 分钟 |
| **方式 B：本机命令行一键首装（`pnpm run setup`，本文下方）** | 是（Node `>= 22.13` + `pnpm >= 9`） | 熟悉终端、追求 1 条命令全自动搞定且零私有 Fork | ~2 分钟 |
| **方式 C：GitHub Actions 零本机云端一键部署（文末附录）** | **否（0 本地环境）** | 不想在本机装 Node.js / pnpm 或受代理困扰，Fork 后在网页点 Run workflow 即可部署与升级 | ~3 分钟 |

---

## 方式 B：本机命令行部署（完整分步）

### 1. 环境前置准备

| 依赖项 | 最低要求 | 检查命令 |
| :--- | :--- | :--- |
| **Node.js** | `>= 22.13`（推荐 `24.x`，自带原生 `node:sqlite` 运行测试） | `node -v` |
| **pnpm** | `>= 9.x`（推荐 `11.x`） | `pnpm -v` |
| **Cloudflare 账号** | 免费套餐即可，且至少有 1 个托管在 CF DNS 的域名 | 登录 `dash.cloudflare.com` |
| **Go 工具链** | **不需要**（直接下载官方 GitHub Release 预编译二进制即可） | — |

克隆仓库并安装构建工具依赖（`wrangler` 与 `esbuild`），然后直接运行 **一键首装向导 `pnpm run setup`**（会自动引导登录、建 D1 库、生成无 Email Routing 报错的配置、设 Secret、跑迁移、测试发版与 6 项线上冒烟）：

```bash
git clone https://github.com/yfladgit/QuietPulse.git
cd QuietPulse/worker
pnpm install
pnpm run setup
```

如果你更习惯手动分步控制，也可以按下方第 2–6 节逐步操作（先执行 `cp wrangler.example.jsonc wrangler.jsonc`）：

::: warning 隐私提示
`worker/wrangler.jsonc` 已被 `.gitignore` 忽略，专门用来保存你个人的 `database_id` 与域名，切勿提交到公开 Git 仓库。
:::

### 2. （可选）先在本机零成本预览体验

不登录 Cloudflare 即可在本机启动完整后端 + 6 节点 90 天模拟数据：

```bash
cd worker
pnpm run typecheck
pnpm test
pnpm run db:migrate:local
pnpm run dev
```

另开终端注入本地演示数据：`pnpm run seed:local`，浏览器打开 `http://127.0.0.1:8788`（本地调试默认口令 `quietpulse-dev-admin`，公网域名下自动禁用并 fail-closed 返回 `503`；若需在本地调试 WebAuthn Passkey，请改用 `http://localhost:8788` 访问）。

### 3. 登录 Cloudflare、创建 D1 数据库并执行 10 份迁移

1. 授权 Wrangler 登录 Cloudflare（会弹出浏览器点击 **Allow**）：

```bash
cd worker
npx wrangler login
npx wrangler whoami
```

2. 创建生产 D1 数据库（亚太区域推荐 `--location apac`）：

```bash
npx wrangler d1 create quietpulse-db --location apac
```

将输出的 `database_id` 填入 `worker/wrangler.jsonc` 的 `d1_databases[0].database_id`，同时核对：
- `workers_dev`: 保持 `false`（关闭 `*.workers.dev` 默认入口）。
- `routes[0].pattern`: 改为你的自定义监控子域名（如 `pulse.example.com`，`custom_domain: true`）。
- `vars.ALERT_EMAIL_PROVIDER`: 模板默认 `none`（规避未开通 Email Routing 导致首装报错，上线后可在面板直配通用 SMTP / IM / Webhook）；若要使用 CF 原生免费邮件则改为 `cf_email` 并取消注释 `send_email` 块。
- `vars.ALERT_EMAIL_FROM`: 仅在启用邮件发信时填写发件邮箱（如 `pulse@example.com`）。

3. 对远程与本地 D1 执行全部 10 份结构迁移（`0001`–`0010`）：

```bash
pnpm run db:migrate:remote
pnpm run db:migrate:local
```

### 4. 设置管理员密码与会话密钥

通过 Cloudflare Secret 盲输配置（绝不写入任何明文文件）：

```bash
# 1. 设置管理员强口令
npx wrangler secret put ADMIN_PASSWORD

# 2. 生成并设置 256-bit 随机 SESSION_SECRET（用于 Cookie 签名与面板凭证 AES-256-GCM 加密）
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))" | npx wrangler secret put SESSION_SECRET

# 3. 核验 Secret 列表（仅展示名称，不输出明文）
npx wrangler secret list
```

::: tip 免命令行管理 Secret
Worker 首次部署后，也可直接在 Cloudflare Dashboard → **Workers & Pages** → `quietpulse` → **Settings** → **Variables and Secrets** 网页端增改所有 Secret。
:::

### 5. 准备跨平台只读 Agent 二进制（无需装 Go）

你可以通过以下方式之一向被监控 Linux / OpenWrt / FreeBSD 节点提供 `qp-agent` 静态二进制：

- **推荐方式 1（一键自动化）**：在 `worker/` 目录直接运行 `pnpm run upgrade -- --skip-git`，自带下载自动重试、代理兼容与原子落盘，校验 Linux 与 FreeBSD 全部静态二进制后自动跑测试、发布并执行线上冒烟。
- **推荐方式 2（零本地二进制上传 · 边缘按需缓存代理）**：在 `worker/wrangler.jsonc` 的 `vars` 中增加 `"AGENT_RELEASE_EDGE_PROXY": "true"`，Worker 会在静态资产未命中时仅对 5 个白名单文件按需回源对应版本 GitHub Release 并写入 Cloudflare 边缘缓存 24h（0 D1 读写、免上传 21MB）。
- **方式 3（手工同源托管，在当前 `worker/` 目录执行）**：直接从官方公开 Release 下载放入 `public/releases/`，发布时自动随 Worker 托管在 `https://<你的域名>/releases/`：
  ```bash
  mkdir -p public/releases
  BASE="https://github.com/yfladgit/QuietPulse/releases/latest/download"
  curl -fsSL "$BASE/qp-agent-linux-amd64" -o public/releases/qp-agent-linux-amd64
  curl -fsSL "$BASE/qp-agent-linux-arm64" -o public/releases/qp-agent-linux-arm64
  # 如需同时接入 FreeBSD 节点，可一并拉取 qp-agent-freebsd-amd64 / qp-agent-freebsd-arm64
  curl -fsSL "$BASE/SHA256SUMS.txt"       -o public/releases/SHA256SUMS.txt
  (cd public/releases && sha256sum -c --ignore-missing SHA256SUMS.txt)
  ```
- **备选（零下载，直连官方 GitHub Release）**：在 `worker/wrangler.jsonc` 的 `vars` 中增加一行：
  ```jsonc
  "AGENT_RELEASE_BASE_URL": "https://github.com/yfladgit/QuietPulse/releases/latest/download"
  ```

### 6. 发布上线与 6 项强制验收

已有环境升级到 `v1.6.1` 时，请先确认 D1 已应用 `0010`，再部署 Worker。完成下方验收后，先选一台节点升级 Agent，确认面板显示新版本和正常心跳，再升级其余节点。

继续在 `worker/` 目录通过 `pnpm run deploy`（自动执行 `build:web` 打包前端）发布：

```bash
pnpm run build:web
pnpm run typecheck
pnpm test
pnpm run deploy
```

部署完成后对你的域名（示例 `https://pulse.example.com`）执行 6 项验收：

| 验收项 | 检查命令 | 合格标准 |
| :--- | :--- | :--- |
| **首页与安全头** | `curl -sSI https://pulse.example.com/` | `HTTP 200`，含 `X-Frame-Options: DENY` 与 `script-src 'self'` CSP |
| **鉴权配置状态** | `curl -sS https://pulse.example.com/api/v1/auth/check` | `password_configured: true` 且 `default_dev_password: false` |
| **未登录拦截** | `curl -sS -o /dev/null -w "%{http_code}\n" https://pulse.example.com/api/v1/overview` | 必须返回 `401`（零 D1 读消耗） |
| **安装脚本探活** | `curl -sSI https://pulse.example.com/install-agent.sh` | `HTTP 200` + `Cache-Control: no-store` |
| **二进制校验文件** | `curl -fsSL https://pulse.example.com/releases/SHA256SUMS.txt` | 列出 4 平台（Linux/FreeBSD × `amd64`/`arm64`）64 位 SHA-256（直连模式核对 `RELEASE_BASE`） |
| **登录与告警测试** | 浏览器打开域名登录面板 | 在「设置 → 通知」配置告警通道并点 **发送测试**；在「设置 → 系统」可点 **检查更新** |

### 7. 配置告警通道、Passkey 与后续一键升级

QuietPulse 支持 **8 大通道并行推送**，也可以纯用 IM / Webhook 不使用邮件：
- **企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy（免命令行，面板直配）**：登录面板 → **设置 → 通知**，开启通道后直接填写 Webhook URL / Token / 加签密钥并点右侧 **保存**（服务端用基于 `SESSION_SECRET` 派生的 **AES-256-GCM** 加密存入 D1，只写不回显；支持中/英双语模板与每周一健康周报）。
- **Cloudflare 原生免费邮件 (`cf_email`)**：在 Cloudflare 控制台为发件域名开启 **Email Routing**，在 **目标地址** 添加并验证常用外部邮箱（如 QQ 邮箱 / Gmail），回到面板填好收发地址保存测试即可。
- **Resend / Brevo**：在 Cloudflare Secret 添加 `RESEND_API_KEY`（或 `BREVO_API_KEY`），面板切到对应发送方式即可。
- **硬件 Passkey 免密解锁**：登录后在 **设置 → 系统** 的「Passkey 免密登录」输入当前管理员口令并点击 **+ 绑定此设备**，绑定 Touch ID / Face ID / Windows Hello / YubiKey（最多 5 把；移除密钥时同样需要口令二次确认）。
- **版本检测与后续一键升级**：在面板 **设置 → 系统** 可按需点击 **「检查更新」**（边缘匿名查询、零浏览器外连，也可在 `wrangler.jsonc` 设 `UPDATE_CHECK_ENABLED="false"` 彻底关闭）；需要升级时在 `worker/` 执行 `pnpm run upgrade`，自动完成拉取 tag、远程 D1 增量迁移、静态二进制校验、全量测试、发布与线上冒烟（`pnpm run smoke`）。

---

## 方式 C：零本机环境？用 GitHub Actions 云端一键部署与升级

仓库已内置仅手动触发的 `.github/workflows/deploy-cloudflare.yml`，无需在本机安装 Node.js / pnpm 或配置代理：

1. **Fork 本仓库**到你自己的 GitHub 账号下。
2. **添加仓库密钥与变量**（进入你的 Fork 仓库 → **Settings → Secrets and variables → Actions**）：
   - **Secrets** 添加：`CLOUDFLARE_API_TOKEN`（需具备 Workers Scripts Edit、D1 Edit、Zone/Routes Edit 权限）与 `CLOUDFLARE_ACCOUNT_ID`（32 位 Account ID）。
   - **Variables** 添加：`QP_DOMAIN`（你的自定义域名，如 `pulse.example.com`）；若已有 D1 数据库再填 `QP_D1_DATABASE_ID`（留空则首次运行自动创建）。
3. **点击运行云端部署**：进入 **Actions → Deploy QuietPulse to Cloudflare (Manual) → Run workflow**，托管模式默认推荐 `edge_proxy`（零二进制上传，秒级部署；也可选 `static` 打包 4 平台二进制），等待绿勾即可自动完成远程 D1 迁移、全量测试、发布与 6 项线上冒烟。
4. **首次上线后在 Cloudflare 网页端补齐两个 Secret**：打开 `dash.cloudflare.com` → **Workers & Pages → quietpulse → Settings → Variables and Secrets**，添加 `ADMIN_PASSWORD` 与 `SESSION_SECRET`（32 位以上随机十六进制）即可登录。以后上游发新版只需点一次 **Sync fork → Run workflow** 即可零停机升级！

---

## 上线后全景协作示意图

部署完成后，你自己的电脑不再参与任何运行，整个监控闭环完全在 Linux VPS 与 Cloudflare 边缘之间自动流转：

![QuietPulse 上线后全景协作架构图](/diagrams/system-architecture.png)

下一步：前往 [Linux 只读 Agent 接入与管理](/guide/agent-setup)，1 分钟接入你的第一台服务器。
