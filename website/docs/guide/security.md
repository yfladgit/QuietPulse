# 安全架构与红线设计

QuietPulse 专为私有及对网络指纹高度敏感的 Linux VPS 机群打造，将以下纵深防御原则直接固化在协议、Agent 沙箱与边缘代码层面。

## 1. 六项核心安全保证

### ① 天生零远控（Zero-RCE）
- `qp-agent` 是严格只读、单向出站推送程序。
- 永久拒绝引入 WebSSH、远程命令下发、远程配置热拉取与静默自动更新。
- 即使管理面板账号被盗，攻击者也无法向任何被监控宿主机注入命令或篡改配置。

### ② 零入站端口与零主动拨测
- Agent 不打开任何 TCP/UDP 监听端口（宿主机 `ss -tulpn | grep qp-agent` 为空）。
- 不发起任何 ICMP Ping / TCP 延迟拨测，不访问第三方 IP 或 GeoIP 查询 API，避免暴露敏感落地机 IP 画像。

### ③ 无状态短连接（Stateless Ephemeral HTTPS）
- 每次心跳均采用显式关闭连接复用的独立 HTTPS POST（`DisableKeepAlives: true`、`KeepAlive: -1`、`req.Close = true`），保留完整 TLS 1.2+ 证书与 SNI 校验。
- 即便启用 `QP_RESOLVE_IP` 指定优选 Cloudflare 边缘 IP，仍严格校验目标域名 TLS 证书与 SNI。

### ④ 宿主机最小权限沙箱
- 专用无登录账号 `qpagent` 运行，`/etc/quietpulse/agent.env` 以原子方式写入并严格锁定 `0640 root:qpagent`。
- **systemd**：`ProtectSystem=strict`、`CapabilityBoundingSet=`、`RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX`、`MemoryMax=32M`、`CPUQuota=5%`（非特权 LXC/Podman 容器自动降级规避 `226/NAMESPACE` 仍保留低权与内存硬上限）。
- **OpenRC（Alpine）/ procd（OpenWrt）/ FreeBSD `rc.d`**：纯 POSIX `/bin/sh` 服务管理，采用逐行白名单读取 `QP_*` 键值，杜绝 Shell `source` 注入风险。

### ⑤ Fail-Closed 安装校验
- `install-agent.sh` 在替换 `/usr/local/bin/qp-agent` 前，强制校验 `\x7fELF` 魔数、ELF64/ELF32 类别、`e_machine` 架构字节（`amd64` / `arm64` / 可选 `armv7`）及 `SHA256SUMS.txt` 完整摘要（离线 `--binary` 模式同样强校验）。
- 任何中间人劫持、Cloudflare Access 登录页 HTML 重定向或架构错配均直接中止，绝不破坏现有二进制。

### ⑥ 边缘鉴权、包体上限与配额隔离
- **生产 Fail-Closed**：公网域名下若未设置 `ADMIN_PASSWORD` Secret，登录接口直接返回 `HTTP 503`。
- **零未鉴权 D1 消耗**：未携带合法 HMAC-SHA256 签名 `HttpOnly; SameSite=Strict` Cookie 的 `/api/*` 请求在触达 D1 前即返回 `HTTP 401`。
- **内存态防爆破与全局挑战上限**：口令登录失败限流、敏感操作二次口令限流（独立桶隔离）与 Passkey 登录挑战签发限流均运行于 Worker Isolate 内存（支持 `IPv4:port`、`[IPv6]:port` 与 IPv6 `/64` 归一化），并叠加 D1 原子全局活跃挑战上限（`login <= 100` / `register <= 16`），防止分布式刷库耗尽 D1 额度。
- **原生 WebAuthn / Passkey 硬件免密解锁**：基于 Cloudflare Web Crypto API 零依赖实现 ES256 (P-256) 与 Ed25519 公钥校验，注册/登录挑战经 D1 `DELETE ... RETURNING` 原子一次性消费，支持 `signCount` 克隆检测、强制同源 `Origin` 校验、绑定/移除 Passkey 时二次校验当前管理员口令，并通过 WebAuthn Signal API 同步系统密码管理器。
- **流式包体上限与 CSRF 防护**：所有上报、接入、管理与备份导入接口均强制流式 `readBoundedJson`（`16 KiB`–`256 KiB`，边读边计数超限立即中断流并返回 `413`）；写操作强制校验同源 `Origin` 与 `Sec-Fetch-Site`；前端静态资源携带严格 `script-src 'self'` CSP 与 `X-Frame-Options: DENY`。
- **隐私优先的版本检查（只读、零越权）**：面板「设置 → 系统」中的「检查更新」与默认关闭的周报版本提醒仅通过 Cloudflare Worker 边缘匿名访问 GitHub Releases 稳定版接口（不携带域名/节点数、不放宽浏览器 `connect-src 'self'`、10 分钟 Isolate 内存缓存零 D1 消耗、绝不自动执行升级），并支持通过 `UPDATE_CHECK_ENABLED=false` 彻底关闭。

---

## 2. 面板多通道告警凭证金库（AES-256-GCM）与只读令牌

当你在面板直接填写通用 SMTP 授权码、企业微信、Telegram、Bark、飞书（含加签密钥）、钉钉（含加签密钥）、Discord、Ntfy、自定义模板 Webhook（含自定义 Header 密钥）或可选 Cloudflare Analytics API Token 时：
- Worker 使用从 `SESSION_SECRET` 派生的 **AES-256-GCM** 密钥与每次独立的 96-bit 随机 IV 加密落库。
- API 严格**只写不回显**（页面仅返回末位掩码与凭证来源标记 `panel` / `env`）。
- 后端强校验公网 HTTPS / 加密 SMTP（仅允许 `465 / 587 / 2525`，严禁明文 `25` 端口）、拒绝私网/环回 SSRF 地址、禁止重定向跟随；自定义 Webhook 模板按 `Content-Type` 自动执行上下文转义（防 JSON/表单注入）；且变更 `tgApiBase`、`smtpHost/smtpPort` 或 `customWebhookUrl` 时若存在已存密文，强制同次重填凭证，杜绝凭证重定向外带。
- **可吊销与节点范围隔离的 `qpro_` 只读 API 令牌**：仅以 SHA-256 哈希存库（上限 8 个），支持可选**节点白名单**（`allowed_server_ids`，最多 64 台；留空表示全部节点）。签发与吊销强制二次验证管理员口令并记入审计事件；非法前缀 `0` 次 D1 读、独立 IP 防爆破限流、只读请求 `0` 次 D1 写，仅放行 `/overview`（自动按白名单过滤并脱敏邮箱、节点 Token 指纹与默认备注）、`/servers/:id/history`、`/servers/:id/billing-history` 与 `/events`（白名单令牌自动屏蔽未授权节点及全局 `system` 事件），越权节点在触达历史/账单查询前直接返回 `403`。

---

## 3. Cloudflare Access (Zero Trust) 集成指南

若你为监控域名叠加了 Cloudflare Access 保护，有两种安全兼容方案：

- **方案 A（推荐，路径 Bypass）**：将以下 4 条路径在 Access Policy 中设为 **Bypass**（它们各自拥有独立 Bearer Token / 单次核销码 / 哈希校验保护）：
  1. `/api/v1/report`
  2. `/api/v1/enroll`
  3. `/install-agent.sh`
  4. `/releases/*`
- **方案 B（全路径 Service Token）**：在 Zero Trust 创建 Service Token，并在安装 Agent 时传入 `--cf-access-id` 与 `--cf-access-secret`，Agent 每次上报自动附带 `CF-Access-Client-Id` 与 `CF-Access-Client-Secret` 请求头。
- **方案 C（上报与面板域名解耦）**：给同一 Worker 绑定两个自定义域名——面板域名套 Access，独立上报域名在面板填入 `customReportOrigin` 专供 Agent 上报。

---

## 4. 生产安全加固核对清单

- [ ] Cloudflare 账号已开启 **2FA 两步验证**（安装脚本与 D1 的信任根）
- [ ] `worker/wrangler.jsonc` 中 `workers_dev` 保持 `false`
- [ ] 已配置高强度 `ADMIN_PASSWORD` 与 256-bit 随机 `SESSION_SECRET`
- [ ] `worker/web/_headers` 已随 `pnpm run deploy` 一并发布（确认响应头含严格 CSP）
- [ ] （可选）在 Cloudflare 免费版 WAF 为 `/api/v1/auth/login`、`/api/v1/auth/passkey/login-options` 与 `/api/v1/enroll` 增加单 IP 速率限制规则
- [ ] 定期通过面板导出脱敏 JSON 备份或 `wrangler d1 export` 保存加密离线快照

## 5. 安全漏洞披露

请**勿**通过公开 GitHub Issue 报告安全漏洞，请通过仓库的 **Security → Advisories → Report a vulnerability** 私密提交，维护者将在 72 小时内响应并协同修复。
