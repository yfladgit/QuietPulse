import { build } from "esbuild";
import { copyFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { emitPwaIconsToDir } from "./pwa-icons.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const webDir = resolve(root, "web");
const pubDir = resolve(root, "public");

mkdirSync(pubDir, { recursive: true });

copyFileSync(resolve(webDir, "index.html"), resolve(pubDir, "index.html"));
copyFileSync(resolve(webDir, "styles.css"), resolve(pubDir, "styles.css"));
if (existsSync(resolve(webDir, "theme-init.js"))) {
  copyFileSync(resolve(webDir, "theme-init.js"), resolve(pubDir, "theme-init.js"));
}
if (existsSync(resolve(webDir, "_headers"))) {
  copyFileSync(resolve(webDir, "_headers"), resolve(pubDir, "_headers"));
}
if (existsSync(resolve(webDir, "favicon.svg"))) {
  copyFileSync(resolve(webDir, "favicon.svg"), resolve(pubDir, "favicon.svg"));
}
if (existsSync(resolve(webDir, "manifest.webmanifest"))) {
  copyFileSync(resolve(webDir, "manifest.webmanifest"), resolve(pubDir, "manifest.webmanifest"));
}
emitPwaIconsToDir(pubDir);

await build({
  entryPoints: [resolve(webDir, "app.ts")],
  outfile: resolve(pubDir, "app.js"),
  bundle: true,
  format: "esm",
  target: ["es2022"],
  minify: true,
  sourcemap: false,
});

console.log("[QuietPulse] Frontend assets & PWA icons built into worker/public/");
