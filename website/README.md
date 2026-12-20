# QuietPulse 官网、文档站与零后端交互式静态 Demo

本目录基于 **VitePress** 构建 QuietPulse 官网与分章运维文档，并在构建阶段自动复用 `../worker/web/*` 源码打包产出零后端交互式静态 Demo（`/demo/index.html`）。

## 本地开发与预览

前置依赖：Node.js `>= 22.13`（推荐 `24.x`）、`pnpm >= 9.x`。

```bash
cd website
pnpm install

# 启动本地开发服务器（自动先构建 /demo/）
pnpm run dev

# 构建静态站点（输出至 website/docs/.vitepress/dist/）
pnpm run build

# 预览生产构建产物
pnpm run preview
```

## 托管部署方案（同一份源码双平台兼容）

### 方案 A：GitHub Pages（仓库公开后全自动）

仓库已内置 [`.github/workflows/deploy-pages.yml`](../.github/workflows/deploy-pages.yml)：
1. 将 GitHub 仓库设为 **Public**（或在 GitHub Pro 下直接开启）。
2. 进入仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。
3. 推送到 `main` 分支或手动运行 `Deploy QuietPulse Website & Demo to GitHub Pages` 即可上线（`VITEPRESS_BASE` 自动适配 `*.github.io/QuietPulse/` 或自定义根域名）。

### 方案 B：Cloudflare Pages（私有仓库阶段即可免费上线）

1. 登录 Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git** 选中本仓库。
2. 填写构建参数（无需额外环境变量，`VITEPRESS_BASE` 默认 `/`）：
   - **Root directory**：`website`
   - **Build command**：`pnpm install && pnpm run build`
   - **Build output directory**：`docs/.vitepress/dist`
   - **Environment variable**：`NODE_VERSION=24`

## 重新生成 `1280×640` Social Preview 封面图

封面图同时保存在 `docs/assets/social-preview.png`（便于在 GitHub `Settings → General → Social preview` 上传）与 `website/docs/public/social-preview.png`（用于官网 `og:image`）。如需调整文案或版本号后重新生成（需 Python 3 + Pillow）：

```bash
python scripts/generate-social-preview.py
```
