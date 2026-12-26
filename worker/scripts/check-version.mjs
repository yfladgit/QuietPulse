#!/usr/bin/env node
/**
 * QuietPulse Cross-Module Version Consistency Checker (`pnpm run check:version`).
 * Ensures Worker, Web UI, Go Agent, Website, and Static Demo stay strictly synchronized.
 *
 * Usage:
 *   node scripts/check-version.mjs [--expect v1.5.4] [--require-changelog]
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(__dirname, "..", "..");

export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const VERSION_TARGETS = [
  {
    file: "worker/package.json",
    kind: "json",
    label: "worker/package.json#version",
  },
  {
    file: "website/package.json",
    kind: "json",
    label: "website/package.json#version",
  },
  {
    file: "worker/src/billing.ts",
    kind: "regex",
    label: "worker/src/billing.ts#WORKER_VERSION",
    regex: /export const WORKER_VERSION\s*=\s*"([^"]+)";/,
  },
  {
    file: "worker/web/app.ts",
    kind: "regex",
    label: "worker/web/app.ts#workerVersion",
    regex: /let workerVersion\s*=\s*"([^"]+)";/,
  },
  {
    file: "agent/cmd/qp-agent/main.go",
    kind: "regex",
    label: "agent/cmd/qp-agent/main.go#agentVersion",
    regex: /var agentVersion\s*=\s*"([^"]+)"/,
  },
  {
    file: "website/demo/demo-shim.js",
    kind: "regex",
    label: "website/demo/demo-shim.js#WORKER_VERSION",
    regex: /const WORKER_VERSION\s*=\s*"([^"]+)";/,
  },
];

export function normalizeVersionArg(raw) {
  const cleaned = String(raw || "").trim().replace(/^v/i, "");
  return SEMVER_RE.test(cleaned) ? cleaned : "";
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function readTargetVersion(repoRoot, target) {
  const fullPath = resolve(repoRoot, target.file);
  if (!existsSync(fullPath)) {
    return { ok: false, actual: "", error: `missing file ${target.file}` };
  }
  const raw = readFileSync(fullPath, "utf8");
  if (target.kind === "json") {
    try {
      const parsed = JSON.parse(raw);
      const val = typeof parsed?.version === "string" ? parsed.version.trim() : "";
      if (!val) return { ok: false, actual: "", error: `missing "version" in ${target.file}` };
      return { ok: true, actual: val, error: "" };
    } catch (err) {
      return { ok: false, actual: "", error: `invalid JSON in ${target.file}: ${err.message}` };
    }
  }
  const m = target.regex.exec(raw);
  if (!m || !m[1]) {
    return { ok: false, actual: "", error: `version pattern not found in ${target.file}` };
  }
  return { ok: true, actual: m[1].trim(), error: "" };
}

export function checkVersionConsistency(
  repoRoot = defaultRepoRoot,
  { expectedVersion = "", requireChangelog = false } = {}
) {
  const errors = [];
  const entries = [];

  const canonicalRes = readTargetVersion(repoRoot, VERSION_TARGETS[0]);
  if (!canonicalRes.ok || !SEMVER_RE.test(canonicalRes.actual)) {
    errors.push(
      canonicalRes.error ||
        `invalid canonical semver in ${VERSION_TARGETS[0].file}: "${canonicalRes.actual}"`
    );
    return { ok: false, canonical: canonicalRes.actual, entries, errors };
  }

  let canonical = canonicalRes.actual;
  if (expectedVersion) {
    const normalized = normalizeVersionArg(expectedVersion);
    if (!normalized) {
      errors.push(`invalid --expect version "${expectedVersion}" (expected X.Y.Z)`);
      return { ok: false, canonical, entries, errors };
    }
    if (canonical !== normalized) {
      errors.push(
        `worker/package.json version "${canonical}" does not match expected "${normalized}"`
      );
    }
    canonical = normalized;
  }

  for (const target of VERSION_TARGETS) {
    const res = readTargetVersion(repoRoot, target);
    const matches = res.ok && res.actual === canonical;
    entries.push({
      file: target.file,
      label: target.label,
      expected: canonical,
      actual: res.actual,
      ok: matches,
    });
    if (!res.ok) {
      errors.push(res.error);
    } else if (res.actual !== canonical) {
      errors.push(`${target.label} is "${res.actual}", expected "${canonical}"`);
    }
  }

  if (requireChangelog) {
    const changelogPath = resolve(repoRoot, "CHANGELOG.md");
    if (!existsSync(changelogPath)) {
      errors.push("missing CHANGELOG.md");
    } else {
      const md = readFileSync(changelogPath, "utf8").replace(/\r\n/g, "\n");
      const headingRe = new RegExp(`^##\\s+\\[?v?${escapeRegExp(canonical)}\\]?(?:\\s|$)`, "m");
      if (!headingRe.test(md)) {
        errors.push(`CHANGELOG.md does not contain a "## v${canonical}" release heading`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    canonical,
    entries,
    errors,
  };
}

function main() {
  const args = process.argv.slice(2);
  const expectIdx = args.indexOf("--expect");
  const expectedVersion = expectIdx >= 0 && args[expectIdx + 1] ? args[expectIdx + 1] : "";
  const requireChangelog = args.includes("--require-changelog");

  const res = checkVersionConsistency(defaultRepoRoot, {
    expectedVersion,
    requireChangelog,
  });

  if (!res.ok) {
    console.error("[QuietPulse Version Check] FAILED:");
    for (const err of res.errors) {
      console.error(`  ✗ ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `[QuietPulse Version Check] OK · v${res.canonical} synchronized across ${res.entries.length} targets` +
      (requireChangelog ? " + CHANGELOG.md" : "")
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
