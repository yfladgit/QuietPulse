# QuietPulse（静默脉搏）

**简体中文** ｜ **[English](README.en.md)**

[![CI](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml/badge.svg)](https://github.com/yfladgit/QuietPulse/actions/workflows/ci.yml)
[![Latest Release](https://img.shields.io/github/v/release/yfladgit/QuietPulse?display_name=tag&color=10b981)](https://github.com/yfladgit/QuietPulse/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-06b6d4.svg)](LICENSE)
[![Cloudflare Free Tier](https://img.shields.io/badge/Cloudflare_Free_Tier-Workers_%2B_D1-0e7490.svg)](https://yfladgit.github.io/QuietPulse/guide/billing-and-alerts)

托管在 **Cloudflare Workers + D1** 上的私有服务器监控探针：只读单向推送、零入站端口、不用额外维护中心机，专为海内外混合 VPS、软路由与个人小鸡设计。

> **官网文档**：[yfladgit.github.io/QuietPulse](https://yfladgit.github.io/QuietPulse/) ｜ **在线 Demo（免登录）**：[打开交互演示](https://yfladgit.github.io/QuietPulse/demo/index.html) ｜ **AI 一键部署**：[DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md)

![QuietPulse 预览](docs/assets/social-preview.png)

---

## 核心特点

- **只读、无远控、零入站**：Go 静态二进制只读采集状态并单向上报，没有 WebSSH、不能下发远程命令、不自动更新，主机不开任何监听端口，也不发 Ping/TCP 主动拨测。
- **零中心机，CF 免费套餐够跑**：每 60 秒一次短连接上报（发完即断），断网时内存自动缓存 2–3 小时并在恢复后补传。按 60 秒默认间隔，6–10 台约占 D1 免费日写额 27%–44%，20 台约 88%（节点更多可将间隔调至 120 秒）。
- **把月流量与成本算准**：支持单向 / 双向 / 取大值、自然月与固定天数滚动周期（如每 30 天）、`1000` (GB) 与 `1024` (GiB) 进制、独立计费时区、重启续算与**纯前端周期流量燃尽超额预测**；自动过滤 Docker / WAF / WireGuard 等虚拟网桥并去重 ZFS 同池容量；支持总览 8 维排序、**多节点原子批量治理**（维护静音 / 标签 / 间隔阈值）、**24 期历史账单归档与 CSV 导出**、离线多币种持机成本、剩余价值估值、可选自动顺延到期日与一键导出 **`.ics` 续费日历**。
- **全通道告警 + 恢复上下文 + 审计检索**：支持 Cloudflare 邮件、**通用 SMTP 直连**（QQ / 163 / 企业邮箱 / Gmail / Outlook，附带卡片 HTML / 标准 / 极简 3 套邮件模板）、Resend、Brevo，以及企业微信、Telegram、Bark、飞书、钉钉、Discord、Ntfy 与 **自定义模板 Webhook**（内置 Server酱 / Gotify / PushPlus / WxPusher / Slack 预设）并行推送（面板直配均 AES-256-GCM 加密）。支持节点多标签分组筛选、**单节点告警阈值覆盖**、**夜间静默窗口（Quiet Hours，紧急告警自动穿透）**、国内节点 12 分钟防抖、内核 OOM、7 类持续资源异常告警与**恢复通知自动附带持续时长与峰值**、事件页服务端多维检索（含投递失败与系统审计）及防公式注入 CSV 导出、硬件温度（可选）、单节点维护静音与每周摘要。
- **跨平台、免密且可扩展**：单条安装脚本兼容常规 Linux（`amd64`/`arm64` 及可选 32 位 `armv7`）、非特权 LXC 容器、Alpine（OpenRC）、OpenWrt 软路由与 FreeBSD，支持 `--upgrade-only --interval 120s` 无损调参并自动同步至面板与 `3×` 离线阈值护栏，内置零外联 HTTP `Date` 时钟校准与嵌套容器真实核数识别；面板原生中/英双语、深浅主题、支持指纹 / Face ID（Passkey）免密登录、脱敏配置备份、可按节点白名单与可选有效期授权的 `qpro_` 只读令牌（附官方 [iOS Scriptable](docs/widgets/quietpulse-scriptable.js)、[macOS SwiftBar](docs/widgets/quietpulse-swiftbar.1m.sh) 与 [Homepage](docs/widgets/homepage-customapi.yaml) 模板）与 D1 免费额度精准预警/可选 Cloudflare GraphQL 真实用量面板。

---

## 适合谁 / 不适合谁

| 非常适合 QuietPulse | 建议选择其他方案（如哪吒 / Komari / Beszel） |
| :--- | :--- |
| 维护几台到二十台海内外混合 VPS，不想额外养一台监控中心机 | 需要免登录对外公开的探针展示页 |
| 重视主机安全与网络安静，不想装带 WebSSH 或远程执行能力的 Agent | 需要网页终端（WebSSH）或批量下发命令 |
| 需要把各云商复杂的月流量口径、多硬盘、到期续费管清楚 | 需要三网多点 ICMP / TCP 延迟曲线与丢包拨测 |

更详细的架构取舍与 D1 容量边界见官网：[架构取舍](https://yfladgit.github.io/QuietPulse/guide/comparison) · [计费口径与 D1 配额](https://yfladgit.github.io/QuietPulse/guide/billing-and-alerts)。

---

## 快速部署（3 种方式任选）

> 只需一个 **Cloudflare 免费账号** + 一个托管在 Cloudflare DNS 下的域名。无需安装 Go，Node.js 仅在部署这一分钟用于打包推送，上线后电脑关机即可 7×24 运行。

### 方式 A：AI Agent 一键部署（最省心）

复制 [DEPLOY_WITH_AI.md](DEPLOY_WITH_AI.md) 里的提示词（或去 [官网生成器](https://yfladgit.github.io/QuietPulse/guide/ai-deploy) 勾选偏好），发给 Antigravity / Claude Code / Cursor / Codex / Gemini CLI，自动完成建库、迁移、测试、上线与 6 项验收。

### 方式 B：命令行一键首装向导（推荐，约 2 分钟）

前置条件：本机已装 Node.js `>= 22.13` 和 `pnpm >= 9`。

```bash
cd worker
pnpm install
pnpm run setup
```

`pnpm run setup` 会交互式询问你的域名、D1 区域与二进制托管方式（支持 **静态同源** / **边缘按需缓存代理 `edge_proxy`** / **直连 GitHub**），自动完成登录检测、D1 建库、生成无 Email Routing 报错的配置、盲输设置密码、远程迁移、单测发版与 6 项线上冒烟验收。

上线后用浏览器打开你的域名登录面板，在 **「设置 → 通知」** 配置通用 SMTP / Cloudflare 邮件或企微 / Telegram / Bark / 飞书 / 钉钉 / Discord / Ntfy / 自定义 Webhook，点 **保存 → 发送测试** 即可。

### 方式 C：零本机环境？用 GitHub Actions 云端一键部署/升级

无需在本机装 Node.js / pnpm 或折腾代理：Fork 本仓库 → 在仓库 Secrets 填入 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 与 `QP_DOMAIN`（可选 `QP_D1_DATABASE_ID`）→ 进入 **Actions → Deploy QuietPulse to Cloudflare (Manual) → Run workflow** 即可在云端自动完成 D1 迁移、测试、发布与冒烟验收（支持 `edge_proxy` 零上传秒部署）。详细图解见：[图解 0→1 免费部署指南](https://yfladgit.github.io/QuietPulse/guide/getting-started)。

---

## 接入服务器与日常升级

1. **接入新主机（推荐，命令用过即作废）**：登录面板点击 **`+ 添加节点` →「一键接入命令」**，在目标主机执行：
   ```bash
   curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
     --enroll-key "qpe_<单次接入码>"
   ```
   *(OpenWrt 等无 `curl`/`sudo` 的固件可在 root 下用 `wget -qO-` 替代 `curl -fsSL`；支持 Linux / Alpine / OpenWrt / FreeBSD。)*

2. **主机无感升级 Agent（保留 Token 与配置，全平台通用）**：
   ```bash
   curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --upgrade-only
   ```

3. **升级 Worker 到新版本**：在 `worker/` 目录执行 `pnpm run upgrade` 即可自动完成远程迁移、二进制校验下载与重新部署。

<details>
<summary>本地开发与调试预览（贡献者 / 二次开发）</summary>

```bash
cd worker
cp wrangler.example.jsonc wrangler.jsonc
pnpm install
pnpm run typecheck && pnpm test
pnpm run db:migrate:local
pnpm run dev                 # http://127.0.0.1:8788（本地默认口令 quietpulse-dev-admin）
# 另开终端可注入 6 台 90 天模拟数据：pnpm run seed:local
```

</details>

---

## 文档与相关链接

- **官网与分章文档**：[快速部署](https://yfladgit.github.io/QuietPulse/guide/getting-started) · [Agent 接入与优选 IP](https://yfladgit.github.io/QuietPulse/guide/agent-setup) · [计费与告警](https://yfladgit.github.io/QuietPulse/guide/billing-and-alerts) · [安全架构](https://yfladgit.github.io/QuietPulse/guide/security) · [排障速查](https://yfladgit.github.io/QuietPulse/guide/troubleshooting)
- **仓库内手册**：[AI 部署提示词](DEPLOY_WITH_AI.md) · [完整运维与 D1 排障手册](OPS_MANUAL.md) · [安全说明与漏洞披露](SECURITY.md) · [贡献指南](CONTRIBUTING.md)
- **开源协议**：[MIT License](LICENSE)

---

## 友情链接

- **[LINUX DO](https://linux.do/)** — 新的理想型社区，真诚、友善、团结、专业，共建你我引以为荣之社区。
