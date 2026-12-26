# 高频故障排查与运维速查表

## 1. 按现象快速排障（12 类高频问题）

### ① 邮件报错 `destination address is not a verified address`
- **原因**：使用 `cf_email` 时，收件箱未在 Cloudflare 控制台验证，或填了发件域名自身的同域邮箱。
- **解决**：前往 Cloudflare → 发件域名 → **电子邮件路由 → 目标地址** 验证一个外部常用邮箱（如 QQ 邮箱 / Gmail），或改用 Resend / Brevo。

### ② 登录报 `HTTP 503`、`401` 或忘记密码
- **`503`**：公网安全锁生效，执行 `npx wrangler secret put ADMIN_PASSWORD` 设置管理员口令即可（无需重部署）。
- **`401` / 忘记密码**：重跑 `npx wrangler secret put ADMIN_PASSWORD` 覆写新口令；如需踢掉所有已登录浏览器，顺手轮换 `SESSION_SECRET`。

### ③ 节点一直显示「待首次上报」或突然离线
在目标 VPS 执行：

```bash
sudo systemctl status qp-agent.service --no-pager -n 10
sudo journalctl -u qp-agent -n 30 --no-pager
sudo ls -la /etc/quietpulse/agent.env
```

- `HTTP 401 / 403`：Token 已轮换或节点已删 → 在面板重新获取命令并执行重启。
- `context deadline exceeded` / `no such host`：国内机跨境抖动或 DNS 受阻 → 在 `agent.env` 配置 `QP_RESOLVE_IP=优选IP1,优选IP2` 并重启。
- `OOMKilled` / `status=137`：升级至最新脚本确保服务单元含 `GOMEMLIMIT=16MiB`。

### ④ 国内机晚高峰偶发掉线但机器实际正常
在面板点击该节点 **`⋯` →「编辑节点」**，确认「网络位置」为「中国大陆」，并展开 **「高级设置」** 将「离线判定 (分钟)」设为 **`12` 分钟**（国内节点推荐值）；若长期丢包配合 `QP_RESOLVE_IP`。

### ⑤ 月流量统计翻倍或异常暴涨
在节点详情弹窗查看 **「网卡」**：
1. 若运行旧版 Agent 混入了自定义网桥/WAF/WireGuard 接口，执行 `--upgrade-only` 升至 `v1.5.4` 自动通过 Linux sysfs 排除（也可用 `/usr/local/bin/qp-agent --dry-sample` 离线核对选中的网卡）。
2. 若主机有双物理网卡只想采公网口，在 `/etc/quietpulse/agent.env` 设置 `QP_IFACE=eth0` 后重启，并在面板编辑弹窗 **「高级设置 → 校准已用流量」** 对齐一次。

### ⑥ 修改重置日或校准已用流量后数值异常
如果面板提示历史不足，系统已保留现有累计。请按云商当期账单，在「编辑节点 → 高级设置 → 校准已用流量」填入已用量。年度周期的起点可能早于小时数据的 180 天保留期。

核对节点 `billing_mode`（如腾讯云轻量应选 `tx_only` 而非 `bidirectional`）、`traffic_unit_base`（`1000` GB vs `1024` GiB）与 `billing_tz_offset_min`（账单时区）。

### ⑦ 自动接入后国内服务器城市名显示为北京/上海总部
为保护隐私，QuietPulse 不让 VPS 外连第三方 GeoIP，而是读取 Cloudflare 边缘自带 GeoIP（国内云商 IP 段常标为公司注册地）。国家代码 `CN` 与国内 `12m` 阈值完全准确，直接在面板编辑 **「位置备注」** 即可。

### ⑧ 运行 `install-agent.sh` 报错 `not a valid Linux ELF binary` 或 `SHA-256 mismatch`
1. 域名叠加了 Cloudflare Access 且未将 `/releases/*` 设为 Bypass（下载到登录页 HTML 被 ELF 校验成功拦截）。
2. 重新编译二进制后未更新 `worker/public/releases/SHA256SUMS.txt` 或忘记 `pnpm run deploy`。
3. 检查：`curl -sSI https://<YOUR_DOMAIN>/releases/qp-agent-linux-amd64` 确认返回 `200` 且非 `text/html`。

### ⑨ 轮换 Token 后节点不再上报
旧版脚本未强制重启运行中的服务。请确认目标机已执行 `sudo systemctl restart qp-agent.service`（Alpine 使用 `rc-service qp-agent restart`）。

### ⑩ 详情弹窗缺少 CPU 型号、Steal %、OOM / TCP 或显示旧版 Agent
在目标主机执行通用无感升级命令：`curl -fsSL https://<YOUR_DOMAIN>/install-agent.sh | sudo sh -s -- --upgrade-only`，1 分钟内字段全部补齐。

### ⑪ 7 天 / 30 天 / 90 天历史图表异常或本地调试 Passkey 失败
- 7 天 / 30 天 / 90 天图表采用 `metrics_hourly` 小时归档 + 实时未归档分钟尾段自动拼接（新部署未跑过整点归档也会自动回退读取 `metrics_raw`，断网跨小时补传即时刷新归档）；也可在面板 **「设置 → 系统」** 点击 **「立即巡检」** 手动触发聚合。
- 本地调试 WebAuthn Passkey 时请用 `http://localhost:8788` 而非 `http://127.0.0.1:8788`（浏览器规范禁止对纯 IP 使用 WebAuthn RP ID）。

### ⑫ Windows PowerShell 5.1 常见操作坑
- PowerShell 5.1 不支持 `&&` / `||`，改用 `;` 并检查 `$LASTEXITCODE`。
- 写入 `SHA256SUMS.txt` 或 `.sh` 脚本务必使用无 BOM UTF-8 与 LF 换行（`\n`）。
- 改动 `worker/web/*` 后务必用 `pnpm run deploy`（勿裸跑 `wrangler deploy`）。

---

## 2. Linux 被监控主机常用诊断命令

```bash
# 1. 服务状态与内存占用（正常 < 15MB / 上限 32MB）
sudo systemctl status qp-agent.service --no-pager -n 10

# 2. 核验零入站监听端口 & 零常驻长连接
sudo ss -tulpn | grep qp-agent || echo "OK: zero inbound ports"
sudo ss -tnp | grep qp-agent || echo "OK: zero persistent connections"

# 3. 核验凭证文件权限（应为 0640 root:qpagent）
sudo ls -la /etc/quietpulse/agent.env

# 4. 核验宿主机网卡及虚拟桥接/TUN 属性
for i in /sys/class/net/*; do
  n=$(basename "$i"); b=no; t=no
  [ -d "$i/bridge" ] && b=yes
  [ -e "$i/tun_flags" ] && t=yes
  echo "$n bridge=$b tun=$t"
done
```

---

## 3. 生产 D1 只读诊断 SQL

在 `worker/` 目录执行：`npx wrangler d1 execute quietpulse-db --remote --command "<SQL>"`

```sql
-- 1. 全节点状态、Agent 版本、计费口径与流量总览
SELECT id, name, status, agent_version, detected_nic, cpu_steal_pct,
       billing_mode, traffic_unit_base, billing_tz_offset_min, current_cycle_key,
       ROUND(cycle_rx_bytes / 1073741824.0, 2) AS rx_gib,
       ROUND(cycle_tx_bytes / 1073741824.0, 2) AS tx_gib,
       monthly_quota_gb, expiry_date, last_seen_at
FROM servers ORDER BY sort_order ASC, created_at ASC;

-- 2. 检查各表行数（验证保留期清理是否正常）
SELECT
  (SELECT COUNT(*) FROM servers) AS servers_cnt,
  (SELECT COUNT(*) FROM metrics_raw) AS raw_cnt,
  (SELECT COUNT(*) FROM metrics_hourly) AS hourly_cnt,
  (SELECT COUNT(*) FROM events) AS events_cnt;

-- 3. 查看最近 20 条事件与投递结果 (1=成功, -1=失败, 0=静默)
SELECT id, ts, server_id, category, severity, title, notified, notify_channel
FROM events ORDER BY ts DESC LIMIT 20;
```

---

## 4. Worker API 路由与鉴权速查

| 路径 | 方法 | 鉴权方式 | 用途 |
| :--- | :--- | :--- | :--- |
| `/install-agent.sh` | `GET` / `HEAD` | 公开 | 动态生成 Linux / OpenWrt / FreeBSD 安装与升级脚本 |
| `/releases/*` | `GET` | 公开静态资产 | 托管 4 平台静态二进制（Linux/FreeBSD × `amd64`/`arm64`）与 `SHA256SUMS.txt` |
| `/api/v1/report` | `POST` | `Bearer <节点Token>` | Agent 60s 心跳与断网批量补传 |
| `/api/v1/enroll` | `POST` | `Bearer <qpe_单次码>` | 单次自动注册建档（原子销毁） |
| `/api/v1/auth/check` | `GET` | 公开（零 D1 读） | 登录态与密码配置状态检查 |
| `/api/v1/auth/login` / `logout` | `POST` | 管理员口令 / 公开 | 签发或清除 `HttpOnly; SameSite=Strict` 会话 |
| `/api/v1/auth/passkey/login-options` / `login-verify` | `POST` | 同源 + 内存限流 + 全局 100 挑战上限 | WebAuthn Passkey 免密登录挑战签发与验签 |
| `/api/v1/auth/passkeys` (`register-*` / `/:id/delete`) | `GET` / `POST` / `DELETE` | 会话 Cookie + 口令二次确认（增删） | 管理、注册与移除硬件 Passkey（最多 5 把） |
| `/api/v1/overview` | `GET` | 会话 Cookie | 全节点热快照、版本与 D1 配额预算 |
| `/api/v1/servers` / `/:id` | `POST` / `PUT` / `DELETE` | 会话 Cookie | 节点增删改、校准流量与时区设置 |
| `/api/v1/servers/:id/history` | `GET` | 会话 Cookie | 读取 `24h`（raw 5m）或 `7d / 30d / 90d`（hourly + live 尾段，含 Isolate 缓存）历史曲线 |
| `/api/v1/servers/:id/mute` | `POST` | 会话 Cookie | 设置或取消节点维护静音窗口（`1h / 6h / 24h`） |
| `/api/v1/servers/:id/rotate-token` | `POST` | 会话 Cookie | 立即轮换单机独立 Token |
| `/api/v1/servers/reorder` | `POST` | 会话 Cookie | 持久化卡片排序 |
| `/api/v1/enroll-tokens` | `GET` / `POST` / `DELETE` | 会话 Cookie | 管理未核销单次接入码 |
| `/api/v1/events` | `GET` | 会话 Cookie | 按类别查询事件与告警流 |
| `/api/v1/settings` | `GET` / `PUT` | 会话 Cookie | 8 通道通知、双语告警模板、持续资源告警与独立上报域名 |
| `/api/v1/notify/test` / `digest` | `POST` | 会话 Cookie | 全通道并行自检 / 立即触发健康汇总周报 |
| `/api/v1/backup/export` / `import` | `GET` / `POST` | 会话 Cookie | 一键脱敏 JSON 配置备份与恢复 |
| `/api/v1/cron/run` | `POST` | 会话 Cookie | 手动触发离线巡检与小时归档 |
| `/api/v1/system/update-check` | `GET` | 会话 Cookie | 边缘匿名只读检查 GitHub 最新稳定版（零浏览器外连、零 D1 消耗，可配 `UPDATE_CHECK_ENABLED=false` 关闭） |
