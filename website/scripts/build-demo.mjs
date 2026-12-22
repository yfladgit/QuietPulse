import { build } from "esbuild";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { emitPwaIconsToDir } from "../../worker/scripts/pwa-icons.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const websiteRoot = resolve(__dirname, "..");
const repoRoot = resolve(websiteRoot, "..");
const webDir = resolve(repoRoot, "worker", "web");
const demoSrcDir = resolve(websiteRoot, "demo");
const outDir = resolve(websiteRoot, "docs", "public", "demo");

mkdirSync(outDir, { recursive: true });

// 1. Copy unmodified static assets from worker/web/
for (const asset of ["styles.css", "theme-init.js", "favicon.svg"]) {
  const src = resolve(webDir, asset);
  if (!existsSync(src)) {
    throw new Error(`[QuietPulse Demo] Missing source asset: ${src}`);
  }
  copyFileSync(src, resolve(outDir, asset));
}
emitPwaIconsToDir(outDir);

// Rewrite manifest.webmanifest to relative subpath URLs so PWA install & icons never 404 under /QuietPulse/demo/
const manifestSrc = resolve(webDir, "manifest.webmanifest");
if (!existsSync(manifestSrc)) {
  throw new Error(`[QuietPulse Demo] Missing source asset: ${manifestSrc}`);
}
const manifest = JSON.parse(readFileSync(manifestSrc, "utf8"));
manifest.start_url = "./index.html";
manifest.scope = "./";
if (Array.isArray(manifest.icons)) {
  manifest.icons = manifest.icons.map((ic) => ({
    ...ic,
    src: typeof ic.src === "string" && ic.src.startsWith("/") ? `.${ic.src}` : ic.src,
  }));
}
writeFileSync(
  resolve(outDir, "manifest.webmanifest"),
  `${JSON.stringify(manifest, null, 2)}\n`,
  "utf8"
);
for (const ic of manifest.icons || []) {
  const iconFile = resolve(outDir, ic.src);
  if (!existsSync(iconFile)) {
    throw new Error(`[QuietPulse Demo] Missing manifest icon: ${iconFile}`);
  }
}

// 2. Copy zero-backend demo shim & ribbon styles
for (const demoFile of ["demo-shim.js", "demo-ribbon.css"]) {
  const src = resolve(demoSrcDir, demoFile);
  if (!existsSync(src)) {
    throw new Error(`[QuietPulse Demo] Missing demo file: ${src}`);
  }
  copyFileSync(src, resolve(outDir, demoFile));
}

// 3. Transform worker/web/index.html to portable relative paths + external demo shim (zero inline scripts)
let html = readFileSync(resolve(webDir, "index.html"), "utf8");

const replacements = [
  ['<script src="/theme-init.js"></script>', '<script src="./theme-init.js"></script>'],
  ['<link rel="icon" type="image/svg+xml" href="/favicon.svg" />', '<link rel="icon" type="image/svg+xml" href="./favicon.svg" />'],
  ['<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png" />', '<link rel="apple-touch-icon" sizes="180x180" href="./apple-touch-icon.png" />'],
  ['<link rel="manifest" href="/manifest.webmanifest" />', '<link rel="manifest" href="./manifest.webmanifest" />'],
  [
    '<link rel="stylesheet" href="/styles.css" />',
    '<link rel="stylesheet" href="./styles.css" />\n  <link rel="stylesheet" href="./demo-ribbon.css" />',
  ],
  [
    "<title>QuietPulse — 边缘静默探针</title>",
    '<meta name="description" content="QuietPulse 零后端交互式静态演示：免部署体验 6 节点 90 天交互式双曲线、浅/深色主题、拖拽排序与告警流。" />\n  <title>QuietPulse 交互式演示 — 边缘静默探针</title>',
  ],
  [
    '<script type="module" src="/app.js"></script>',
    '<script src="./demo-shim.js"></script>\n  <script type="module" src="./app.js"></script>',
  ],
];

for (const [from, to] of replacements) {
  if (!html.includes(from)) {
    throw new Error(`[QuietPulse Demo] Expected marker not found in worker/web/index.html: ${from}`);
  }
  html = html.replace(from, to);
}

// Sanitize static dev-password notices from Demo HTML so static crawlers / view-source never see production credential hints
html = html
  .replace(
    /<div id="auth-dev-banner" class="qp-banner qp-banner-warn" hidden>[\s\S]*?<\/div>/,
    '<div id="auth-dev-banner" class="qp-banner qp-banner-warn" hidden></div>'
  )
  .replace(
    /<span id="dev-warn-text">[\s\S]*?<\/span>/,
    '<span id="dev-warn-text"></span>'
  );

if (html.includes("quietpulse-dev-admin") || html.includes("ADMIN_PASSWORD")) {
  throw new Error("[QuietPulse Demo] Demo HTML still contains dev-password strings after sanitization");
}

writeFileSync(resolve(outDir, "index.html"), html, "utf8");

// 4. Bundle the real worker/web/app.ts directly into docs/public/demo/app.js
await build({
  entryPoints: [resolve(webDir, "app.ts")],
  outfile: resolve(outDir, "app.js"),
  bundle: true,
  format: "esm",
  target: ["es2022"],
  minify: true,
  sourcemap: false,
});

console.log("[QuietPulse] Built zero-backend interactive static Demo into website/docs/public/demo/");
