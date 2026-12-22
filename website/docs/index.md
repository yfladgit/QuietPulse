---
layout: home

hero:
  name: QuietPulse
  text: 零远控、零入站的边缘静默服务器探针
  tagline: 托管在 Cloudflare Workers + D1 的私有监控：只读短连接上报、精准月流量计费与 8 通道告警。
  image:
    src: /favicon.svg
    alt: QuietPulse 脉冲徽标
  actions:
    - theme: brand
      text: 在线体验交互 Demo
      link: /demo/index.html
      target: _blank
      rel: noopener
    - theme: alt
      text: 快速部署
      link: /guide/getting-started

features:
  - title: 只读单向推送
    details: Go 静态二进制，无 WebSSH、无远程执行、不监听端口、不发主动拨测。
  - title: 精准账单与边沿告警
    details: 1000/1024 进制、独立计费时区、OOM / CPU 持续高载与 8 通道加密通知。
  - title: 零中心机运维
    details: 直接跑在 Cloudflare 免费套餐（Workers + D1），支持 Passkey 免密解锁与脱敏备份。
---

<HomeShowcase />
