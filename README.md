# QuietPulse（静默脉搏）

**简体中文** ｜ **[English (README.en.md)](README.en.md)**

[![CI](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml/badge.svg)](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/yfladgit/QuietPulse?display_name=tag&color=10b981)](https://github.com/yfladgit/QuietPulse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-06b6d4.svg)](LICENSE)
[![Cloudflare Free Tier](https://img.shields.io/badge/Cloudflare_Free_Tier-20%2B_Nodes-6366f1.svg)](OPS_MANUAL.md#43-d1-免费配额预算与容量边界)

基于 **Cloudflare Workers + D1 + Cron Triggers** 的私有极简服务器监控探针，专为 **国内外混合 Linux VPS（含对网络指纹敏感节点）** 设计，零第三方运行时依赖，可在 Cloudflare 免费套餐内长期稳定运行。

> 🌐 **官网与分章文档**：[https://yfladgit.github.io/QuietPulse/](https://yfladgit.github.io/QuietPulse/) ｜ ⚡ **零后端交互式在线 Demo**：[免登录体验](https://yfladgit.github.io/QuietPulse/demo/index.html) ｜ 🤖 **AI 一键部署**：[DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md)

![QuietPulse 零远控边缘静默探针封面预览](docs/assets/social-preview.png)

## 核心特性与安全红线

- **真正低频静默、零常驻长连接**：不使用 Durable Objects / WebSocket；Go 只读静态 Agent（`CGO_ENABLED=0`）每 `60s` 发起一次无状态 `HTTPS POST`（显式关闭 HTTP/TCP Keep-Alive，发完即断；收到 `SIGTERM/SIGINT` 停机或重启信号时自动补采最终流量增量并限时排空缓存，杜绝重启前丢数）；支持显式 `--ip-family v4|v6`、Cloudflare Access Service Token（`--cf-access-id`/`--cf-access-secret`）以及独立上报域名与面板解耦；国内机晚高峰断连时在内存环形队列缓存最近 **120–180 个采样点（2–3 小时）**，恢复后单次批量补传并完整归档至 30/90 天历史表（30/90 天视图实时联立未归档分钟尾段并按样本数精确加权）。
- **天生零远控、零入站端口、零主动拨测**：无 WebSSH、无远程命令下发、无自动更新、无 Ping/TCP 延迟拨测、无第三方 IP 地理查询（由 Cloudflare 边缘 `request.cf` 原生判别国内外与推荐离线防抖阈值）；每台服务器独立上报 `Token`（D1 仅存 SHA-256 哈希）；纯 POSIX `/bin/sh` 安装脚本自动兼容 `curl / wget / fetch` 并强制校验 ELF 魔数、架构 `e_machine` 与 SHA-256，全覆盖 **systemd（自动识别无 `CAP_SYS_ADMIN` 的非特权 LXC/Podman 容器，零 `226/NAMESPACE` 报错）、OpenRC（Alpine Linux）、procd（OpenWrt / ImmortalWrt 软路由）与 FreeBSD `rc.d`**。
- **精准月流量续算、深度 `/proc` 只读透视与 FinOps 成本汇总**：自动排除 `lo / docker* / veth* / tun* / wg*` 及 Linux sysfs 任意自定义命名的网桥、TUN/TAP、WireGuard、VXLAN、MACVLAN、VLAN 虚拟接口；支持单节点 **1000 进制 (GB) / 1024 进制 (GiB)**（总览与详情图表全链路统一）、**自定义账单重置时区（调整重置日/时区自动从历史增量精确回溯重算）**、**中转/落地排除总流量池** 与 **离线汇率 FinOps 多币种月均/年总成本折算**；只读采集 `CPU Steal %`、容器 `--cgroup-cpu` 真实 CPU/内存配额、**内核/cgroup `oom_kill` 杀进程边沿告警**、**双栈 IPv4+IPv6 TCP `inuse/tw` 连接数** 与 **多磁盘挂载点（`QP_DISK_PATH=/,/data` 按设备号去重）**；60s 采样下免费版 10 万行/天 D1 写额度稳定承载 **20+ 台节点**。
- **全场景零依赖推送、维护静音窗口与每周健康周报**：支持 **Cloudflare 原生 `send_email` / Resend / Brevo**，以及 **企业微信、Telegram、Bark (iOS 强提醒)、飞书/Lark (支持加签)、钉钉 (支持加签)、Discord、Ntfy** 多通道并行推送（面板 AES-256-GCM 加密金库 + 只写不回显 + 防 SSRF 校验）；支持 **节点维护静音窗口（1h / 6h / 24h，期间数据与计费 100% 照常入库，静音到期若仍异常自动补发告警）**、**每周健康与续费摘要周报**，并将离线防抖冷却与通道重试退避完全解耦，确保流量/磁盘/OOM 等独立告警零延迟触发。
- **现代原生 Web / PWA 双语面板、WebAuthn 免密解锁与脱敏备份迁移**：零框架、零运行时第三方依赖，内置 **原生 WebAuthn / Passkey 硬件免密解锁（基于 Cloudflare Web Crypto 校验 Touch ID / Face ID / Windows Hello / YubiKey）**、**中 / 英双语界面与中英双语告警模板切换**、**PWA 主屏独立窗口安装（无缓存型 Service Worker，确保监控数据实时鲜活）**、严格 `script-src 'self'` CSP、防爆破登录限流、同源 CSRF 防护、原生 `<dialog>`、`light-dark()` 主题切换、手写交互式 SVG 双曲线、指针/键盘双模 FLIP 卡片排序、**`pnpm run upgrade` 一键版本升级助手**、**隐私优先边缘版本检测**（仅在面板手动点击或用户显式开启周报附带检测时，由 Cloudflare 边缘匿名查询 GitHub Releases，零浏览器外连、零 Agent 自动更新，支持 `UPDATE_CHECK_ENABLED=false` 全局关闭）与 **一键脱敏 JSON 配置导入/导出**（绝不导出 Token 或密钥密文）。

## 设计哲学与适用边界（坚持做什么 / 刻意不做什么）

不同监控架构各有长处，QuietPulse 刻意保持克制，专注服务 **高隐私 / 敏感节点、追求零攻击面与 Cloudflare 免费套餐零运维的个人混合机群**：

- **坚持做到极致**：纯只读单向推送（零 WebSSH / 零远控）、零入站监听端口、零主动 Ping 拨测与零第三方 GeoIP、60s 无状态短连接 + 断网 2–3 小时缓存补传、专用 `qpagent` 32MB 沙箱（自适应非特权 LXC/Podman 与 Alpine OpenRC）、单节点 `1000/1024` 进制与独立账单时区、防挖矿持续高载告警，以及 D1 免费额度承载 20+ 节点。
- **刻意不做（Non-Goals）**：不做 WebSSH / 远程命令下发（避免监控面板变成高危远控入口）、不做三网多点 ICMP/TCP 主动延迟拨测（保持节点网络指纹纯净）、不做免登录公开状态页（防止公网刷量耗尽 D1 免费配额）、不做秒级 WebSocket 实时动画。

> 详细架构取舍与选型自查见官网：[设计哲学与架构取舍](https://yfladgit.github.io/QuietPulse/guide/comparison.html)。

---

## 快速理解：为什么部署会用到 Node.js / pnpm？如何选最省心的部署方式？

GitHub 仓库里存放的是 TypeScript 源码与 7 份 D1 SQL 建表图纸；**Node.js + pnpm + Wrangler 仅在「构建与部署那一分钟」作为一次性打包施工工具使用**，上线后彻底脱离你的电脑，Cloudflare 免费套餐 7×24 独立运行（全程无需安装 Go）。后续版本迭代只需在 `worker/` 目录执行一条 `pnpm run upgrade`，即可自动完成远程 D1 增量迁移、预编译 4 平台（Linux/FreeBSD × amd64/arm64）Agent SHA-256 校验下载、全量自测与 Worker 部署。

![QuietPulse 部署流水线示意图：从源码到 Cloudflare 上线的 3 种方式](docs/assets/deploy-workflow.png)

- **🤖 方式 A（最省心推荐）：AI Agent 一键自动部署** — 复制 [DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md) 中的提示词（或在[官网提示词生成器](https://yfladgit.github.io/QuietPulse/guide/ai-deploy.html)按需勾选）发给 **Antigravity / Claude Code / Cursor / Codex / Gemini CLI**，AI 会自动查环境、一次性询问你的域名与偏好、自动建库迁移发版并完成 6 项线上验收。
- **💻 方式 B：本机命令行部署** — 见下方第一、二节（5 分钟完成，无需建私有库）。
- **☁️ 方式 C：Cloudflare Workers Git 云端构建（零本地 Node.js）** — 见官网图解指南：[图解 0→1 部署指南](https://yfladgit.github.io/QuietPulse/guide/getting-started.html)。

---

## 一、本地启动与实盘预览

前置依赖：Node.js `>= 22.13`（推荐 `24.x`）、`pnpm >= 9.x`。

```bash
cd worker

# 1. 复制配置文件模板（wrangler.jsonc 已被 .gitignore 忽略，不会泄露个人配置）
cp wrangler.example.jsonc wrangler.jsonc

# 2. 安装依赖、执行全栈严格类型检查与单元测试
pnpm install
pnpm run typecheck
pnpm test

# 3. 初始化本地 D1 表结构并启动开发服务器 (http://127.0.0.1:8788)
pnpm run db:migrate:local
pnpm run dev

# 4. (可选，另开终端) 注入 6 台 90 天演示数据以体验完整图表与告警流
pnpm run seed:local
```

> 本地未设置 `ADMIN_PASSWORD` 时，仅限 `127.0.0.1` / `localhost` 生效默认调试口令 `quietpulse-dev-admin`；公网域名下若未配置 `ADMIN_PASSWORD` Secret 会自动 fail-closed 返回 `503`。

---

## 二、正式部署到 Cloudflare（免费套餐即可）

1. **创建配置文件与 D1 数据库**：
   ```bash
   cd worker
   cp wrangler.example.jsonc wrangler.jsonc
   npx wrangler login
   npx wrangler d1 create quietpulse-db --location apac
   ```
   将输出的 `database_id` 填入 `worker/wrangler.jsonc` 的 `d1_databases[0].database_id`，并将 `routes[0].pattern` 改为你的自定义监控域名（例如 `pulse.example.com`）。

2. **执行远程 D1 迁移并设置管理员强口令与会话密钥**：
   ```bash
   pnpm run db:migrate:remote
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put SESSION_SECRET
   ```

3. **配置告警通道（邮件 / 企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy，可单选或多通道并行）**：
   > 所有 IM / Webhook 通道均支持 **三种配置方式（双轨兼容）**：
   > - **方式 1（QuietPulse 面板直配，最省事）**：部署登录面板后，在 **「设置 → 通知」** 展开对应通道直接填写 Webhook URL / Token / 加签密钥（服务端使用基于 `SESSION_SECRET` 派生的 **AES-256-GCM** 加密存入 D1，只写不回显，后端强校验官方域名与防 SSRF 规则；随时可一键清除并回退到环境变量）。
   > - **方式 2（Cloudflare 网页控制台，免命令行）**：登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → 选中 `quietpulse` → **Settings** → **Variables and Secrets** → **Add**，类型选 **Secret** 添加并保存部署。
   > - **方式 3（CLI 命令行）**：在 `worker/` 目录执行 `npx wrangler secret put <变量名>` 粘贴值即可。
   - **Cloudflare 原生邮件 (`cf_email`)**：在 Cloudflare 控制台开启 Email Routing 并验证外部收件邮箱，保留 `wrangler.jsonc` 中的 `send_email` 绑定，部署后在面板 **「设置 → 通知」** 填写发件/收件地址即可。（注：若你的 CF 账号未开启 Email Routing 且仅用 IM / Resend，可将 `wrangler.jsonc` 中的 `send_email` 块删除并将 `ALERT_EMAIL_PROVIDER` 设为 `none` 或 `resend`。）
   - **Resend / Brevo (`resend` / `brevo`)**：通过方式 2 或方式 3 配置 Secret `RESEND_API_KEY`（或 `BREVO_API_KEY`），不改动主域名 MX 记录。
   - **企业微信 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy**：在面板直接加密填写对应通道地址/密钥并勾选启用（或通过对应环境变量配置；若不需要邮件，可将邮件发送方式选为 `不使用邮件`），支持每周健康周报与中/英双语告警模板。

4. **准备预编译 Agent 二进制（免安装 Go，二选一）并发布上线**：
   ```bash
   # 推荐方式 1（一键自动化）：直接用升级助手自动拉取校验全部静态二进制并完成发布
   pnpm run upgrade -- --skip-git

   # 推荐方式 2（手工同源托管，国内/海外 VPS 拉取均稳定）：拉取官方 Release 静态二进制并校验哈希
   mkdir -p public/releases
   BASE="https://github.com/yfladgit/QuietPulse/releases/latest/download"
   curl -fsSL "$BASE/qp-agent-linux-amd64" -o public/releases/qp-agent-linux-amd64
   curl -fsSL "$BASE/qp-agent-linux-arm64" -o public/releases/qp-agent-linux-arm64
   # 如需同时接入 FreeBSD 节点，可一并拉取 qp-agent-freebsd-amd64 / qp-agent-freebsd-arm64
   curl -fsSL "$BASE/SHA256SUMS.txt"       -o public/releases/SHA256SUMS.txt
   (cd public/releases && sha256sum -c --ignore-missing SHA256SUMS.txt)
   # 备选（免下载直连）：取消 wrangler.jsonc 中 AGENT_RELEASE_BASE_URL 的注释即可

   pnpm run typecheck
   pnpm test
   pnpm run deploy
   ```

> **Cloudflare Access 防刷提示**：面板已内置 `HttpOnly` 签名 Cookie 鉴权、同源 CSRF 防护与内存态登录防爆破限流（未登录请求零 D1 读消耗）。若额外给域名叠加了 Cloudflare Access (Zero Trust)，可将 `/api/v1/report`、`/api/v1/enroll`、`/install-agent.sh` 与 `/releases/*` 设为 **Bypass**，也可在安装 Agent 时传入 `--cf-access-id` / `--cf-access-secret` 使用 Service Token，或在面板配置独立上报域名实现面板与上报解耦。

---

## 三、构建与部署 Linux / OpenWrt / FreeBSD 只读 Agent

1. **获取或自行编译跨平台静态二进制（`linux/amd64`、`linux/arm64`、`freebsd/amd64`、`freebsd/arm64`）**：
   - **直接使用官方预编译产物（推荐，无需装 Go）**：按上方第二节第 4 步从 [GitHub Releases](https://github.com/yfladgit/QuietPulse/releases/latest) 拉取放入 `worker/public/releases/` 同源托管，或在 `wrangler.jsonc` 中配置 `AGENT_RELEASE_BASE_URL` 直连官方 Release。
   - **自行从源码审计编译（可选）**：在 `agent/` 目录以 `CGO_ENABLED=0` 交叉编译，或在 Fork 仓库通过 [`.github/workflows/build-agent.yml`](.github/workflows/build-agent.yml) 自动执行 `go vet`、`go test` 并产出二进制与 `SHA256SUMS.txt`。

2. **一键接入 Linux / OpenWrt / FreeBSD 节点（支持单次自动接入或独立 Token 接入）**：
   - **推荐（一键接入，用过即作废）**：在面板点击 **`+ 添加节点` →「一键接入命令」**（或进入 **「设置 → 节点」**）生成命令并在目标主机执行：
     ```bash
     curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
       --enroll-key "qpe_<单次接入码>"
     ```
     *（OpenWrt 等无 `curl`/`sudo` 的极简固件可在 root 下直接运行：`wget -qO- https://pulse.example.com/install-agent.sh | sh -s -- --enroll-key "qpe_..."`）*
   - **手动独立 Token 接入**：在面板新建节点获取专属命令执行：
     ```bash
     curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
       --endpoint "https://pulse.example.com/api/v1/report" \
       --token "qp_tokyo_edge_01_xxxx" \
       --interval "60s" \
       --buffer-points 120
     ```
   - **已有节点无感原地升级（保留现有 Token 与 `agent.env`）**：
     ```bash
     curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --upgrade-only
     ```
   - **国内机优选 Cloudflare IP（多 IP 自动故障切换 + DNS 回退）**：在 `/etc/quietpulse/agent.env` 中追加 `QP_RESOLVE_IP=优选IP1,优选IP2`（支持方括号 IPv6）后执行 `sudo systemctl restart qp-agent.service` 即可，保留完整 HTTPS SNI 校验；重跑安装脚本会自动保留 `QP_RESOLVE_IP` 与 `QP_DISK_PATH`。

---

## 文档、安全与开源协议

- **AI Agent 一键自动部署提示词**：[DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md)
- **官网与在线交互式文档站**：[website/README.md](website/README.md)（线上地址：[https://yfladgit.github.io/QuietPulse/](https://yfladgit.github.io/QuietPulse/)）
- **完整部署、排障与 D1 诊断手册**：[OPS_MANUAL.md](OPS_MANUAL.md)
- 安全架构说明与漏洞披露：[SECURITY.md](SECURITY.md)
- 参与贡献与开发规范：[CONTRIBUTING.md](CONTRIBUTING.md)
- 开源协议：[MIT License](LICENSE)

---

## 友情链接

- **[LINUX DO](https://linux.do/)** — 新的理想型社区，真诚、友善、团结、专业，共建你我引以为荣之社区。
