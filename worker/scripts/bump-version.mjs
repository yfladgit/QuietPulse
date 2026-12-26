#!/usr/bin/env node
/**
 * QuietPulse Single-Command Version Bumper (`pnpm run version:bump -- 1.5.4`).
 * Atomically updates all synchronized version constants across Worker, Web UI, Go Agent,
 * Website, and Static Demo, then verifies alignment with check-version.mjs.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  VERSION_TARGETS,
  checkVersionConsistency,
  normalizeVersionArg,
} from "./check-version.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = resolve(__dirname, "..", "..");

function replaceJsonVersion(raw, nextVersion) {
  const re = /("version"\s*:\s*")([^"]+)(")/;
  if (!re.test(raw)) {
    throw new Error('Could not locate "version" field');
  }
  return raw.replace(re, `$1${nextVersion}$3`);
}

function replaceRegexVersion(raw, target, nextVersion) {
  const m = target.regex.exec(raw);
  if (!m || !m[1]) {
    throw new Error(`Could not locate version anchor in ${target.file}`);
  }
  const fullMatch = m[0];
  const updatedMatch = fullMatch.replace(`"${m[1]}"`, `"${nextVersion}"`);
  return raw.slice(0, m.index) + updatedMatch + raw.slice(m.index + fullMatch.length);
}

export function bumpProjectVersion(repoRoot = defaultRepoRoot, rawVersion, { dryRun = false } = {}) {
  const nextVersion = normalizeVersionArg(rawVersion);
  if (!nextVersion) {
    throw new Error(`Invalid semver version "${rawVersion}" (expected X.Y.Z, e.g. 1.5.4)`);
  }

  const plannedWrites = [];
  for (const target of VERSION_TARGETS) {
    const fullPath = resolve(repoRoot, target.file);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing version target file: ${target.file}`);
    }
    const raw = readFileSync(fullPath, "utf8");
    let next =
      target.kind === "json"
        ? replaceJsonVersion(raw, nextVersion)
        : replaceRegexVersion(raw, target, nextVersion);

    if (target.file === "website/demo/demo-shim.js") {
      next = next.replace(
        /(Intercepts \/api\/v1\/\* in browser memory so the authentic v)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?( QuietPulse)/,
        `$1${nextVersion}$2`
      );
    }

    plannedWrites.push({ file: target.file, fullPath, content: next, changed: next !== raw });
  }

  if (!dryRun) {
    for (const item of plannedWrites) {
      if (item.changed) {
        writeFileSync(item.fullPath, item.content, "utf8");
      }
    }
    const verify = checkVersionConsistency(repoRoot, { expectedVersion: nextVersion });
    if (!verify.ok) {
      throw new Error(`Post-bump version check failed: ${verify.errors.join("; ")}`);
    }
  }

  return {
    version: nextVersion,
    files: plannedWrites.map((w) => ({ file: w.file, changed: w.changed })),
  };
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const versionArg = args.find((a) => !a.startsWith("-")) || "";
  if (!versionArg) {
    console.error("Usage: pnpm run version:bump -- <X.Y.Z> [--dry-run]");
    process.exit(1);
  }

  const res = bumpProjectVersion(defaultRepoRoot, versionArg, { dryRun });
  const prefix = dryRun ? "[dry-run] " : "";
  console.log(`${prefix}[QuietPulse Version Bump] -> v${res.version}`);
  for (const f of res.files) {
    console.log(`  ${f.changed ? "✓ updated" : "- unchanged"} ${f.file}`);
  }
  console.log(
    `\nNext: add a "## v${res.version} (YYYY-MM-DD)" section to CHANGELOG.md, update doc version callouts if needed, and verify with \`pnpm run check:version -- --require-changelog\`.`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    console.error(`[QuietPulse Version Bump Error] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
