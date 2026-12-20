# Linux 只读 Agent 接入、升级与管理

QuietPulse 的 Linux Agent（`qp-agent`）为纯 Go 标准库编译的静态二进制（`CGO_ENABLED=0`），支持 `linux/amd64` 与 `linux/arm64`，运行在 `qpagent` 无登录低权账号与 32MB 只读沙箱中，零入站监听端口。

## 1. 方式一（推荐）：单次自动接入（用过即焚）

适合批量快速接入多台 VPS，**零第三方 IP 查询、用完瞬间原子销毁**：

1. 登录面板 → 点击工具栏 **`⚡ 单次自动接入`**。
2. （可选）填写预设节点名称，选择未使用有效期（默认 30 分钟），点击 **生成单次接入命令**。
3. 在目标 Linux VPS 执行生成的命令：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo bash -s -- \
  --enroll-key "qpe_<单次接入码>"
```

::: info Fail-Closed 执行机制
安装脚本会**先下载并校验 ELF 架构与 SHA-256**，确认二进制完整合法后才向 `/api/v1/enroll` 原子核销接入码（`DELETE ... RETURNING`），避免网络抖动白白消耗接入码。Cloudflare 边缘会根据 `request.cf` 自动判别国内/海外并设定推荐离线阈值（国内 `12m` / 海外 `3m`）。
:::

## 2. 方式二：手动新建节点接入

1. 面板点击 **「+ 新增服务器」**，填好名称、地区、计费口径、进制、账单时区与到期日。
2. 保存后弹出居中脚本弹窗（含本次明文独立 Token，仅展示一次），复制到目标 VPS 执行：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo bash -s -- \
  --endpoint "https://pulse.example.com/api/v1/report" \
  --token "qp_tokyo_edge_01_xxxx" \
  --interval "60s" \
  --buffer-points 120
```

## 3. 已有节点无感原地升级（全架构通用）

所有已接入机器无论 `amd64` 还是 `arm64`，运行同一条命令即可平滑升级至最新版 Agent，并**原封不动保留 `/etc/quietpulse/agent.env`**（含独立 Token、优选 IP、Cloudflare Access Token 与自定义磁盘路径）：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo bash -s -- --upgrade-only
```

## 4. 非特权容器（LXC / Podman）与 Alpine OpenRC 自适应

`v1.3.0` 安装脚本自动检测宿主机 init 与内核权限，彻底告别容器部署报错：

- **systemd 完整沙箱（KVM / 物理机）**：检测到 `CAP_SYS_ADMIN` 时启用完整只读隔离（`ProtectSystem=strict`、`PrivateDevices=yes`、`CapabilityBoundingSet=`、`MemoryMax=32M`、`CPUQuota=5%`）。
- **非特权 LXC / Podman 容器**：读取 `/proc/self/status` `CapEff` 自动识别无 `CAP_SYS_ADMIN`，降级为兼容安全单元（规避 `226/NAMESPACE` 与 `217/USER` 失败），仍保留 `User=qpagent`、`NoNewPrivileges=yes` 与 `MemoryMax=32M` 限制。
- **Alpine Linux (OpenRC)**：自动使用 `addgroup -S` / `adduser -S` 建立 `qpagent`，生成无 `source` 注入风险的 `/etc/init.d/qp-agent` 并注册到 `default` 运行级别。
- **容器配额 CPU 口径**：若宿主机限制了容器核数，安装时加 `--cgroup-cpu`（或在 `agent.env` 设置 `QP_CGROUP_CPU=1`）即可按 cgroup v2/v1 配额计算真实 CPU 占用。

## 5. 国内服务器特别优化

1. **12 分钟防抖 + 断网补传**：国内节点默认离线告警阈值为 `12 分钟`（`720s`），配合 Agent `120–180` 点内存环形缓存，晚高峰跨境抖动恢复后自动单次批量补传，不误报离线、不丢曲线。
2. **多优选 Cloudflare IP 自动故障切换 + DNS 回退**：在 `/etc/quietpulse/agent.env` 追加逗号分隔的优选 IP（支持方括号 IPv6），全程保留完整 HTTPS SNI 证书校验：

```bash
# /etc/quietpulse/agent.env
QP_RESOLVE_IP=104.16.x.x,172.64.x.x
```

修改后重启服务生效：

```bash
sudo systemctl restart qp-agent.service
# Alpine OpenRC 使用: sudo rc-service qp-agent restart
```

3. **独立上报域名与协议栈锁定**：在面板「系统设置」填写「自定义 Agent 上报域名（`customReportOrigin`）」可让国内备用上报域名与面板访问域名解耦；需要强制走 IPv4 或 IPv6 时传入 `--ip-family v4` / `--ip-family v6`。

## 6. 安全轮换单机 Token

若某台机器的永久 Token 曾在日志或终端外泄：
1. 面板点击对应节点 **「脚本」→「轮换独立 Token」**（旧 Token 立即作废）。
2. 复制新命令并在目标 VPS 执行，脚本会原子更新 `/etc/quietpulse/agent.env`（`0640 root:qpagent`）并自动重启服务。

## 7. `install-agent.sh` 全量参数与 `agent.env` 对照表

> Agent 为纯单向只读进程。在面板修改「上报间隔」或「主网卡」不会远程下发到主机；需编辑 `/etc/quietpulse/agent.env` 或重跑脚本生效。

| CLI 参数 | 对应环境变量 (`agent.env`) | 说明 | 默认值 |
| :--- | :--- | :--- | :--- |
| `--enroll-key <key>` | — | 单次自动接入码（用过即作废，不落盘） | 空 |
| `--token <token>` | `QP_TOKEN` | 节点独立永久 Bearer Token | 必填 |
| `--endpoint <url>` | `QP_ENDPOINT` | Worker 心跳上报接口 URL | `https://<当前域名>/api/v1/report` |
| `--interval <dur>` | `QP_INTERVAL` | 采样与上报间隔（最低 `30s`） | `60s` |
| `--buffer-points <n>` | `QP_BUFFER_POINTS` | 断网内存环形缓冲点数（`10`–`180`） | `120`（约 2 小时） |
| `--iface <csv>` | `QP_IFACE` | 手动指定物理网卡，留空自动排除虚拟接口 | 空（自动） |
| `--disk-path <path>` | `QP_DISK_PATH` | 监控磁盘挂载点 | `/` |
| `--resolve-ip <csv>` | `QP_RESOLVE_IP` | 优选 Cloudflare 边缘 IP（逗号分隔 + DNS 回退） | 空 |
| `--cf-access-id <id>` | `QP_CF_ACCESS_CLIENT_ID` | Cloudflare Access Service Token Client ID | 空 |
| `--cf-access-secret <sec>` | `QP_CF_ACCESS_CLIENT_SECRET` | Cloudflare Access Service Token Client Secret | 空 |
| `--ip-family <mode>` | `QP_IP_FAMILY` | 出站网络协议栈锁定：`auto` / `v4` / `v6` | `auto` |
| `--cgroup-cpu` | `QP_CGROUP_CPU` | 启用容器 cgroup v2/v1 CPU 真实配额统计（`1` 开启） | `0`（关闭） |
| `--binary <path>` | — | 离线安装本地二进制（强制校验 ELF 架构） | 空 |
| `--release-base <url>` | — | 自定义二进制下载基址 | `https://<当前域名>/releases` |
| `--upgrade-only` | — | 无感原地升级二进制与服务文件，保留 `agent.env` | 关闭 |
| `--uninstall` | — | 彻底卸载服务（systemd / OpenRC）、二进制与配置 | 关闭 |

## 8. 彻底卸载 Agent

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo bash -s -- --uninstall
```

随后在面板对应节点点击 **「配置」→「删除节点」**，即可同步清理 D1 中的主记录与历史时序数据（`events` 审计记录默认保留）。
