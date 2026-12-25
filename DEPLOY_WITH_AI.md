# 🤖 使用 AI Agent 一键自动部署 QuietPulse

支持 **Antigravity、Claude Code、Cursor、Codex、Gemini CLI、Windsurf、Cline** 等任意具备终端与文件读写能力的 AI Coding Agent。

> **前置准备**：只需一个 **Cloudflare 免费账号** + 1 个已托管在 Cloudflare DNS 下的域名（如 `yourdomain.com`）。全程无需安装 Go，也无需手工编译二进制；Node.js / pnpm 仅在部署这一分钟作为构建工具使用，上线后即可关机，Cloudflare 免费套餐 7×24 独立运行。

---

## 直接复制下方提示词发给你的 AI Agent

> 你也可以前往官网使用可视化表单按需定制：[QuietPulse AI 一键部署生成器](https://yfladgit.github.io/QuietPulse/guide/ai-deploy)

```text
请作为我的全自动运维助手，帮我把开源项目 QuietPulse (https://github.com/yfladgit/QuietPulse) 从 0 到 1 部署到我的 Cloudflare 免费套餐账号并完成线上验收。

【硬性安全与执行规范（必须严格遵守）】
1. 绝不要求我在聊天中发送明文密码、Cloudflare API Token 或微信/TG 密钥；绝不把任何真实 database_id、密码或个人邮箱提交到 Git。
2. 若当前是 Windows PowerShell 5.1，禁止使用 && 或 ||，请用分号 ; 并检查 $LASTEXITCODE；写入文件使用无 BOM UTF-8。
3. 严禁跳过本地测试（typecheck + pnpm test），严禁颠倒迁移与发版顺序（必须先 db:migrate:remote 再 deploy）。

【请按以下 4 个阶段自动推进并交付】

### 阶段 1：环境自检与准备源码
- 检查当前目录是否已有 QuietPulse 代码；若没有则 git clone https://github.com/yfladgit/QuietPulse.git 并进入 worker/ 目录。
- 检测 git、node (>= 22.13)、pnpm (>= 9)。若缺 pnpm 请尝试自动安装（corepack enable 或 npm i -g pnpm）；若缺 Node 22+ 请给出我当前系统的最短安装命令并等我装好后继续。

### 阶段 2：一次性向我询问必要配置（附推荐默认值，绝不索要密码）
请在开始创建资源前，一次性简洁询问我以下 4 项信息，收到我回复后再继续：
1. 监控面板自定义子域名（需已托管在我的 Cloudflare DNS 下，例如 pulse.yourdomain.com）
2. Cloudflare D1 数据库区域（默认推荐 apac 亚太，可选 wnam / enam / weur / eeur）
3. 告警通道偏好（默认推荐：先完成部署，稍后我在面板图形界面加密配置通用 SMTP 邮箱 / 企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy / 自定义 Webhook；也可选 cf_email 免费邮件或纯 IM 关闭邮件）
4. Agent 二进制托管方式（默认推荐 `static`：自动拉取并校验官方 GitHub Release 4 平台静态二进制打包到 `worker/public/releases/`；也可选 `edge_proxy` 开启 `AGENT_RELEASE_EDGE_PROXY=true` 免 21MB 上传由 Worker 边缘按需缓存代理；或 `github` 直连 GitHub Releases）

### 阶段 3：自动建库、迁移、配置与发版
1. 在 worker/ 执行 pnpm install，运行 npx wrangler whoami 检查登录；未登录则执行 npx wrangler login 并提醒我在浏览器点击授权（若本机使用代理导致 wrangler / curl 超时，Windows PowerShell 5.1 请先读取系统代理或设置 `$env:HTTP_PROXY` / `$env:HTTPS_PROXY` 后再执行）。
2. 可直接使用 `pnpm run setup -- --domain <域名> --location <区域> --release-mode <static|edge_proxy|github> --skip-secrets --skip-smoke` 一键建库、生成无 `send_email` 报错的 `worker/wrangler.jsonc`、迁移并拉取校验二进制；若手工配置，则复制 `wrangler.example.jsonc`（默认已是 `ALERT_EMAIL_PROVIDER: "none"` 且不强绑定 `send_email`），填入自定义域名、D1 `database_id` 与对应托管选项（仅当选择 `cf_email` 时才取消注释 `send_email`）。
3. 检查是否已有同名 D1 数据库，若无则执行 npx wrangler d1 create quietpulse-db --location <所选区域>，自动把输出的 database_id 填入 worker/wrangler.jsonc。
4. 执行远程与本地全量表结构迁移：pnpm run db:migrate:remote 与 pnpm run db:migrate:local（确认 0001–0009 全部成功）。升级已有环境时，先完成 Worker 发布和冒烟验收，再升级节点 Agent。
5. 安全写入 Secret：
   - 自动用 Node crypto 生成 256-bit 随机 SESSION_SECRET 并直接管道传入 npx wrangler secret put SESSION_SECRET（不落盘、不打印明文）。
   - 暂停并给我一条可在本机终端盲输执行的 `npx wrangler secret put ADMIN_PASSWORD` 命令（同时提供 Cloudflare 网页端 Settings → Variables and Secrets 替代入口），等我确认「已设置好密码」后继续。
6. 按我选择的托管方式准备 Agent 二进制（同源托管优先运行 `pnpm run upgrade -- --skip-git` 自动拉取并校验 4 平台静态二进制；若手工拉取，则从 https://github.com/yfladgit/QuietPulse/releases/latest/download/ 下载 qp-agent-linux-amd64、qp-agent-linux-arm64、SHA256SUMS.txt — 如需 FreeBSD 一并下载 freebsd 产物 — 放入 worker/public/releases/ 并按文件名校验 SHA-256，使用 sha256sum 校验部分文件需加 --ignore-missing，全程无需安装 Go）。
7. 若未使用 `setup` / `upgrade` 助手直接发版，则依次运行 `pnpm run build:web`、`pnpm run typecheck`、`pnpm test`（所有测试通过后才发布）→ `pnpm run deploy`（内置 `predeploy-check` 防呆）→ `pnpm run smoke` 自动跑完 6 项线上验收。

### 阶段 4：线上 6 项实测验收与交付卡片
用 curl 对我的生产域名逐一验证并汇报结果：
1. GET / 返回 HTTP 200 且响应头含 X-Frame-Options: DENY 与 script-src 'self' CSP
2. GET /api/v1/auth/check 返回 password_configured: true 且 default_dev_password: false
3. 未登录 GET /api/v1/overview 与 GET /api/v1/system/update-check 均返回 HTTP 401（零 D1 读）
4. HEAD /install-agent.sh 返回 HTTP 200 且含 Cache-Control: no-store
5. 二进制源可达（同源模式下 GET /releases/SHA256SUMS.txt 返回 HTTP 200 且列出对应平台 64 位 SHA-256 哈希；直连模式下核对 install-agent.sh 中 RELEASE_BASE 正确）
6. GET /theme-init.js 返回 HTTP 200

全部通过后，请输出一份简洁的《QuietPulse 生产交付卡片》，包含我的面板地址、在「设置 → 通知」配置告警通道指引、在「设置 → 系统」绑定硬件 Passkey 入口，以及点击「+ 添加节点 → 一键接入命令」接入首台 Linux / OpenWrt / FreeBSD 主机的 3 步说明。
```
