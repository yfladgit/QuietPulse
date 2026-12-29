import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  billing,
  bumpVersionHelper,
  checkVersionHelper,
  createTestD1,
  deployLib,
  installer,
  releases,
  repoRoot,
  root,
  runInstallerShell,
  setupHelper,
  upgradeHelper,
  webCsv,
  webFormat,
  workerEntry,
} from "./helpers/harness.mjs";

test("buildAgentInstallScript enforces fail-closed SHA-256, preserves host env vars, supports --upgrade-only, and tightens systemd sandbox", () => {
  const script = installer.buildAgentInstallScript("https://pulse.example.com", {});
  assert.ok(script.includes("systemctl enable qp-agent.service"));
  assert.ok(script.includes("systemctl restart qp-agent.service"));
  assert.ok(!script.includes("systemctl enable --now qp-agent.service"));
  assert.ok(script.includes("SHA256SUMS.txt"));
  assert.ok(script.includes("\\x7fELF"));
  assert.ok(script.includes("--skip-checksum"));
  assert.ok(script.includes("--upgrade-only"));
  assert.ok(script.includes("openssl dgst -sha256"));
  assert.ok(script.includes("mktemp /usr/local/bin/.qp-agent.XXXXXX"));
  assert.ok(script.includes("umask 0027"));
  assert.ok(script.includes("QP_RESOLVE_IP"));
  assert.ok(script.includes("QP_DISK_PATH"));
  assert.ok(script.includes("CapabilityBoundingSet="));
  assert.ok(script.includes("RestrictAddressFamilies=AF_INET AF_INET6 AF_NETLINK AF_UNIX"));
});

test("Web UI DOM integrity: every static ID and querySelector/querySelectorAll selector across worker/web/*.ts matches index.html", () => {
  const html = readFileSync(resolve(root, "web/index.html"), "utf-8");
  const webDir = resolve(root, "web");
  const webTsFiles = readdirSync(webDir)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  assert.ok(webTsFiles.includes("app.ts"), "expected worker/web/app.ts to exist");

  const combinedSrc = webTsFiles
    .map((f) => readFileSync(resolve(webDir, f), "utf-8"))
    .join("\n");
  // charts.ts injects its own dynamic SVG IDs at runtime; verify static HTML IDs across all other modules
  const staticDomSrc = webTsFiles
    .filter((f) => f !== "charts.ts")
    .map((f) => readFileSync(resolve(webDir, f), "utf-8"))
    .join("\n");

  // 1. Every $("id") and document.getElementById("literal") must exist in index.html
  const idRefs = new Set();
  for (const m of staticDomSrc.matchAll(/\$\("([^"]+)"\)/g)) idRefs.add(m[1]);
  for (const m of staticDomSrc.matchAll(/document\.getElementById\("([^"]+)"\)/g)) idRefs.add(m[1]);
  assert.ok(idRefs.size >= 80, `expected >= 80 DOM ID refs, got ${idRefs.size}`);
  for (const id of idRefs) {
    assert.ok(
      html.includes(`id="${id}"`),
      `worker/web/*.ts references DOM id="${id}" which does not exist in web/index.html`
    );
  }

  // 2. Every static document.querySelector / querySelectorAll selector across worker/web/*.ts must match index.html
  const selectorLiterals = new Set();
  for (const m of combinedSrc.matchAll(
    /document\s*\.\s*querySelector(?:All)?(?:<[^>]+>)?\(\s*(?:'([^']+)'|"([^"]+)")\s*\)/g
  )) {
    selectorLiterals.add(m[1] || m[2]);
  }
  assert.ok(
    selectorLiterals.size >= 8,
    `expected >= 8 static querySelector/querySelectorAll selectors, got ${selectorLiterals.size}`
  );

  // Validate each static selector has corresponding elements in index.html
  const expectedMatchers = {
    'meta[name="color-scheme"]': { re: /<meta\b[^>]*name="color-scheme"/g, min: 1 },
    '[focusgroup~="menu"]': { re: /\bfocusgroup="menu\b[^"]*"/g, min: 2 },
    '[role="tab"][data-tab]': { re: /<button\b[^>]*role="tab"[^>]*data-tab="/g, min: 3 },
    '[role="tab"][data-subtab]': { re: /<button\b[^>]*role="tab"[^>]*data-subtab="/g, min: 3 },
    "[data-filter]": { re: /\bdata-filter="/g, min: 4 },
    ".range-pill": { re: /\bclass="[^"]*\brange-pill\b[^"]*"/g, min: 4 },
    ".ev-pill": { re: /\bclass="[^"]*\bev-pill\b[^"]*"/g, min: 4 },
    "[data-toggle-secret]": { re: /\bdata-toggle-secret="/g, min: 2 },
    "[data-en]": { re: /\bdata-en="/g, min: 10 },
    "[data-en-ph]": { re: /\bdata-en-ph="/g, min: 3 },
    "[data-en-title]": { re: /\bdata-en-title="/g, min: 0 },
    "[data-en-aria]": { re: /\bdata-en-aria="/g, min: 1 },
    "[data-orig-label]": { re: /\bdata-orig-label="/g, min: 0 },
    ".qp-dialog-x": { re: /\bclass="[^"]*\bqp-dialog-x\b[^"]*"/g, min: 2 },
    "th[data-sort-col]": { re: /<th\b[^>]*data-sort-col="/g, min: 6 },
    "button.qp-th-sort": { re: /<button\b[^>]*class="[^"]*\bqp-th-sort\b[^"]*"/g, min: 6 },
  };
  for (const sel of selectorLiterals) {
    const matcher = expectedMatchers[sel];
    assert.ok(
      matcher,
      `unverified static selector "${sel}" found in worker/web/*.ts — add a structural matcher in installer-deploy-ui.test.mjs to prevent silent dead-click regressions`
    );
    const count = (html.match(matcher.re) || []).length;
    assert.ok(
      count >= matcher.min,
      `selector "${sel}" matched only ${count} element(s) in index.html (expected >= ${matcher.min})`
    );
  }

  // 3. WAI-ARIA regression check: node cards must NOT put role="button" on <article> wrapping nested <button>s
  assert.ok(
    !/<article\b[^>]*class="qp-node-card"[^>]*role="button"/.test(combinedSrc),
    'qp-node-card <article> must not declare role="button" around nested interactive <button> controls'
  );
});

test("v1.3.0 Installer & HEAD route: HEAD 200 no-store, LXC CAP_SYS_ADMIN fallback, OpenRC Alpine, ELF e_machine check, and new flags", async () => {
  const db = createTestD1();
  const env = { DB: db };

  const headResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/install-agent.sh", { method: "HEAD" }),
    env
  );
  assert.equal(headResp.status, 200);
  assert.equal(headResp.headers.get("Cache-Control"), "no-store");
  assert.equal(await headResp.text(), "");

  const getResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/install-agent.sh", { method: "GET" }),
    env
  );
  assert.equal(getResp.status, 200);
  const script = await getResp.text();
  assert.ok(script.includes('export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'));
  assert.ok(script.includes("--retry 3 --retry-delay 2 --retry-connrefused"));
  assert.ok(script.includes("verify_elf_binary"));
  assert.ok(script.includes("3e00") && script.includes("b700"));
  assert.ok(script.includes("has_cap_sys_admin") && script.includes("0x200000"));
  assert.ok(script.includes("226/NAMESPACE"));
  assert.ok(script.includes("/etc/init.d/qp-agent") && script.includes("#!/sbin/openrc-run"));
  assert.ok(script.includes("QP_CF_ACCESS_CLIENT_ID") && script.includes("--cf-access-id"));
  assert.ok(script.includes("QP_IP_FAMILY") && script.includes("--ip-family"));
  assert.ok(script.includes("QP_CGROUP_CPU") && script.includes("--cgroup-cpu"));
});

test("Web i18n integrity: every STATIC_ID_HTML and PLACEHOLDER_MAP key in i18n.ts exists in web/index.html", () => {
  const html = readFileSync(resolve(root, "web/index.html"), "utf-8");
  const i18nSrc = readFileSync(resolve(root, "web/i18n.ts"), "utf-8");
  const keyMatches = [...i18nSrc.matchAll(/^\s*"([a-z0-9-]+)":\s*\{/gm)].map((m) => m[1]);
  assert.ok(keyMatches.length >= 60, `expected >= 60 i18n DOM keys, got ${keyMatches.length}`);
  for (const id of keyMatches) {
    assert.ok(
      html.includes(`id="${id}"`),
      `web/i18n.ts translates DOM id="${id}" which does not exist in web/index.html`
    );
  }
});

test("POSIX sh installer supports Linux systemd/OpenRC, OpenWrt procd, FreeBSD rc.d, and wget/fetch fallback without bashisms", async () => {
  const db = createTestD1();
  const env = { DB: db };
  const resp = await workerEntry.fetch(new Request("https://pulse.example.com/install-agent.sh"), env);
  assert.equal(resp.status, 200);
  const script = await resp.text();

  assert.ok(script.startsWith("#!/bin/sh\n"), "installer must use portable #!/bin/sh shebang");
  assert.ok(!script.includes("[[ "), "installer must not contain bash [[ ... ]] conditionals");
  assert.ok(!script.includes("CURL_AUTH_ARGS=("), "installer must not contain bash array syntax");
  assert.ok(script.includes("USE_PROCD=1") && script.includes("/etc/rc.common"), "must support OpenWrt procd");
  assert.ok(script.includes("/usr/local/etc/rc.d/qp_agent") && script.includes("freebsd_rc"), "must support FreeBSD rc.d");
  assert.ok(script.includes("wget -q") && script.includes("fetch -q"), "must fall back cleanly to wget / FreeBSD fetch");
  assert.ok(script.includes('BIN_NAME="qp-agent-${OS_SLUG}-${ARCH}"'), "must select Linux or FreeBSD static binary");
});

test("batch upgrade stops on failure and uses only supported Agent options", (t) => {
  const command = webFormat.buildBatchUpgradeCommand("https://pulse.example.com");
  assert.doesNotMatch(command, /qp-agent\s+--version/);
  const mocks = [
    'set +e',
    'ssh() { echo "host $1"; [ "$failure" != ssh ] && (eval "$2"); }',
    'curl() { [ "$failure" = empty ] && return 0; echo "installer"; [ "$failure" != download ]; }',
    'sudo() { read -r script && [ "$script" = installer ] && [ "$*" = "sh -s -- --upgrade-only" ] && [ "$failure" != install ]; }',
    'PATH=/no-external-commands',
  ];
  for (const failure of ["none", "ssh", "empty", "download", "install"]) {
    const result = runInstallerShell(t, [...mocks, "failure=" + failure, command]);
    if (!result) return;
    assert.equal(result.status === 0, failure === "none", result.stderr);
    assert.ok(result.stdout.includes("host host1"));
    assert.equal(result.stdout.includes("host host2"), failure === "none");
  }
});

// Expand the installer's service templates with the same nounset mode as /bin/sh.
// Variables belonging to the init system must survive until the service starts.
for (const [init, header] of [["OpenRC", "#!/sbin/openrc-run"], ["FreeBSD", "#!/bin/sh\n# PROVIDE: qp_agent"]]) {
  test(`installer renders a working ${init} service under set -u`, (t) => {
    const script = installer.buildAgentInstallScript("https://pulse.example.com", {});
    const template = [...script.matchAll(/<<EOF\n([\s\S]*?)\nEOF\n/g)].find(([, body]) => body.startsWith(header));
    assert.ok(template, `Missing ${init} service template`);
    const render = runInstallerShell(t, [
      "AGENT_BIN=/usr/local/bin/qp-agent", "QP_USER=qpagent", "QP_GROUP=qpagent", "cat " + template[0],
    ]);
    if (!render) return;
    assert.equal(render.status, 0, render.stderr);
    const service = render.stdout;
    assert.ok(service.includes("/usr/local/bin/qp-agent"));
    if (init === "OpenRC") {
      assert.ok(service.includes('pidfile="/run/${RC_SVCNAME}.pid"'));
      assert.ok(service.includes('command_user="qpagent:qpagent"'));
      assert.ok(service.includes('key="${line%%=*}"'));
      assert.ok(service.includes('val="${line#*=}"'));
      assert.ok(service.includes('export "${key}=${val}"'));
    } else {
      assert.ok(service.includes(': ${qp_agent_enable:="YES"}'));
      assert.ok(service.includes('pidfile="/var/run/${name}.pid"'));
      assert.ok(service.includes('-P ${pidfile} -u qpagent'));
      assert.ok(service.includes('run_rc_command "$1"'));
    }
  });
}

test("v1.5.1: /releases/* edge-cache proxy respects static precedence, whitelist, redirect SSRF guard, ELF validation & caching", async () => {
  const mkValidElf64 = (eMachine = 62) => {
    const b = new Uint8Array(128);
    b[0] = 0x7f;
    b[1] = 0x45;
    b[2] = 0x4c;
    b[3] = 0x46;
    b[4] = 2; // ELF64
    b[5] = 1; // little-endian
    b[18] = eMachine & 0xff;
    b[19] = (eMachine >> 8) & 0xff;
    return b;
  };
  const validSums =
    `${"a".repeat(64)}  qp-agent-linux-amd64\n` +
    `${"b".repeat(64)}  qp-agent-linux-arm64\n`;

  const cacheStore = new Map();
  const mockCache = {
    async match(req) {
      const k = typeof req === "string" ? req : req.url;
      const hit = cacheStore.get(k);
      if (!hit) return undefined;
      return new Response(hit.buf.slice(), {
        status: hit.status,
        headers: new Headers(hit.headers),
      });
    },
    async put(req, resp) {
      const k = typeof req === "string" ? req : req.url;
      const buf = new Uint8Array(await resp.arrayBuffer());
      cacheStore.set(k, {
        status: resp.status,
        headers: Array.from(resp.headers.entries()),
        buf,
      });
    },
  };

  let fetchCount = 0;
  const baseEnv = {
    DB: null,
    ASSETS: {
      async fetch() {
        return new Response("Not Found", { status: 404 });
      },
    },
    AGENT_RELEASE_EDGE_PROXY: "true",
  };

  // 1. Static asset hit ALWAYS wins with 0 upstream fetches
  const staticEnv = {
    ...baseEnv,
    ASSETS: {
      async fetch() {
        return new Response(validSums, { status: 200 });
      },
    },
  };
  const rStatic = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    staticEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => {
        fetchCount++;
        return new Response("should not call", { status: 500 });
      },
    }
  );
  assert.equal(rStatic.status, 200);
  assert.equal(fetchCount, 0);

  // 2. Disabled proxy returns 404 with 0 fetches
  const rDisabled = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    { ...baseEnv, AGENT_RELEASE_EDGE_PROXY: "" },
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => {
        fetchCount++;
        return new Response("nope", { status: 500 });
      },
    }
  );
  assert.equal(rDisabled.status, 404);
  assert.equal(fetchCount, 0);

  // 3. Whitelist blocks arbitrary filenames, path traversal & non-GET/HEAD methods
  for (const badPath of ["/releases/evil.bin", "/releases/../secret", "/releases/sub/SHA256SUMS.txt"]) {
    const rBad = await releases.handleReleaseAssetRequest(
      new Request(`https://pulse.example.com${badPath}`),
      badPath,
      "GET",
      baseEnv,
      undefined,
      {
        cache: mockCache,
        fetchFn: async () => {
          fetchCount++;
          return new Response("nope", { status: 200 });
        },
      }
    );
    assert.equal(rBad.status, 404);
  }
  assert.equal(fetchCount, 0);

  const rPost = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt", { method: "POST" }),
    "/releases/SHA256SUMS.txt",
    "POST",
    baseEnv,
    undefined,
    { cache: mockCache }
  );
  assert.equal(rPost.status, 405);

  // 4. Rejects SSRF redirect to non-GitHub host and does NOT cache
  const rSsrf = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.example/pwn" } }),
    }
  );
  assert.equal(rSsrf.status, 502);
  assert.equal(cacheStore.size, 0);

  // 5. Rejects HTML/corrupt binary (invalid ELF magic) and does NOT cache
  const rBadElf = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => new Response("<html>not an elf</html>", { status: 200 }),
    }
  );
  assert.equal(rBadElf.status, 502);
  assert.equal(cacheStore.size, 0);

  // 6. Valid GitHub -> objects.githubusercontent.com redirect with valid ELF64 serves & populates edge cache
  const elfBytes = mkValidElf64(62);
  const seenUrls = [];
  const rElf1 = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async (u) => {
        fetchCount++;
        seenUrls.push(String(u));
        if (String(u).startsWith("https://github.com/")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://objects.githubusercontent.com/releases/qp-agent-linux-amd64" },
          });
        }
        return new Response(elfBytes, { status: 200 });
      },
    }
  );
  assert.equal(rElf1.status, 200);
  assert.equal(rElf1.headers.get("X-QuietPulse-Release-Source"), "edge-proxy");
  assert.match(rElf1.headers.get("Cache-Control") || "", /immutable/);
  assert.equal(seenUrls[0], `https://github.com/yfladgit/QuietPulse/releases/download/v${billing.WORKER_VERSION}/qp-agent-linux-amd64`);
  assert.equal((await rElf1.arrayBuffer()).byteLength, elfBytes.byteLength);
  const fetchCountAfterFirst = fetchCount;

  // 7. Subsequent GET & HEAD hit edge-cache with 0 upstream fetches
  const rElf2 = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64"),
    "/releases/qp-agent-linux-amd64",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => {
        fetchCount++;
        return new Response("should hit cache", { status: 500 });
      },
    }
  );
  assert.equal(rElf2.status, 200);
  assert.equal(rElf2.headers.get("X-QuietPulse-Release-Source"), "edge-cache");
  assert.equal((await rElf2.arrayBuffer()).byteLength, elfBytes.byteLength);
  assert.equal(fetchCount, fetchCountAfterFirst);

  const rElfHead = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/qp-agent-linux-amd64", { method: "HEAD" }),
    "/releases/qp-agent-linux-amd64",
    "HEAD",
    baseEnv,
    undefined,
    { cache: mockCache }
  );
  assert.equal(rElfHead.status, 200);
  assert.equal(rElfHead.headers.get("Content-Length"), String(elfBytes.byteLength));
  assert.equal((await rElfHead.arrayBuffer()).byteLength, 0);

  // 8. Valid & malformed SHA256SUMS.txt handling
  const rBadSums = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => new Response("not valid checksums", { status: 200 }),
    }
  );
  assert.equal(rBadSums.status, 502);

  const rGoodSums = await releases.handleReleaseAssetRequest(
    new Request("https://pulse.example.com/releases/SHA256SUMS.txt"),
    "/releases/SHA256SUMS.txt",
    "GET",
    baseEnv,
    undefined,
    {
      cache: mockCache,
      fetchFn: async () => new Response(validSums, { status: 200 }),
    }
  );
  assert.equal(rGoodSums.status, 200);
  assert.equal(await rGoodSums.text(), validSums);
});

test("v1.5.1: deploy-lib, wrangler.example.jsonc defaults, setup builder, predeploy guard & smoke checker", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");

  // 1. wrangler.example.jsonc defaults to ALERT_EMAIL_PROVIDER=none and omits active send_email binding
  const exRaw = readFileSync(resolve(root, "wrangler.example.jsonc"), "utf8");
  const exParsed = deployLib.parseJsoncText(exRaw);
  assert.equal(exParsed.vars.ALERT_EMAIL_PROVIDER, "none");
  assert.equal(exParsed.send_email, undefined);

  // 2. setupHelper.sanitizeCustomDomain & buildWranglerJsonc produce valid JSONC across all 3 modes
  assert.equal(setupHelper.sanitizeCustomDomain("https://Pulse.Example.COM/foo"), "pulse.example.com");
  assert.equal(setupHelper.sanitizeCustomDomain("not a domain!"), "");
  for (const mode of ["static", "edge_proxy", "github"]) {
    const gen = setupHelper.buildWranglerJsonc({
      domain: "pulse.example.org",
      dbId: "11111111-2222-4333-8444-555555555555",
      releaseMode: mode,
    });
    const meta = deployLib.extractWranglerUpgradeMeta(gen);
    assert.equal(meta.customDomain, "pulse.example.org");
    assert.equal(meta.edgeProxy, mode === "edge_proxy");
    assert.equal(Boolean(meta.releaseBase), mode === "github");
    assert.equal(deployLib.parseJsoncText(gen).send_email, undefined);
  }

  // 3. ELF64 validator catches wrong architecture & accepts x86_64/arm64
  const mkElf = (machine) => {
    const b = Buffer.alloc(128, 0);
    b[0] = 0x7f;
    b[1] = 0x45;
    b[2] = 0x4c;
    b[3] = 0x46;
    b[4] = 2;
    b[5] = 1;
    b.writeUInt16LE(machine, 18);
    return b;
  };
  assert.equal(deployLib.validateElfBinary(mkElf(62), "qp-agent-linux-amd64").ok, true);
  assert.equal(deployLib.validateElfBinary(mkElf(183), "qp-agent-linux-arm64").ok, true);
  assert.equal(deployLib.validateElfBinary(mkElf(183), "qp-agent-linux-amd64").ok, false);
  assert.equal(deployLib.validateElfBinary(Buffer.from("<html>"), "qp-agent-linux-amd64").ok, false);

  // 4. checkStaticReleaseAssets fail-closed in static mode, passes in edge_proxy / external / valid static
  const sandboxRoot = mkdtempSync(join(tmpdir(), "qp-predeploy-"));
  try {
    const staticCfg = setupHelper.buildWranglerJsonc({
      domain: "pulse.example.org",
      dbId: "11111111-2222-4333-8444-555555555555",
      releaseMode: "static",
    });
    const edgeCfg = setupHelper.buildWranglerJsonc({
      domain: "pulse.example.org",
      dbId: "11111111-2222-4333-8444-555555555555",
      releaseMode: "edge_proxy",
    });

    const cMissing = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: staticCfg });
    assert.equal(cMissing.ok, false);
    assert.ok(cMissing.missing.includes("SHA256SUMS.txt"));

    const cEdge = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: edgeCfg });
    assert.equal(cEdge.ok, true);
    assert.equal(cEdge.mode, "edge_proxy");

    // Populate valid static binaries & hashes
    const relDir = resolve(sandboxRoot, "public", "releases");
    mkdirSync(relDir, { recursive: true });
    const amd = mkElf(62);
    const arm = mkElf(183);
    const hAmd = createHash("sha256").update(amd).digest("hex");
    const hArm = createHash("sha256").update(arm).digest("hex");
    writeFileSync(resolve(relDir, "qp-agent-linux-amd64"), amd);
    writeFileSync(resolve(relDir, "qp-agent-linux-arm64"), arm);
    writeFileSync(
      resolve(relDir, "SHA256SUMS.txt"),
      `${hAmd}  qp-agent-linux-amd64\n${hArm}  qp-agent-linux-arm64\n`,
      "utf8"
    );
    const cValid = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: staticCfg });
    assert.equal(cValid.ok, true);
    assert.equal(cValid.sumsCount, 2);

    // Corrupt one binary -> fails closed
    writeFileSync(resolve(relDir, "qp-agent-linux-amd64"), Buffer.concat([amd, Buffer.from([1])]));
    const cCorrupt = deployLib.checkStaticReleaseAssets({ workerRoot: sandboxRoot, jsoncRaw: staticCfg });
    assert.equal(cCorrupt.ok, false);
    assert.equal(cCorrupt.mismatched.length, 1);
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true });
  }

  // 5. runProductionSmokeCheck passes against mock healthy endpoints
  const mockSmoke = await deployLib.runProductionSmokeCheck({
    baseUrl: "https://pulse.example.org",
    redactDomain: true,
    fetchFn: async (u, init = {}) => {
      const p = new URL(String(u)).pathname;
      const m = (init.method || "GET").toUpperCase();
      if (p === "/") {
        return new Response("<!doctype html>", {
          status: 200,
          headers: {
            "X-Frame-Options": "DENY",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy": "default-src 'self'; script-src 'self'",
          },
        });
      }
      if (p === "/api/v1/auth/check") {
        return Response.json(
          { ok: true, authenticated: false, password_configured: true, default_dev_password: false },
          { status: 200, headers: { "Cache-Control": "no-store" } }
        );
      }
      if (p.startsWith("/api/v1/auth/logout") && m === "POST") {
        return new Response("Forbidden", { status: 403 });
      }
      if (p.startsWith("/api/")) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (p === "/install-agent.sh" && m === "HEAD") {
        return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
      }
      if (p === "/theme-init.js") {
        return new Response("/* theme */", { status: 200 });
      }
      if (p === "/releases/SHA256SUMS.txt") {
        return new Response(
          `${"a".repeat(64)}  qp-agent-linux-amd64\n${"b".repeat(64)}  qp-agent-linux-arm64\n`,
          { status: 200 }
        );
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  assert.equal(mockSmoke.ok, true);
  assert.equal(mockSmoke.results.length, 6);
});

test("v1.5.4: Windows proxy parser, curl safeguards, bounded download & integrity retry", async () => {
  const { createHash } = await import("node:crypto");
  const { existsSync, mkdirSync, readdirSync, writeFileSync } = await import("node:fs");

  // 1. Strict Windows WinINET ProxyServer parsing & injection rejection
  assert.equal(deployLib.parseWindowsProxyServer("127.0.0.1:10808"), "http://127.0.0.1:10808");
  assert.equal(deployLib.parseWindowsProxyServer("https://proxy.local:8443"), "https://proxy.local:8443");
  assert.equal(deployLib.parseWindowsProxyServer("[::1]:10808"), "http://[::1]:10808");
  assert.equal(
    deployLib.parseWindowsProxyServer("http=127.0.0.1:8080;https=127.0.0.1:10808;socks=127.0.0.1:10809"),
    "http://127.0.0.1:10808"
  );
  assert.equal(deployLib.parseWindowsProxyServer("socks=127.0.0.1:10808"), "");
  for (const bad of [
    "",
    "127.0.0.1:10808; calc.exe",
    "user:pass@127.0.0.1:10808",
    "file:///etc/passwd",
    "127.0.0.1:0",
    "127.0.0.1:99999",
    "127.0.0.1:10808/path",
    '"127.0.0.1:10808"',
  ]) {
    assert.equal(deployLib.parseWindowsProxyServer(bad), "", `must reject malformed proxy: ${bad}`);
  }

  // 2. Windows system proxy detector & hint formatting
  assert.equal(deployLib.detectWindowsSystemProxy({ platform: "linux" }), "");
  const regEnabled = deployLib.detectWindowsSystemProxy({
    platform: "win32",
    spawnFn: () => ({
      status: 0,
      stdout: "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n",
    }),
  });
  assert.equal(regEnabled, "http://127.0.0.1:10808");
  const regDisabled = deployLib.detectWindowsSystemProxy({
    platform: "win32",
    spawnFn: () => ({
      status: 0,
      stdout: "    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:10808\r\n",
    }),
  });
  assert.equal(regDisabled, "");

  const hintMissingNodeFlag = deployLib.formatProxyHint({
    env: { HTTPS_PROXY: "http://127.0.0.1:10808" },
    platform: "win32",
  });
  assert.match(hintMissingNodeFlag, /NODE_USE_ENV_PROXY=1/);
  assert.equal(
    deployLib.formatProxyHint({
      env: { HTTPS_PROXY: "http://127.0.0.1:10808", NODE_USE_ENV_PROXY: "1" },
      platform: "win32",
    }),
    ""
  );
  const hintWinSystem = deployLib.formatProxyHint({
    env: {},
    platform: "win32",
    systemProxy: "127.0.0.1:10808",
  });
  assert.match(hintWinSystem, /\$env:HTTPS_PROXY="http:\/\/127\.0\.0\.1:10808"/);
  assert.match(hintWinSystem, /\$env:NODE_USE_ENV_PROXY="1"/);

  // 3. buildChildEnvWithProxy propagates NODE_USE_ENV_PROXY=1 only when appropriate
  const childWithProxy = deployLib.buildChildEnvWithProxy({ HTTPS_PROXY: "http://127.0.0.1:10808" });
  assert.equal(childWithProxy.NODE_USE_ENV_PROXY, "1");
  const childExplicitZero = deployLib.buildChildEnvWithProxy({
    HTTPS_PROXY: "http://127.0.0.1:10808",
    NODE_USE_ENV_PROXY: "0",
  });
  assert.equal(childExplicitZero.NODE_USE_ENV_PROXY, "0");
  const childNoProxy = deployLib.buildChildEnvWithProxy({});
  assert.equal(childNoProxy.NODE_USE_ENV_PROXY, undefined);

  // 4. fetchViaCurlFallback enforces HTTPS-only, `--` separator, and maxBytes cap
  let spawnCalls = 0;
  for (const unsafeUrl of ["http://example.com/bin", "file:///etc/passwd", "-o /tmp/evil"]) {
    const res = deployLib.fetchViaCurlFallback(unsafeUrl, 30, {
      spawnFn: () => {
        spawnCalls++;
        return { status: 0, stdout: Buffer.from("nope") };
      },
    });
    assert.equal(res, null);
  }
  assert.equal(spawnCalls, 0, "unsafe URLs must be rejected before invoking curl");

  let capturedCurlArgs = [];
  const okCurl = deployLib.fetchViaCurlFallback("https://github.com/yfladgit/QuietPulse/releases/download/v1.5.4/SHA256SUMS.txt", 90, {
    maxBytes: 2048,
    spawnFn: (_bin, args) => {
      capturedCurlArgs = args;
      return { status: 0, stdout: Buffer.from("hello") };
    },
  });
  assert.equal(okCurl.toString("utf8"), "hello");
  const sepIdx = capturedCurlArgs.indexOf("--");
  assert.ok(sepIdx > 0 && capturedCurlArgs[sepIdx + 1]?.startsWith("https://"));
  assert.ok(capturedCurlArgs.includes("--connect-timeout"));
  assert.ok(capturedCurlArgs.includes("--max-filesize"));

  const oversizeCurl = deployLib.fetchViaCurlFallback("https://github.com/yfladgit/QuietPulse/releases/download/v1.5.4/bin", 30, {
    maxBytes: 1024,
    spawnFn: () => ({ status: 0, stdout: Buffer.alloc(1025, 1) }),
  });
  assert.equal(oversizeCurl, null);

  // 5. fetchBufferWithRetry prefers curl when proxy env is set without NODE_USE_ENV_PROXY=1,
  // enforces maxBytes cap on Content-Length & streaming body, and appends proxy hint on failure
  let earlyCurlCalls = 0;
  const earlyProxyBuf = await deployLib.fetchBufferWithRetry(
    "https://github.com/yfladgit/QuietPulse/releases/download/v1.5.4/SHA256SUMS.txt",
    {
      retries: 1,
      env: { HTTPS_PROXY: "http://127.0.0.1:10808" },
      curlFallbackFn: () => {
        earlyCurlCalls++;
        return Buffer.from("proxied-via-curl");
      },
    }
  );
  assert.equal(earlyCurlCalls, 1, "proxy env without NODE_USE_ENV_PROXY=1 must use curl immediately");
  assert.equal(earlyProxyBuf.toString("utf8"), "proxied-via-curl");

  await assert.rejects(
    () =>
      deployLib.fetchBufferWithRetry("https://example.com/huge", {
        retries: 2,
        maxBytes: 100,
        fetchFn: async () =>
          new Response("x".repeat(200), { status: 200, headers: { "Content-Length": "200" } }),
      }),
    /响应体超过大小上限/
  );
  await assert.rejects(
    () =>
      deployLib.fetchBufferWithRetry("https://example.com/stream-huge", {
        retries: 2,
        maxBytes: 64,
        fetchFn: async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(40));
                controller.enqueue(new Uint8Array(40));
                controller.close();
              },
            }),
            { status: 200 }
          ),
      }),
    /响应体超过大小上限/
  );
  await assert.rejects(
    () =>
      deployLib.fetchBufferWithRetry("https://example.com/down", {
        retries: 1,
        env: {},
        platform: "win32",
        systemProxy: "127.0.0.1:10808",
        fetchFn: async () => {
          throw new Error("fetch failed");
        },
      }),
    /\$env:HTTPS_PROXY="http:\/\/127\.0\.0\.1:10808"/
  );

  // 6. downloadAndVerifyBinaries retries transient SHA-256 corruption and fails closed when persistent
  const mkElf = (machine, padByte = 0) => {
    const b = Buffer.alloc(128, padByte);
    b[0] = 0x7f;
    b[1] = 0x45;
    b[2] = 0x4c;
    b[3] = 0x46;
    b[4] = 2;
    b[5] = 1;
    b.writeUInt16LE(machine, 18);
    return b;
  };
  const goodAmd = mkElf(62, 7);
  const badAmd = mkElf(62, 9); // valid ELF header, wrong payload/hash
  const goodArm = mkElf(183, 5);
  const sums =
    `${createHash("sha256").update(goodAmd).digest("hex")}  qp-agent-linux-amd64\n` +
    `${createHash("sha256").update(goodArm).digest("hex")}  qp-agent-linux-arm64\n`;

  const sandboxRetry = mkdtempSync(join(tmpdir(), "qp-dl-retry-"));
  try {
    let amdCalls = 0;
    const dl = await deployLib.downloadAndVerifyBinaries({
      workerRoot: sandboxRetry,
      tag: "v1.5.4",
      integrityRetries: 2,
      fetchFn: async (u) => {
        const s = String(u);
        if (s.endsWith("/SHA256SUMS.txt")) return new Response(sums, { status: 200 });
        if (s.endsWith("/qp-agent-linux-amd64")) {
          amdCalls++;
          return new Response(amdCalls === 1 ? badAmd : goodAmd, { status: 200 });
        }
        if (s.endsWith("/qp-agent-linux-arm64")) return new Response(goodArm, { status: 200 });
        return new Response("Not Found", { status: 404 });
      },
    });
    assert.equal(amdCalls, 2, "must automatically retry once after transient hash mismatch");
    assert.equal(dl.count, 2);
    assert.equal(
      readFileSync(resolve(sandboxRetry, "public", "releases", "qp-agent-linux-amd64")).equals(goodAmd),
      true
    );
  } finally {
    rmSync(sandboxRetry, { recursive: true, force: true });
  }

  const sandboxFail = mkdtempSync(join(tmpdir(), "qp-dl-fail-"));
  try {
    await assert.rejects(
      () =>
        deployLib.downloadAndVerifyBinaries({
          workerRoot: sandboxFail,
          tag: "v1.5.4",
          integrityRetries: 1,
          fetchFn: async (u) => {
            const s = String(u);
            if (s.endsWith("/SHA256SUMS.txt")) return new Response(sums, { status: 200 });
            if (s.endsWith("/qp-agent-linux-amd64")) return new Response(badAmd, { status: 200 });
            return new Response("Not Found", { status: 404 });
          },
        }),
      /SHA-256 校验不匹配/
    );
    const relDir = resolve(sandboxFail, "public", "releases");
    assert.equal(existsSync(resolve(relDir, "qp-agent-linux-amd64")), false);
    assert.equal(
      readdirSync(relDir).some((n) => n.includes(".tmp.")),
      false,
      "no stray temp files left on failure"
    );
  } finally {
    rmSync(sandboxFail, { recursive: true, force: true });
  }

  // 7. Test suite discovery lists all split domain test files and excludes helpers
  const discovered = deployLib.listWorkerTestFiles(root);
  assert.ok(discovered.length >= 5, `expected >=5 domain test files, got ${discovered.length}`);
  assert.ok(discovered.every((f) => f.startsWith("test/") && f.endsWith(".test.mjs")));
  assert.equal(discovered.some((f) => f.includes("harness")), false);
});

test("v1.5.4: cross-module version checker, bump roundtrip & Go Agent read-only flags", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");

  // 1. Live repository version consistency passes
  const liveRes = checkVersionHelper.checkVersionConsistency(repoRoot);
  assert.equal(liveRes.ok, true, `Repo version mismatch: ${liveRes.errors.join("; ")}`);
  assert.equal(liveRes.entries.length, checkVersionHelper.VERSION_TARGETS.length);

  // 2. Sandbox drift detection, changelog check, and bump roundtrip
  const sandbox = mkdtempSync(join(tmpdir(), "qp-ver-"));
  try {
    const writeRel = (rel, content) => {
      const full = resolve(sandbox, rel);
      mkdirSync(resolve(full, ".."), { recursive: true });
      writeFileSync(full, content, "utf8");
    };
    writeRel("worker/package.json", '{\n  "name": "quietpulse-worker",\n  "version": "1.5.3"\n}\n');
    writeRel("website/package.json", '{\n  "name": "quietpulse-website",\n  "version": "1.5.3"\n}\n');
    writeRel("worker/src/billing.ts", 'export const WORKER_VERSION = "1.5.3";\n');
    writeRel("worker/web/app.ts", 'let workerVersion = "1.5.3";\n');
    writeRel("agent/cmd/qp-agent/main.go", 'var agentVersion = "1.5.3"\n');
    writeRel(
      "website/demo/demo-shim.js",
      '/* Intercepts /api/v1/* in browser memory so the authentic v1.5.3 QuietPulse */\nconst WORKER_VERSION = "1.5.3";\n'
    );
    writeRel("CHANGELOG.md", "# 更新日志\n\n## v1.5.3 (2026-12-25)\n\n- init\n");

    assert.equal(checkVersionHelper.checkVersionConsistency(sandbox, { requireChangelog: true }).ok, true);

    // Simulate drift in Go Agent
    writeRel("agent/cmd/qp-agent/main.go", 'var agentVersion = "1.5.2"\n');
    const drifted = checkVersionHelper.checkVersionConsistency(sandbox);
    assert.equal(drifted.ok, false);
    assert.ok(drifted.errors.some((e) => e.includes("agentVersion")));

    // Invalid semver rejected fail-closed
    assert.throws(() => bumpVersionHelper.bumpProjectVersion(sandbox, "1.5; rm -rf /"), /Invalid semver/);

    // Bump to v2.3.4 synchronizes every target + demo comment
    const bumped = bumpVersionHelper.bumpProjectVersion(sandbox, "v2.3.4");
    assert.equal(bumped.version, "2.3.4");
    assert.equal(checkVersionHelper.checkVersionConsistency(sandbox, { expectedVersion: "v2.3.4" }).ok, true);
    assert.match(readFileSync(resolve(sandbox, "website/demo/demo-shim.js"), "utf8"), /authentic v2\.3\.4 QuietPulse/);
    // Missing CHANGELOG section caught by --require-changelog
    const missingLog = checkVersionHelper.checkVersionConsistency(sandbox, { requireChangelog: true });
    assert.equal(missingLog.ok, false);
    assert.ok(missingLog.errors.some((e) => e.includes("CHANGELOG.md")));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }

  // 3. Go Agent source check: --version and --dry-sample exit before requiring credentials & never leak tokens
  const agentMain = readFileSync(resolve(repoRoot, "agent", "cmd", "qp-agent", "main.go"), "utf8");
  const verIdx = agentMain.indexOf("if *showVersion {");
  const dryIdx = agentMain.indexOf("if *drySample {");
  const reqIdx = agentMain.indexOf("--endpoint (QP_ENDPOINT) and --token (QP_TOKEN) are required");
  assert.ok(verIdx > 0 && dryIdx > 0 && reqIdx > 0, "expected --version, --dry-sample, and required credential check");
  assert.ok(verIdx < reqIdx && dryIdx < reqIdx, "--version and --dry-sample must execute before credential check");
  const dryStruct = /type drySampleOutput struct \{[\s\S]*?\}/.exec(agentMain)?.[0] || "";
  assert.ok(dryStruct.length > 0 && !/token|secret/i.test(dryStruct), "drySampleOutput must not contain secrets");
});

test("v1.6.0 M4: optional linux-armv7 ELF32 verification, release whitelist, and installer arch detection", (t) => {
  // 1. Release asset whitelist includes optional qp-agent-linux-armv7
  assert.ok(
    Object.prototype.hasOwnProperty.call(releases.RELEASE_ASSET_WHITELIST, "qp-agent-linux-armv7"),
    "RELEASE_ASSET_WHITELIST must include qp-agent-linux-armv7"
  );
  assert.ok(deployLib.OPTIONAL_EXTRA_BINARIES.includes("qp-agent-linux-armv7"));

  // 2. deployLib.validateElfBinary accepts ELF32 LE EM_ARM(40) ONLY for linux-armv7 and rejects mismatches
  const makeElf = (elfClass, machine) => {
    const b = Buffer.alloc(64);
    b[0] = 0x7f;
    b[1] = 0x45;
    b[2] = 0x4c;
    b[3] = 0x46;
    b[4] = elfClass; // 1 = ELF32, 2 = ELF64
    b[5] = 1; // little-endian
    b.writeUInt16LE(machine, 18);
    return b;
  };

  assert.equal(deployLib.validateElfBinary(makeElf(1, 40), "qp-agent-linux-armv7").ok, true);
  assert.equal(deployLib.validateElfBinary(makeElf(2, 40), "qp-agent-linux-armv7").ok, false);
  assert.equal(deployLib.validateElfBinary(makeElf(1, 62), "qp-agent-linux-armv7").ok, false);
  assert.equal(deployLib.validateElfBinary(makeElf(1, 40), "qp-agent-linux-amd64").ok, false);
  assert.equal(deployLib.validateElfBinary(makeElf(2, 62), "qp-agent-linux-amd64").ok, true);

  // 3. Installer script supports armv7l/armv7/armhf and validates ELF32 class=01 + e_machine=2800 in POSIX sh
  const script = installer.buildAgentInstallScript("https://pulse.example.com", {});
  assert.ok(script.includes('armv7l|armv7|armhf) ARCH="armv7" ;;'));
  assert.ok(script.includes('armv7) expected_class="01"; expected_machine="2800" ;;'));

  // Extract verify_elf_binary function and execute it against real synthetic ELF32/ELF64 files in POSIX sh
  const fnMatch = /verify_elf_binary\(\) \{[\s\S]*?\n\}/.exec(script);
  assert.ok(fnMatch, "verify_elf_binary function must exist in installer script");
  const sandbox = mkdtempSync(join(tmpdir(), "qp-elf-"));
  try {
    const armv7Path = join(sandbox, "armv7.bin").replace(/\\/g, "/");
    const amd64Path = join(sandbox, "amd64.bin").replace(/\\/g, "/");
    writeFileSync(armv7Path, makeElf(1, 40));
    writeFileSync(amd64Path, makeElf(2, 62));

    const res = runInstallerShell(t, [
      fnMatch[0],
      `verify_elf_binary "${armv7Path}" armv7`,
      `verify_elf_binary "${amd64Path}" amd64`,
      `if verify_elf_binary "${amd64Path}" armv7 2>/dev/null; then exit 99; fi`,
      `if verify_elf_binary "${armv7Path}" amd64 2>/dev/null; then exit 98; fi`,
      "echo ELF_SH_OK",
    ]);
    if (res) {
      assert.equal(res.status, 0, res.stderr);
      assert.ok(res.stdout.includes("ELF_SH_OK"));
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("v1.7.0 M1: pure-frontend traffic burn-rate forecast (day-1 guard & rolling/monthly) and 8-way overview sort", () => {
  const GB = 1024 ** 3;
  // Cycle started 2026-06-01 00:00 UTC+8 (= 2026-05-31 16:00 UTC)
  const cycleStartSec = Math.floor(Date.UTC(2026, 4, 31, 16, 0, 0) / 1000);

  const mkSrv = (overrides = {}) => ({
    id: "srv-1",
    name: "Srv-1",
    region_code: "JP",
    region_label: "Tokyo",
    is_domestic: false,
    token_hint: "qp_...",
    sort_order: 10,
    primary_nic: "",
    billing_mode: "bidirectional",
    billing_reset_day: 1,
    billing_cycle_type: "monthly",
    billing_cycle_days: 30,
    billing_anchor_date: "",
    monthly_quota_gb: 1000,
    traffic_unit_base: 1024,
    billing_tz_offset_min: 480,
    cycle_key: "2026-06-01",
    cycle_rx_bytes: 0,
    cycle_tx_bytes: 0,
    cycle_billable_bytes: 0,
    traffic_pct: 0,
    days_until_reset: 20,
    expiry_date: "",
    days_until_expiry: null,
    price_label: "",
    offline_threshold_sec: 180,
    report_interval_sec: 60,
    notes: "",
    status: "online",
    os_info: "Debian 12",
    kernel_info: "6.1",
    arch: "amd64",
    cpu_cores: 2,
    boot_id: "b1",
    uptime_sec: 3600,
    cpu_pct: 10,
    load_1: 0.2,
    load_5: 0.2,
    mem_used_bytes: 1 * GB,
    mem_total_bytes: 4 * GB,
    swap_used_bytes: 0,
    swap_total_bytes: 0,
    disk_used_bytes: 10 * GB,
    disk_total_bytes: 50 * GB,
    rx_rate_bps: 1000,
    tx_rate_bps: 1000,
    detected_nic: "eth0",
    sparkline: [],
    last_seen_at: cycleStartSec + 10 * 86400,
    offline_since: 0,
    ...overrides,
  });

  // 1. Day-1 anti-glitch guard: 12h elapsed & 5% used -> null
  assert.equal(
    webFormat.computeTrafficBurnForecast(
      mkSrv({ cycle_billable_bytes: 50 * GB, traffic_pct: 5 }),
      cycleStartSec + 12 * 3600
    ),
    null
  );
  // 12h elapsed BUT >= 20% already consumed -> allowed to warn!
  const earlySpike = webFormat.computeTrafficBurnForecast(
    mkSrv({ cycle_billable_bytes: 250 * GB, traffic_pct: 25 }),
    cycleStartSec + 12 * 3600
  );
  assert.ok(earlySpike && earlySpike.isAtRisk && earlySpike.projectedPct > 105);

  // Pending node -> null
  assert.equal(
    webFormat.computeTrafficBurnForecast(
      mkSrv({ status: "pending", cycle_billable_bytes: 600 * GB, traffic_pct: 60 }),
      cycleStartSec + 10 * 86400
    ),
    null
  );

  // 10 days into 30-day June cycle, 50% used -> projected 150%, ~10d to cap, isAtRisk = true
  const risky = webFormat.computeTrafficBurnForecast(
    mkSrv({ cycle_billable_bytes: 500 * GB, traffic_pct: 50 }),
    cycleStartSec + 10 * 86400
  );
  assert.ok(risky);
  assert.equal(risky.projectedPct, 150);
  assert.equal(risky.daysToCap, 10);
  assert.equal(risky.isAtRisk, true);

  // 15 days into 30-day cycle, 40% used -> projected 80%, not at risk (<= 105%)
  const safe = webFormat.computeTrafficBurnForecast(
    mkSrv({ cycle_billable_bytes: 400 * GB, traffic_pct: 40 }),
    cycleStartSec + 15 * 86400
  );
  assert.ok(safe);
  assert.equal(safe.projectedPct, 80);
  assert.equal(safe.isAtRisk, false);

  // Rolling 20-day cycle: 5 days elapsed, 40% used -> projected 160%
  const rolling = webFormat.computeTrafficBurnForecast(
    mkSrv({
      billing_cycle_type: "rolling_days",
      billing_cycle_days: 20,
      cycle_billable_bytes: 400 * GB,
      traffic_pct: 40,
    }),
    cycleStartSec + 5 * 86400
  );
  assert.ok(rolling);
  assert.equal(rolling.projectedPct, 160);
  assert.equal(rolling.isAtRisk, true);

  // 2. 8-way sorting engine verification
  const nowSec = cycleStartSec + 10 * 86400;
  const sA = mkSrv({
    id: "a",
    sort_order: 10,
    status: "online",
    cpu_pct: 20,
    mem_used_bytes: 3 * GB,
    disk_used_bytes: 45 * GB,
    rx_rate_bps: 500_000,
    tx_rate_bps: 500_000,
    cycle_billable_bytes: 200 * GB,
    traffic_pct: 20,
    days_until_expiry: null,
  });
  const sB = mkSrv({
    id: "b",
    sort_order: 20,
    status: "offline",
    cpu_pct: 95,
    cycle_billable_bytes: 700 * GB,
    traffic_pct: 70,
    days_until_expiry: 30,
  });
  const sC = mkSrv({
    id: "c",
    sort_order: 30,
    status: "online",
    cpu_pct: 80,
    mem_used_bytes: 1 * GB,
    disk_used_bytes: 10 * GB,
    rx_rate_bps: 5_000_000,
    tx_rate_bps: 1_000_000,
    cycle_billable_bytes: 500 * GB,
    traffic_pct: 50,
    days_until_expiry: 5,
  });
  const fleet = [sA, sB, sC];

  assert.deepEqual(webFormat.sortServersList(fleet, "manual", "asc", nowSec).map((s) => s.id), ["a", "b", "c"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "status", "desc", nowSec).map((s) => s.id), ["b", "c", "a"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "traffic_pct", "desc", nowSec).map((s) => s.id), ["b", "c", "a"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "burn_risk", "desc", nowSec).map((s) => s.id), ["b", "c", "a"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "net_rate", "desc", nowSec).map((s) => s.id), ["c", "a", "b"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "cpu_pct", "desc", nowSec).map((s) => s.id), ["c", "a", "b"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "mem_pct", "desc", nowSec).map((s) => s.id), ["a", "c", "b"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "disk_pct", "desc", nowSec).map((s) => s.id), ["a", "c", "b"]);
  assert.deepEqual(webFormat.sortServersList(fleet, "expiry", "asc", nowSec).map((s) => s.id), ["c", "b", "a"]);
});

test("v1.7.0 M2: events CSV export outputs UTF-8 BOM, RFC 4180 escaping, and neutralizes spreadsheet formula injection", () => {
  // Neutralizes =, +, -, @, \t, \r prefixes
  assert.equal(webCsv.escapeCsvCell("=CMD|' /C calc'!A0"), "'=CMD|' /C calc'!A0");
  assert.equal(webCsv.escapeCsvCell("=HYPERLINK(\"http://evil\")"), `"'=HYPERLINK(""http://evil"")"`);
  assert.equal(webCsv.escapeCsvCell("+1+1"), "'+1+1");
  assert.equal(webCsv.escapeCsvCell("-2+3"), "'-2+3");
  assert.equal(webCsv.escapeCsvCell("@SUM(A1:A2)"), "'@SUM(A1:A2)");
  assert.equal(webCsv.escapeCsvCell("\t=1"), "'\t=1");
  assert.equal(webCsv.escapeCsvCell("\r=1"), `"'` + "\r=1" + `"`);
  assert.equal(webCsv.escapeCsvCell('hello, "world"\nline2'), '"hello, ""world""\nline2"');

  const csv = webCsv.buildEventsCsv([
    {
      id: 1,
      ts: 1780000000,
      server_id: "node-1",
      server_name: "=Malicious,Node",
      category: "resource",
      severity: "critical",
      title: "+Injected Title",
      detail: 'Line1, "quoted"\nLine2',
      notified: -1,
      notify_channel: "webhook",
    },
    {
      id: 2,
      ts: 1780000060,
      server_id: "node-2",
      server_name: "Safe-Node",
      category: "offline",
      severity: "ok",
      title: "Recovered",
      detail: "ok",
      notified: 0,
      notify_channel: "quiet_hours",
    },
  ]);

  assert.ok(csv.startsWith("\uFEFFTime (UTC+8),Timestamp,Server ID,Server Name,Category,Severity,Title,Detail,Delivery Status,Channel\r\n"));
  assert.ok(csv.includes('"\'=Malicious,Node"'));
  assert.ok(csv.includes("'+Injected Title"));
  assert.ok(csv.includes('"Line1, ""quoted""\nLine2",failed,webhook'));
  assert.ok(csv.includes(",quiet_hours,quiet_hours\r\n"));
});

test("v1.7.0 M3: installer --upgrade-only with explicit overrides atomically updates QP_INTERVAL while preserving QP_TOKEN, QP_ENDPOINT and all other vars", (t) => {
  const script = installer.buildAgentInstallScript("https://pulse.example.com", {});
  assert.ok(script.includes("INTERVAL_EXPLICIT=1"));
  assert.ok(script.includes("UPGRADE_ENV_OVERRIDE=1"));
  assert.ok(script.includes("merge_upgrade_env_overrides"));
  assert.ok(script.includes("write_agent_env_file"));
  assert.ok(!script.includes("[[ "), "installer must remain pure POSIX sh without bashisms");

  const extractFn = (name) => {
    const m = new RegExp(`${name}\\(\\) \\{[\\s\\S]*?\\n\\}`).exec(script);
    assert.ok(m, `missing function ${name} in installer script`);
    return m[0];
  };

  const sandbox = mkdtempSync(join(tmpdir(), "qp-upg-env-"));
  try {
    const envPath = join(sandbox, "agent.env").replace(/\\/g, "/");
    writeFileSync(
      envPath,
      [
        "QP_ENDPOINT=https://custom.example.com/api/v1/report",
        "QP_TOKEN=qp_node_keep_me_secret_1234567890",
        "QP_INTERVAL=60s",
        "QP_BUFFER_POINTS=180",
        "QP_IFACE=eth0",
        "QP_DISK_PATH=/,/data",
        "QP_RESOLVE_IP=104.16.1.1,104.16.1.2",
        "QP_CF_ACCESS_CLIENT_ID=cf-id-xyz",
        "QP_CF_ACCESS_CLIENT_SECRET=cf-sec-xyz",
        "QP_IP_FAMILY=v4",
        "QP_CGROUP_CPU=1",
        "QP_CGROUP_SCOPE=container",
      ].join("\n") + "\n",
      "utf8"
    );

    const res = runInstallerShell(t, [
      `AGENT_ENV_FILE="${envPath}"`,
      'QP_GROUP="qpagent"',
      'ENDPOINT="https://pulse.example.com/api/v1/report"',
      "ENDPOINT_EXPLICIT=0",
      'TOKEN=""',
      'INTERVAL="120s"',
      "INTERVAL_EXPLICIT=1",
      'BUFFER_POINTS="120"',
      "BUFFER_EXPLICIT=0",
      'IFACE=""',
      "IFACE_EXPLICIT=0",
      'DISK_PATH=""',
      "DISK_EXPLICIT=0",
      'RESOLVE_IP=""',
      "RESOLVE_EXPLICIT=0",
      'CF_ACCESS_ID=""',
      "CF_ACCESS_ID_EXPLICIT=0",
      'CF_ACCESS_SECRET=""',
      "CF_ACCESS_SECRET_EXPLICIT=0",
      'IP_FAMILY=""',
      "IP_FAMILY_EXPLICIT=0",
      'CGROUP_CPU=""',
      "CGROUP_CPU_EXPLICIT=0",
      'CGROUP_SCOPE=""',
      extractFn("env_clean"),
      extractFn("read_existing_env"),
      extractFn("write_agent_env_file"),
      extractFn("merge_upgrade_env_overrides"),
      "merge_upgrade_env_overrides",
      'write_agent_env_file "$AGENT_ENV_FILE"',
      "echo UPG_ENV_OK",
    ]);
    if (!res) return;
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.includes("UPG_ENV_OK"));

    const updated = readFileSync(envPath, "utf8");
    assert.ok(updated.includes("QP_INTERVAL=120s\n"), "QP_INTERVAL must be updated to 120s");
    assert.ok(updated.includes("QP_TOKEN=qp_node_keep_me_secret_1234567890\n"), "QP_TOKEN must be preserved");
    assert.ok(updated.includes("QP_ENDPOINT=https://custom.example.com/api/v1/report\n"), "QP_ENDPOINT must be preserved");
    assert.ok(updated.includes("QP_BUFFER_POINTS=180\n"), "QP_BUFFER_POINTS must be preserved");
    assert.ok(updated.includes("QP_IFACE=eth0\n"), "QP_IFACE must be preserved");
    assert.ok(updated.includes("QP_DISK_PATH=/,/data\n"), "QP_DISK_PATH must be preserved");
    assert.ok(updated.includes("QP_RESOLVE_IP=104.16.1.1,104.16.1.2\n"), "QP_RESOLVE_IP must be preserved");
    assert.ok(updated.includes("QP_CF_ACCESS_CLIENT_ID=cf-id-xyz\n"), "QP_CF_ACCESS_CLIENT_ID must be preserved");
    assert.ok(updated.includes("QP_CF_ACCESS_CLIENT_SECRET=cf-sec-xyz\n"), "QP_CF_ACCESS_CLIENT_SECRET must be preserved");
    assert.ok(updated.includes("QP_IP_FAMILY=v4\n"), "QP_IP_FAMILY must be preserved");
    assert.ok(updated.includes("QP_CGROUP_CPU=1\n"), "QP_CGROUP_CPU must be preserved");
    assert.ok(updated.includes("QP_CGROUP_SCOPE=container\n"), "QP_CGROUP_SCOPE must be preserved");

    // Fail-closed when QP_TOKEN is missing in agent.env
    const badPath = join(sandbox, "broken.env").replace(/\\/g, "/");
    writeFileSync(badPath, "QP_ENDPOINT=https://pulse.example.com/api/v1/report\n", "utf8");
    const badRes = runInstallerShell(t, [
      `AGENT_ENV_FILE="${badPath}"`,
      "ENDPOINT_EXPLICIT=0",
      extractFn("read_existing_env"),
      extractFn("merge_upgrade_env_overrides"),
      "if merge_upgrade_env_overrides 2>/dev/null; then exit 99; fi",
      "echo FAIL_CLOSED_OK",
    ]);
    if (badRes) {
      assert.equal(badRes.status, 0, badRes.stderr);
      assert.ok(badRes.stdout.includes("FAIL_CLOSED_OK"));
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
