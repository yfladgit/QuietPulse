---
layout: home

hero:
  name: QuietPulse
  text: 零远控、零入站端口的边缘静默探针
  tagline: 基于 Cloudflare Workers + D1 的私有极简 Linux VPS 监控 — 60s 无状态短连接、精准月流量续算、防挖矿边沿告警，免费套餐稳跑 20+ 节点。
  image:
    src: /favicon.svg
    alt: QuietPulse 静默脉搏脉冲徽标
  actions:
    - theme: brand
      text: ⚡ 在线体验交互 Demo
      link: /demo/index.html
      target: _blank
      rel: noopener
    - theme: alt
      text: 5 分钟免费部署
      link: /guide/getting-started
    - theme: alt
      text: GitHub 仓库
      link: https://github.com/yfladgit/QuietPulse

features:
  - icon: 🛡️
    title: 零远控 · 零入站 · 零主动拨测
    details: Go 只读静态二进制（CGO_ENABLED=0），无 WebSSH、无远程执行、无自动更新、不监听端口、不外连第三方 GeoIP，宿主机默认运行在 qpagent 32MB 只读沙箱。
  - icon: 📡
    title: 60s 无状态短连接与断网补传
    details: 显式关闭 Keep-Alive，发完即断；国内机晚高峰跨境抖动时内存环形缓存 120–180 点（2–3 小时），恢复后单次批量补传，历史曲线与月流量零丢失。
  - icon: 📊
    title: 精准月流量续算与超售透视
    details: 自动排除 Docker/WAF 网桥、TUN、WireGuard、VXLAN 虚拟接口；支持单节点 1000 GB / 1024 GiB、自定义账单时区、排除总流量池、CPU Steal % 与容器 cgroup CPU。
  - icon: 🔔
    title: 多通道边沿告警与防挖矿监测
    details: 支持 CF 原生邮件、Resend、Brevo、企微 Webhook 与 Telegram Bot 并行推送（AES-256-GCM 加密）；内置防挖矿 CPU 持续高载、爆盘与 Swap 压力边沿告警。
  - icon: 🐧
    title: systemd / LXC / Alpine 全兼容
    details: 安装脚本强校验 ELF 架构与 SHA-256，自动检测无 CAP_SYS_ADMIN 的非特权 LXC/Podman 容器规避 226/NAMESPACE，原生支持 Alpine OpenRC 与 --upgrade-only 无感升级。
  - icon: 🧩
    title: 零依赖原生面板与脱敏备份
    details: 纯 TypeScript + SVG + CSS，严格 script-src 'self' CSP、原生 dialog、light-dark() 主题、FLIP 拖拽/键盘排序与一键脱敏 JSON 配置迁移。
---

<HomeShowcase />
