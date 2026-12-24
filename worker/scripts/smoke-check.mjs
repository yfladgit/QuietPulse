#!/usr/bin/env node
/**
 * QuietPulse Post-Deploy Production Smoke Checker (`pnpm run smoke`).
 * Cross-platform, zero third-party dependencies.
 *
 * Usage:
 *   node scripts/smoke-check.mjs [--url https://pulse.example.com] [--skip-releases] [--redact]
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractWranglerUpgradeMeta, runProductionSmokeCheck } from "./deploy-lib.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerRoot = resolve(__dirname, "..");

async function main() {
  const args = process.argv.slice(2);
  const urlIdx = args.indexOf("--url");
  let targetUrl = urlIdx >= 0 && args[urlIdx + 1] ? args[urlIdx + 1].trim() : "";
  let skipReleases = args.includes("--skip-releases");
  const redactDomain = args.includes("--redact");

  if (!targetUrl) {
    const wranglerPath = resolve(workerRoot, "wrangler.jsonc");
    if (!existsSync(wranglerPath)) {
      throw new Error("未提供 --url 且未找到 worker/wrangler.jsonc");
    }
    const meta = extractWranglerUpgradeMeta(readFileSync(wranglerPath, "utf8"));
    if (!meta.customDomain) {
      throw new Error("未能从 worker/wrangler.jsonc 解析自定义域名，请通过 --url https://... 指定");
    }
    targetUrl = `https://${meta.customDomain}`;
    if (meta.releaseBase) skipReleases = true;
  }

  const res = await runProductionSmokeCheck({
    baseUrl: targetUrl,
    workerRoot,
    skipReleases,
    redactDomain,
  });

  if (!res.ok) {
    throw new Error(
      `线上冒烟未通过 (${res.failed.length}/${res.results.length}): ` +
        res.failed.map((f) => f.name).join(", ")
    );
  }
  console.log(`\n✓ QuietPulse 生产冒烟验收全部通过 (${res.results.length}/${res.results.length})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`\n[QuietPulse Smoke Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
