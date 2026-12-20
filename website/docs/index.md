---
layout: home

hero:
  name: QuietPulse
  text: 零远控、零入站端口的边缘静默探针
  tagline: 基于 Cloudflare Workers + D1 的私有极简服务器监控（Linux / OpenWrt / Alpine / FreeBSD）— 60s 无状态短连接、精准月流量续算、Passkey 免密解锁与 8 通道边沿告警，免费套餐稳跑 20+ 节点。
  image:
    src: /favicon.svg
    alt: QuietPulse 静默脉搏脉冲徽标
  actions:
    - theme: brand
      text: 在线体验交互 Demo
      link: /demo/index.html
      target: _blank
      rel: noopener
    - theme: alt
      text: AI Agent 一键部署
      link: /guide/ai-deploy
    - theme: alt
      text: 图解部署指南
      link: /guide/getting-started

features:
  - icon: 🛡️
    title: 零远控 · 零入站 · 零主动拨测
    details: Go 只读静态二进制（CGO_ENABLED=0），无 WebSSH、无远程执行、无自动更新、不监听端口、不外连第三方 GeoIP，宿主机默认运行在 qpagent 32MB 只读沙箱。
  - icon: 📡
    title: 60s 无状态短连接与断网补传
    details: 显式关闭 Keep-Alive，发完即断；停机前自动补采终态流量增量，国内机晚高峰抖动时内存环形缓存 120–180 点（2–3 小时），恢复后单次批量补传零丢数。
  - icon: 📊
    title: 精准月流量续算、OOM 与 FinOps
    details: 自动排除 Docker/WAF/WireGuard/VXLAN 虚拟接口；支持单节点 1000/1024 进制、自定义时区历史回溯重算、CPU Steal %、内核 OOM 告警、双栈 TCP、多挂载点与多币种 FinOps 折算。
  - icon: 🔔
    title: 8 通道加密推送、维护静音与周报
    details: 支持 CF 邮件 / Resend / Brevo 与企微、Telegram、Bark、飞书、钉钉、Discord、Ntfy 并行推送（AES-256-GCM 加密）；支持维护静音窗、中英双语模板与每周健康周报。
  - icon: 🐧
    title: systemd / LXC / Alpine / OpenWrt / FreeBSD
    details: 纯 POSIX /bin/sh 安装脚本兼容 curl/wget/fetch，强校验 ELF 架构与 SHA-256，全覆盖 systemd（含非特权 LXC/Podman）、OpenRC、OpenWrt procd 与 FreeBSD rc.d，支持 --upgrade-only 无感升级。
  - icon: 🧩
    title: WebAuthn Passkey · 双语 PWA · 一键升级
    details: 零框架纯 TypeScript + SVG + CSS，内置原生 Passkey 硬件免密解锁、中/英双语切换、可安装 PWA、strict CSP、FLIP 排序、pnpm run upgrade 一键升级与脱敏 JSON 备份。
---

<HomeShowcase />
