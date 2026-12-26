# 跨平台只读 Agent 接入、升级与管理

QuietPulse 的只读 Agent（`qp-agent`）为纯 Go 标准库编译的静态二进制（`CGO_ENABLED=0`），支持 `linux/amd64`、`linux/arm64`、`freebsd/amd64`、`freebsd/arm64` 及可选 32 位 `linux/armv7`（树莓派 / ARMv7 软路由），安装脚本采用纯 POSIX `/bin/sh`（零 bash 依赖，自动兼容 `curl / wget / uclient-fetch / fetch`），运行在 `qpagent` 无登录低权账号与 32MB 只读沙箱中，零入站监听端口。主机端可直接执行 `/usr/local/bin/qp-agent --version` 或 `--dry-sample` 离线核对采集到的网卡、挂载点、Inode、ROFS 与温度指标（零外联、零密钥暴露）。

## 1. 方式一（推荐）：一键接入新节点（用过即焚）

适合批量快速接入多台 VPS，**零第三方 IP 查询、用完瞬间原子销毁**：

1. 登录面板 → 点击总览工具栏 **`+ 添加节点` →「一键接入命令」**（或直接进入 **「设置 → 节点」**）。
2. （可选）填写节点名称，选择有效期（默认 30 分钟），点击 **生成接入命令**。
3. 在目标主机（Linux / OpenWrt / Alpine / FreeBSD）执行生成的命令：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
  --enroll-key "qpe_<单次接入码>"
```

*（OpenWrt 等无 `curl`/`sudo` 的极简固件可在 root 下直接运行：`wget -qO- https://pulse.example.com/install-agent.sh | sh -s -- --enroll-key "qpe_..."`；FreeBSD 可用 `fetch -qo-`）*

::: info Fail-Closed 执行机制
安装脚本会**先下载并校验 ELF 架构与 SHA-256**，确认二进制完整合法后才向 `/api/v1/enroll` 原子核销接入码（`DELETE ... RETURNING`），避免网络抖动白白消耗接入码。Cloudflare 边缘会根据 `request.cf` 自动判别国内/海外并设定推荐离线阈值（国内 `12m` / 海外 `3m`）。
:::

## 2. 方式二：手动新建节点接入

1. 面板点击 **`+ 添加节点` →「手动配置」**（或在「设置 → 节点」点击 **`+ 手动添加`**），填好显示名称、地区、月流量计费与续费信息（进制、计费时区等可在「高级设置」中调整）。
2. 保存后弹出居中脚本弹窗（含本次明文独立 Token，仅展示一次），复制到目标 VPS 执行：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- \
  --endpoint "https://pulse.example.com/api/v1/report" \
  --token "qp_tokyo_edge_01_xxxx" \
  --interval "60s" \
  --buffer-points 120
```

## 3. 已有节点无感原地升级（全平台通用）

所有已接入机器无论 Linux / FreeBSD 或 `amd64` / `arm64`，运行同一条命令即可平滑升级至最新版 Agent，并**原封不动保留 `/etc/quietpulse/agent.env`**（含独立 Token、优选 IP、Cloudflare Access Token 与多磁盘挂载路径）：

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --upgrade-only
```

## 4. 全平台自适应（systemd / LXC / Alpine / OpenWrt / FreeBSD）

`v1.5.0` 纯 POSIX `/bin/sh` 安装脚本自动检测操作系统、init 管理器与内核权限，彻底告别容器与精简固件报错：

- **systemd 完整沙箱（KVM / 物理机）**：检测到 `CAP_SYS_ADMIN` 时启用完整只读隔离（`ProtectSystem=strict`、`PrivateDevices=yes`、`CapabilityBoundingSet=`、`MemoryMax=32M`、`CPUQuota=5%`）。
- **非特权 LXC / Podman 容器**：读取 `/proc/self/status` `CapEff` 自动识别无 `CAP_SYS_ADMIN`，降级为兼容安全单元（规避 `226/NAMESPACE` 与 `217/USER` 失败），仍保留 `User=qpagent`、`NoNewPrivileges=yes` 与 `MemoryMax=32M` 限制。
- **Alpine Linux (`OpenRC`)**：自动使用 `addgroup -S` / `adduser -S` 建立 `qpagent`，生成无 `source` 注入风险的 `/etc/init.d/qp-agent` 并注册到 `default` 运行级别。
- **OpenWrt / ImmortalWrt (`procd`)**：原生支持无 `bash`/`curl` 软路由固件，生成 `USE_PROCD=1` 守护脚本与自动重启策略。
- **FreeBSD (`rc.d`)**：纯 `sysctl` 与 `NET_RT_IFLIST` 零 cgo 采集（CPU、内存、负载、磁盘与网卡字节），通过 `/usr/local/etc/rc.d/qp_agent` 托管。
- **容器配额 CPU & Working-Set 内存**：若宿主机限制了容器核数/内存，安装时加 `--cgroup-cpu`（或在 `agent.env` 设置 `QP_CGROUP_CPU=1`）即可沿 cgroup v2/v1 祖先链精确识别嵌套容器有效核数与 Working-Set 内存（自动排除 `qp-agent.service` 自身 `32M/5%` 沙箱），并采集容器 `oom_kill`。
- **零外联时钟校准与 ZFS 同池去重**：`v1.5.0` 自动借助心跳响应的 HTTP `Date` 头维护单调时钟偏移补偿，无需外联第三方 NTP 即可纠正主机时钟漂移；多挂载点磁盘采集自动对同一 ZFS Pool 去重并过滤 `trimafs` / `mergerfs` 虚拟聚合挂载。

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

3. **独立上报域名与协议栈锁定**：在面板 **「设置 → 通知」** 底部的「高级：独立上报域名」填写 **上报域名（可选）**（`customReportOrigin`）可让国内备用上报域名与面板访问域名解耦；需要强制走 IPv4 或 IPv6 时传入 `--ip-family v4` / `--ip-family v6`。

## 6. 安全轮换单机 Token

若某台机器的永久 Token 曾在日志或终端外泄：
1. 面板点击对应节点卡片右下角 **`⋯` →「安装 / 升级命令」**（或在「设置 → 节点」点 **「安装 / 升级」**）→ 点击 **「轮换 Token」**（旧 Token 立即作废）。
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
| `--disk-path <path>` | `QP_DISK_PATH` | 监控磁盘挂载点（支持逗号分隔多路径如 `/,/data`，按设备号自动去重） | `/` |
| `--resolve-ip <csv>` | `QP_RESOLVE_IP` | 优选 Cloudflare 边缘 IP（逗号分隔 + DNS 回退） | 空 |
| `--cf-access-id <id>` | `QP_CF_ACCESS_CLIENT_ID` | Cloudflare Access Service Token Client ID | 空 |
| `--cf-access-secret <sec>` | `QP_CF_ACCESS_CLIENT_SECRET` | Cloudflare Access Service Token Client Secret | 空 |
| `--ip-family <mode>` | `QP_IP_FAMILY` | 出站网络协议栈锁定：`auto` / `v4` / `v6` | `auto` |
| `--cgroup-cpu` | `QP_CGROUP_CPU` | 启用容器 cgroup v2/v1 CPU 真实配额统计（`1` 开启） | `0`（关闭） |
| `--binary <path>` | — | 离线安装本地二进制（强制校验 ELF 架构） | 空 |
| `--release-base <url>` | — | 自定义二进制下载基址 | `https://<当前域名>/releases` |
| `--upgrade-only` | — | 无感原地升级二进制与服务文件，保留 `agent.env` | 关闭 |
| `--uninstall` | — | 彻底卸载服务（systemd / OpenRC / procd / FreeBSD rc.d）、二进制与配置 | 关闭 |

## 8. 只读生态小组件与 Dashboard 集成

在面板 **「设置 → 系统 → 只读 API 令牌」** 中可签发可随时吊销的 `qpro_` 只读令牌（支持限定**节点白名单** `allowed_server_ids`，仅暴露指定分组节点），配合仓库内置模板开箱即用：

- **iOS 桌面小组件**：`docs/widgets/quietpulse-scriptable.js`（Scriptable，支持中/小/大号尺寸）
- **macOS 菜单栏插件**：`docs/widgets/quietpulse-swiftbar.1m.sh`（SwiftBar，1 分钟刷新）
- **Homepage Dashboard**：`docs/widgets/homepage-customapi.yaml`（`customapi` 卡片，支持按节点范围令牌独立展示单组/单机）

## 9. 彻底卸载 Agent

```bash
curl -fsSL https://pulse.example.com/install-agent.sh | sudo sh -s -- --uninstall
```

随后在面板对应节点卡片点击 **`⋯` →「编辑节点」→「删除节点」**，即可同步清理 D1 中的主记录与历史时序数据（`events` 审计记录默认保留）。
