#!/usr/bin/env node
/**
 * Pre-deploy fail-closed guard (`node scripts/predeploy-check.mjs`).
 * Ensures `worker/wrangler.jsonc` has a valid D1 database_id and, when using static
 * self-hosted `/releases/`, verifies that SHA256SUMS.txt and required Linux binaries exist
 * and match their SHA-256 hashes before `wrangler deploy` runs.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  checkStaticReleaseAssets,
  isPlaceholderDatabaseId,
} from "./deploy-lib.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerRoot = resolve(__dirname, "..");

export function runPredeployCheck(rootDir = workerRoot) {
  const wranglerPath = resolve(rootDir, "wrangler.jsonc");
  if (!existsSync(wranglerPath)) {
    throw new Error(
      "未找到 worker/wrangler.jsonc。首次部署请先运行 `pnpm run setup` 或复制 `wrangler.example.jsonc` 并填写域名与 database_id。"
    );
  }

  const raw = readFileSync(wranglerPath, "utf8");
  const check = checkStaticReleaseAssets({ workerRoot: rootDir, jsoncRaw: raw });

  if (isPlaceholderDatabaseId(check.meta.dbId)) {
    throw new Error(
      "worker/wrangler.jsonc 中的 database_id 仍是占位符，请先创建 D1 并填入有效 UUID（或运行 `pnpm run setup`）。"
    );
  }

  if (check.mode === "external") {
    console.log(`[predeploy] OK · 外部二进制托管模式 (${check.meta.releaseBase})`);
    return check;
  }
  if (check.mode === "edge_proxy") {
    console.log("[predeploy] OK · 边缘按需缓存代理模式 (AGENT_RELEASE_EDGE_PROXY=true)");
    return check;
  }

  if (!check.ok) {
    const details = [
      check.missing.length ? `缺失: ${check.missing.join(", ")}` : "",
      check.mismatched.length ? `校验异常: ${check.mismatched.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("；");

    if (process.env.QP_ALLOW_MISSING_RELEASES === "1") {
      console.warn(`[predeploy] WARN (已由 QP_ALLOW_MISSING_RELEASES=1 放行): ${details}`);
      return check;
    }

    throw new Error(
      `同源托管目录 worker/public/releases/ 资产不完整 (${details})。\n` +
        `请先运行 \`pnpm run upgrade -- --skip-git\` 自动拉取校验预编译二进制，` +
        `或在 wrangler.jsonc 中启用 "AGENT_RELEASE_EDGE_PROXY": "true"（免本地二进制上传）。`
    );
  }

  console.log(
    `[predeploy] OK · 静态同源二进制就绪 (${check.sumsCount} 项哈希校验通过)`
  );
  return check;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runPredeployCheck();
  } catch (err) {
    console.error(`\n[QuietPulse Predeploy Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
