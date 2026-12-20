import { defineConfig } from "vitepress";

const rawBase = process.env.VITEPRESS_BASE ?? "/";
const normalizedBase = rawBase.startsWith("/") ? rawBase : `/${rawBase}`;
const base = normalizedBase.endsWith("/") ? normalizedBase : `${normalizedBase}/`;
const siteOrigin = (process.env.SITE_ORIGIN ?? "").trim().replace(/\/+$/, "");
const ogImageUrl = `${siteOrigin}${base}social-preview.png`;

export default defineConfig({
  base,
  lang: "zh-CN",
  title: "QuietPulse",
  description:
    "零远控、零入站端口的 Cloudflare Workers + D1 边缘静默 Linux VPS 监控探针 — 60s 无状态短连接、精准账单续算与防挖矿边沿告警。",
  cleanUrls: false,
  lastUpdated: true,
  sitemap: {
    hostname: siteOrigin ? `${siteOrigin}${base}` : "https://yfladgit.github.io/QuietPulse/",
  },

  head: [
    ["meta", { name: "color-scheme", content: "light dark" }],
    ["meta", { name: "theme-color", content: "#070b12" }],
    ["link", { rel: "icon", type: "image/svg+xml", href: `${base}favicon.svg` }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "QuietPulse" }],
    ["meta", { property: "og:title", content: "QuietPulse — 零远控、零入站端口的边缘静默 VPS 探针" }],
    [
      "meta",
      {
        property: "og:description",
        content:
          "基于 Cloudflare Workers + D1 的私有极简 Linux 服务器探针：60s 无状态短连接、零主动拨测、精准月流量续算、防挖矿持续告警，免费套餐稳跑 20+ 节点。",
      },
    ],
    ["meta", { property: "og:image", content: ogImageUrl }],
    ["meta", { property: "og:image:width", content: "1280" }],
    ["meta", { property: "og:image:height", content: "640" }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ["meta", { name: "twitter:image", content: ogImageUrl }],
  ],

  themeConfig: {
    logo: "/favicon.svg",
    siteTitle: "QuietPulse",

    nav: [
      { text: "首页", link: "/" },
      { text: "AI 一键部署", link: "/guide/ai-deploy" },
      { text: "图解部署", link: "/guide/getting-started" },
      {
        text: "运维文档",
        items: [
          { text: "AI Agent 一键部署", link: "/guide/ai-deploy" },
          { text: "图解 0→1 部署指南", link: "/guide/getting-started" },
          { text: "Linux Agent 接入与管理", link: "/guide/agent-setup" },
          { text: "计费口径与防挖矿告警", link: "/guide/billing-and-alerts" },
          { text: "安全架构与红线", link: "/guide/security" },
          { text: "故障排查与速查表", link: "/guide/troubleshooting" },
          { text: "设计哲学与架构取舍", link: "/guide/comparison" },
        ],
      },
      {
        text: "在线 Demo",
        link: "/demo/index.html",
        target: "_blank",
        rel: "noopener",
      },
    ],

    sidebar: {
      "/guide/": [
        {
          text: "入门与部署",
          items: [
            { text: "AI Agent 一键部署（推荐）", link: "/guide/ai-deploy" },
            { text: "图解 0→1 免费部署指南", link: "/guide/getting-started" },
            { text: "Linux Agent 接入与管理", link: "/guide/agent-setup" },
          ],
        },
        {
          text: "核心能力与架构",
          items: [
            { text: "计费口径、告警与 D1 配额", link: "/guide/billing-and-alerts" },
            { text: "安全架构与红线设计", link: "/guide/security" },
            { text: "设计哲学与架构取舍", link: "/guide/comparison" },
          ],
        },
        {
          text: "运维与排障",
          items: [{ text: "高频故障排查与诊断速查", link: "/guide/troubleshooting" }],
        },
        {
          text: "免部署体验",
          items: [
            {
              text: "打开零后端交互式 Demo",
              link: "/demo/index.html",
              target: "_blank",
              rel: "noopener",
            },
          ],
        },
      ],
    },

    search: {
      provider: "local",
      options: {
        translations: {
          button: {
            buttonText: "搜索文档",
            buttonAriaLabel: "搜索 QuietPulse 文档",
          },
          modal: {
            noResultsText: "未找到匹配内容",
            resetButtonTitle: "清除搜索条件",
            footer: {
              selectText: "选择",
              navigateText: "切换",
              closeText: "关闭",
            },
          },
        },
      },
    },

    outline: {
      level: [2, 3],
      label: "本页目录",
    },

    docFooter: {
      prev: "上一章",
      next: "下一章",
    },

    lastUpdated: {
      text: "最近更新",
    },

    darkModeSwitchLabel: "主题外观",
    lightModeSwitchTitle: "切换为浅色主题",
    darkModeSwitchTitle: "切换为深色主题",
    sidebarMenuLabel: "文档目录",
    returnToTopLabel: "返回顶部",

    socialLinks: [{ icon: "github", link: "https://github.com/yfladgit/QuietPulse" }],

    footer: {
      message: "基于 MIT 协议开源 · 零远控 · 零入站端口 · 零第三方运行时依赖",
      copyright: "QuietPulse (静默脉搏) — Precision Edge Telemetry on Cloudflare Workers + D1",
    },
  },
});
