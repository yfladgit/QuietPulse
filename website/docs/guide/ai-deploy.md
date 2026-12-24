# 🤖 AI Agent 一键自动部署指南（推荐）

不想自己记命令行、不想折腾 `wrangler.jsonc` 和 D1 迁移？把下面生成的提示词发给你常用的 **AI Coding Agent**（**Antigravity、Claude Code、Cursor、Codex、Gemini CLI、Windsurf、Cline** 等），AI 会像一位资深运维工程师一样：

1. **自动检查你的电脑环境**（并兼容 Windows PowerShell 5.1 / macOS / Linux）；
2. **只问你最必要的几项偏好**（不会让你在聊天框里粘贴密码或 API Key）；
3. **自动完成克隆、建 D1 库、跑 8 份 SQL 迁移、拉取并校验官方 `v1.5.1` Agent 二进制（或启用 `edge_proxy` 边缘缓存代理）、跑完 45 项测试并发布到 Cloudflare**；
4. **自动执行 6 项线上安全验收**，最后交给你一张干净的《生产交付卡片》。

---

## 1. 只需提前准备 2 样东西

- 一个 **Cloudflare 免费账号**（浏览器能登录 `dash.cloudflare.com` 即可）。
- 一个 **已托管在 Cloudflare DNS 下的域名**（例如 `yourdomain.com`，监控面板会用子域名如 `pulse.yourdomain.com`）。

> 无需提前安装 Go 工具链，也无需手工编译二进制；若电脑还没装 Node.js，AI 也会在第一步提醒并给出最短安装指引。

---

## 2. 生成并复制你的专属 AI 部署提示词

你可以直接点「一键复制」，或者先选好下面 4 个选项生成定制提示词，再粘贴发给你的 AI Agent：

<AiDeployBuilder />

---

## 3. AI 运行过程中，需要你配合哪 2 个安全动作？

为了守住「**零明文凭证进聊天、零私钥落盘**」的安全底线，整个全自动部署过程中只有两处需要你亲自点一下（总共不到 30 秒）：

1. **Cloudflare OAuth 登录授权**：AI 运行 `npx wrangler login` 时会弹出浏览器，你在浏览器点一下 **Allow** 授权给本机 Wrangler 即可。
2. **设置管理员登录密码（盲输）**：AI 不会让你把管理员密码打在聊天框里，而是会给你一条 `npx wrangler secret put ADMIN_PASSWORD` 命令（或指路 Cloudflare 网页端 `Settings → Variables and Secrets`），你亲自设置完回复「已设好」，AI 立刻继续完成发版与 6 项线上验收。

---

## 4. 交付后 1 分钟接入你的第一台 Linux VPS

收到 AI 的《生产交付卡片》后：
1. 浏览器打开你的监控面板域名（如 `https://pulse.yourdomain.com`），用刚才设置的管理员密码登录。
2. 在 **设置 → 通知**，可直接加密填写企业微信 Webhook、Telegram Bot Token 或验证 Cloudflare 免费邮箱，点右侧 **保存** → **发送测试**。
3. 点击总览工具栏 **`+ 添加节点` →「一键接入命令」**（或进入 **设置 → 节点**），复制生成的一行 `curl ... | sudo sh -s -- --enroll-key ...` 命令粘贴到任意 Linux / OpenWrt / FreeBSD 节点执行，1 分钟内卡片就会亮起绿灯！

::: tip 想看懂背后发生了什么？
查看带图解的 [从 0 到 1 部署指南（含原理示意图与 3 种部署路径）](/guide/getting-started)。
:::
