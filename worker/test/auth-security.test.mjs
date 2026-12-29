import test from "node:test";
import assert from "node:assert/strict";
import {
  api,
  auth,
  billing,
  cfUsage,
  createTestD1,
  cron,
  enroll,
  ingest,
  notify,
  passkey,
  roTokens,
  updates,
  workerEntry,
} from "./helpers/harness.mjs";

test("HMAC session cookie authenticates and rejects tampering", async () => {
  const env = { ADMIN_PASSWORD: "super-secret-password", SESSION_TTL_HOURS: "24" };
  assert.equal(await auth.verifyAdminPassword(env, "super-secret-password"), true);
  assert.equal(await auth.verifyAdminPassword(env, "wrong-password"), false);

  const { cookie } = await auth.createSessionCookie(env, true);
  const cookiePair = cookie.split(";")[0];

  const validReq = new Request("https://pulse.example.com/api/v1/overview", {
    headers: { Cookie: cookiePair },
  });
  assert.equal(await auth.isAdminAuthenticated(validReq, env), true);

  const tamperedReq = new Request("https://pulse.example.com/api/v1/overview", {
    headers: { Cookie: `${cookiePair.slice(0, -2)}ff` },
  });
  assert.equal(await auth.isAdminAuthenticated(tamperedReq, env), false);
});

test("Production auth fails closed when ADMIN_PASSWORD is not configured", async () => {
  const emptyEnv = {};
  assert.equal(await auth.verifyAdminPassword(emptyEnv, "quietpulse-dev-admin", false), false);
  assert.equal(await auth.verifyAdminPassword(emptyEnv, "quietpulse-dev-admin", true), true);
  assert.equal(auth.isLocalRequest(new Request("https://pulse.example.com/")), false);
  assert.equal(auth.isLocalRequest(new Request("http://127.0.0.1:8788/")), true);
});

test("P0-4 & P1-6: Worker router blocks unauthed requests with 0 D1 reads, rejects spoofed CF Access header, rate-limits login, enforces Origin CSRF, and sets Cache-Control: no-store", async () => {
  auth.resetLoginRateLimiterForTest();
  const qlog = [];
  const db = createTestD1(qlog);
  const env = { DB: db, ADMIN_PASSWORD: "StrongPassword!2026" };

  // 1. Unauthenticated /api/v1/overview -> 401 with ZERO D1 queries & Cache-Control: no-store
  const unauthResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview"),
    env
  );
  assert.equal(unauthResp.status, 401);
  assert.equal(unauthResp.headers.get("Cache-Control"), "no-store");
  assert.equal(qlog.length, 0);

  // 2. Spoofed Cf-Access-Authenticated-User-Email header MUST NOT bypass auth
  const spoofResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { "Cf-Access-Authenticated-User-Email": "attacker@evil.com" },
    }),
    env
  );
  assert.equal(spoofResp.status, 401);
  assert.equal(qlog.length, 0);

  // 3. In-memory login brute-force rate limit: 5th failure locks IP with 429 + Retry-After (0 D1 reads/writes)
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.7",
          Origin: "https://pulse.example.com",
        },
        body: JSON.stringify({ password: `wrong-${i}` }),
      }),
      env
    );
    statuses.push(r.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429]);
  assert.equal(qlog.length, 0);

  // Different IP can log in cleanly
  const okLogin = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "203.0.113.9",
        Origin: "https://pulse.example.com",
      },
      body: JSON.stringify({ password: "StrongPassword!2026" }),
    }),
    env
  );
  assert.equal(okLogin.status, 200);
  const cookiePair = (okLogin.headers.get("Set-Cookie") || "").split(";")[0];

  // 4. Cross-subdomain CSRF POST MUST be blocked with 403 before touching D1
  qlog.length = 0;
  const crossSubResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookiePair,
        Origin: "https://compromised.example.com",
        "Sec-Fetch-Site": "same-site",
      },
      body: JSON.stringify({ name: "CSRF-Node" }),
    }),
    env
  );
  assert.equal(crossSubResp.status, 403);
  assert.equal(qlog.length, 0);

  // Same-origin POST succeeds and Overview does NOT query `events`
  const validCreate = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
      },
      body: JSON.stringify({ name: "Legit-Node" }),
    }),
    env
  );
  assert.equal(validCreate.status, 200);
  assert.equal(validCreate.headers.get("Cache-Control"), "no-store");

  qlog.length = 0;
  const ovResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Cookie: cookiePair },
    }),
    env
  );
  assert.equal(ovResp.status, 200);
  assert.equal(ovResp.headers.get("Cache-Control"), "no-store");
  assert.equal(qlog.some((q) => q.includes("FROM events")), false);
});

test("Audit P1-5, P1-6 & P2-3: multi-cookie auth, NaN TTL/cooldown fallback, IPv6 /64 rate limit, pure-IM email bypass, and installer hardening", async () => {
  auth.resetLoginRateLimiterForTest();

  // 1. Invalid SESSION_TTL_HOURS ("720h") must NOT produce NaN cookie deadlock
  const nanEnv = { ADMIN_PASSWORD: "strong-password-123", SESSION_TTL_HOURS: "720h" };
  const { cookie, expiresAt } = await auth.createSessionCookie(nanEnv, true);
  assert.ok(Number.isFinite(expiresAt) && expiresAt > Math.floor(Date.now() / 1000));
  assert.ok(!cookie.includes("NaN"), `cookie must not contain NaN: ${cookie}`);
  assert.ok(cookie.includes("Max-Age=2592000"));

  // 2. Duplicate qp_session cookie (e.g. sibling subdomain planting bogus cookie first) must not shadow valid session
  const validPair = cookie.split(";")[0];
  const shadowedReq = new Request("https://pulse.example.com/api/v1/overview", {
    headers: { Cookie: `qp_session=bogus.1.deadbeef; other=1; ${validPair}` },
  });
  assert.equal(await auth.isAdminAuthenticated(shadowedReq, nanEnv), true);

  // 3. IPv6 /64 normalization: 5 failures from distinct host suffixes in same /64 lock the 6th suffix in same /64
  for (let i = 1; i <= 5; i++) {
    const req = new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        Origin: "https://pulse.example.com",
        "CF-Connecting-IP": `2001:db8:cafe:1234::${i.toString(16)}`,
      },
      body: JSON.stringify({ password: "wrong" }),
    });
    const r = await workerEntry.fetch(req, { ...nanEnv, DB: createTestD1() });
    assert.equal(r.status, i < 5 ? 401 : 429);
  }
  // 6th suffix in the SAME /64 is immediately blocked (429)
  const samePrefixReq = new Request("https://pulse.example.com/api/v1/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://pulse.example.com",
      "CF-Connecting-IP": "2001:db8:cafe:1234:abcd:ef01:2345:6789",
    },
    body: JSON.stringify({ password: "strong-password-123" }),
  });
  assert.equal((await workerEntry.fetch(samePrefixReq, { ...nanEnv, DB: createTestD1() })).status, 429);

  // Different /64 prefix is unaffected
  const otherPrefixReq = new Request("https://pulse.example.com/api/v1/auth/login", {
    method: "POST",
    headers: {
      Origin: "https://pulse.example.com",
      "CF-Connecting-IP": "2001:db8:cafe:5678::1",
    },
    body: JSON.stringify({ password: "strong-password-123" }),
  });
  assert.equal((await workerEntry.fetch(otherPrefixReq, { ...nanEnv, DB: createTestD1() })).status, 200);
  auth.resetLoginRateLimiterForTest();

  // 4. Invalid ALERT_COOLDOWN_MINUTES ("30m") falls back safely (does not freeze alerts with NaN)
  const db = createTestD1();
  const coolEnv = { DB: db, ALERT_EMAIL_PROVIDER: "console", ALERT_COOLDOWN_MINUTES: "30m" };
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Cool-NaN-Node", offline_threshold_sec: 180 }),
      }),
      coolEnv
    )
  ).json();
  const nowSec = Math.floor(Date.now() / 1000);
  await db
    .prepare("UPDATE servers SET status = 'online', last_seen_at = ?, last_alert_at = 0 WHERE id = ?")
    .bind(nowSec - 600, cr.id)
    .run();
  await cron.runScheduledTasks(coolEnv, nowSec * 1000);
  const coolEv = await db
    .prepare("SELECT notified FROM events WHERE server_id = ? AND category = 'offline' ORDER BY id DESC LIMIT 1")
    .bind(cr.id)
    .first();
  assert.equal(coolEv.notified, 1);

  // 5. Pure-IM mode (provider="none") does NOT fail on stale malformed email strings while email modes still reject
  const pureImOk = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "none",
        emailTo: "half-typed@",
        wecomEnabled: false,
        telegramEnabled: false,
      }),
    }),
    coolEnv
  );
  assert.equal(pureImOk.status, 200);

  const emailBad = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        provider: "resend",
        emailTo: "half-typed@",
      }),
    }),
    coolEnv
  );
  assert.equal(emailBad.status, 400);

  // 6. Installer hardening: Cache-Control: no-store, --binary missing file fails fast, /usr/local/bin created, URL injection rejected
  const scriptResp = await workerEntry.fetch(new Request("https://pulse.example.com/install-agent.sh"), {
    DB: db,
    AGENT_RELEASE_BASE_URL: 'https://evil.example.com/$(id)"',
  });
  assert.equal(scriptResp.status, 200);
  assert.equal(scriptResp.headers.get("Cache-Control"), "no-store");
  const scriptText = await scriptResp.text();
  assert.ok(scriptText.includes('RELEASE_BASE="https://pulse.example.com/releases"'));
  assert.ok(!scriptText.includes("$(id)"));
  assert.ok(scriptText.includes("install -d -m 0755 /usr/local/bin"));
  assert.ok(scriptText.includes("--binary file not found"));
});

test("v1.3.0 Security hardening: bounded JSON 413 protection, XFF IP:port rate-limit normalization, and customReportOrigin validation", async () => {
  auth.resetLoginRateLimiterForTest();
  const db = createTestD1();
  const env = { DB: db, ADMIN_PASSWORD: "StrongPassword!2026" };

  // 1. Oversize /api/v1/report (> 256 KiB) returns 413 before parsing
  const bigReport = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: { Authorization: "Bearer qp_dummy_token_12345" },
      body: JSON.stringify({ pad: "x".repeat(270 * 1024), samples: [] }),
    }),
    env
  );
  assert.equal(bigReport.status, 413);

  // 2. Oversize /api/v1/enroll (> 32 KiB) returns 413
  const bigEnroll = await enroll.handleAgentEnroll(
    new Request("https://pulse.example.com/api/v1/enroll", {
      method: "POST",
      headers: { Authorization: "Bearer qpe_dummy_key_12345" },
      body: JSON.stringify({ pad: "y".repeat(40 * 1024) }),
    }),
    env
  );
  assert.equal(bigEnroll.status, 413);

  // 3. X-Forwarded-For with ephemeral ports (IPv4:port & [IPv6]:port) share the same rate-limit bucket
  for (let i = 0; i < 5; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/login", {
        method: "POST",
        headers: {
          Origin: "https://pulse.example.com",
          "X-Forwarded-For": `203.0.113.77:${40000 + i}`,
        },
        body: JSON.stringify({ password: "wrong" }),
      }),
      env
    );
    assert.equal(r.status, i < 4 ? 401 : 429);
  }
  const lockedV4 = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        Origin: "https://pulse.example.com",
        "X-Forwarded-For": "203.0.113.77:59999",
      },
      body: JSON.stringify({ password: "StrongPassword!2026" }),
    }),
    env
  );
  assert.equal(lockedV4.status, 429);
  auth.resetLoginRateLimiterForTest();

  // 4. customReportOrigin strict validation
  assert.equal(notify.validateCustomReportOrigin("https://report.example.com/").ok, true);
  assert.equal(notify.validateCustomReportOrigin("https://report.example.com/").value, "https://report.example.com");
  assert.equal(notify.validateCustomReportOrigin("http://report.example.com").ok, false);
  assert.equal(notify.validateCustomReportOrigin("https://127.0.0.1").ok, false);
  assert.equal(notify.validateCustomReportOrigin("https://report.example.com/path").ok, false);
  assert.equal(notify.validateCustomReportOrigin('https://report.example.com/$(id)').ok, false);
});

test("Zero-dependency WebAuthn / Passkey end-to-end registration, cryptographic ES256 P-256 login, signCount clone rejection & tampering defense", async () => {
  auth.resetLoginRateLimiterForTest();
  const db = createTestD1();
  const env = {
    DB: db,
    ADMIN_PASSWORD: "StrongPassword!2026",
    SESSION_SECRET: "passkey-test-session-secret-0123456789",
  };

  // Helper: minimal CBOR encoder for test authenticator attestationObject & COSE_Key
  function cborUint(major, val) {
    const m = major << 5;
    if (val < 24) return new Uint8Array([m | val]);
    if (val < 256) return new Uint8Array([m | 24, val]);
    return new Uint8Array([m | 25, (val >> 8) & 0xff, val & 0xff]);
  }
  function cborNeg(negVal) {
    // CBOR major 1 encodes -1 - n => n = -1 - negVal
    return cborUint(1, -1 - negVal);
  }
  function cborBstr(bytes) {
    const h = cborUint(2, bytes.length);
    const out = new Uint8Array(h.length + bytes.length);
    out.set(h, 0);
    out.set(bytes, h.length);
    return out;
  }
  function cborTstr(str) {
    const b = new TextEncoder().encode(str);
    const h = cborUint(3, b.length);
    const out = new Uint8Array(h.length + b.length);
    out.set(h, 0);
    out.set(b, h.length);
    return out;
  }
  function concatAll(...parts) {
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
  function p1363ToDer(sig64) {
    const encodeInt = (raw32) => {
      let i = 0;
      while (i < raw32.length - 1 && raw32[i] === 0) i++;
      let body = raw32.slice(i);
      if (body[0] & 0x80) {
        const pad = new Uint8Array(body.length + 1);
        pad.set(body, 1);
        body = pad;
      }
      return concatAll(new Uint8Array([0x02, body.length]), body);
    };
    const rDer = encodeInt(sig64.slice(0, 32));
    const sDer = encodeInt(sig64.slice(32, 64));
    return concatAll(new Uint8Array([0x30, rDer.length + sDer.length]), rDer, sDer);
  }

  // 1. Authenticate admin session cookie first
  const { cookie } = await auth.createSessionCookie(env, true);
  const sessionCookie = cookie.split(";")[0];

  // 2. Request WebAuthn registration options (MUST reject missing or wrong current_password with 401!)
  const regNoPwd = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "YubiKey 5C Nano" }),
    }),
    env
  );
  assert.equal(regNoPwd.status, 401);

  const regWrongPwd = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "YubiKey 5C Nano", current_password: "WrongPassword!" }),
    }),
    env
  );
  assert.equal(regWrongPwd.status, 401);

  const regOptResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "YubiKey 5C Nano", current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(regOptResp.status, 200);
  const regOptData = await regOptResp.json();
  assert.equal(regOptData.ok, true);
  assert.equal(regOptData.options.rp.id, "pulse.example.com");

  // 3. Generate a real P-256 hardware authenticator keypair via Web Crypto
  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const xBytes = auth.fromBase64Url(jwk.x);
  const yBytes = auth.fromBase64Url(jwk.y);
  const credIdBytes = crypto.getRandomValues(new Uint8Array(32));
  const credIdB64 = auth.toBase64Url(credIdBytes);

  // Build COSE_Key map: { 1: 2, 3: -7, -1: 1, -2: x, -3: y }
  const coseKey = concatAll(
    cborUint(5, 5),
    cborUint(0, 1), cborUint(0, 2),
    cborUint(0, 3), cborNeg(-7),
    cborNeg(-1), cborUint(0, 1),
    cborNeg(-2), cborBstr(xBytes),
    cborNeg(-3), cborBstr(yBytes)
  );

  const rpIdHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("pulse.example.com"))
  );
  const flags = new Uint8Array([0x45]); // UP(0x01) | UV(0x04) | AT(0x40)
  const signCount1 = new Uint8Array([0, 0, 0, 1]);
  const aaguid = new Uint8Array(16);
  const credLen = new Uint8Array([0, credIdBytes.length]);
  const authDataReg = concatAll(rpIdHash, flags, signCount1, aaguid, credLen, credIdBytes, coseKey);

  // Build attestationObject CBOR map: { "fmt": "none", "authData": authDataReg }
  const attObj = concatAll(
    cborUint(5, 2),
    cborTstr("fmt"), cborTstr("none"),
    cborTstr("authData"), cborBstr(authDataReg)
  );
  const clientDataReg = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.create",
      challenge: regOptData.options.challenge,
      origin: "https://pulse.example.com",
      crossOrigin: false,
    })
  );

  // 4. Verify & store Passkey registration
  const regVerResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-verify", {
      method: "POST",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        challenge_id: regOptData.challenge_id,
        id: credIdB64,
        client_data_json: auth.toBase64Url(clientDataReg),
        attestation_object: auth.toBase64Url(attObj),
        label: "YubiKey 5C Nano",
      }),
    }),
    env
  );
  assert.equal(regVerResp.status, 200);
  const regVerJson = await regVerResp.json();
  assert.equal(regVerJson.passkeys.length, 1);
  assert.equal(regVerJson.passkeys[0].label, "YubiKey 5C Nano");

  // 5. Unauthenticated Passkey login ceremony (real ECDSA P-256 ASN.1 DER signature)
  const loginOptResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: "{}",
    }),
    env
  );
  assert.equal(loginOptResp.status, 200);
  const loginOpt = await loginOptResp.json();
  assert.equal(loginOpt.options.allowCredentials[0].id, credIdB64);

  const authDataLogin = concatAll(rpIdHash, new Uint8Array([0x05]), new Uint8Array([0, 0, 0, 2])); // signCount = 2 > 1
  const clientDataLogin = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: loginOpt.options.challenge,
      origin: "https://pulse.example.com",
    })
  );
  const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataLogin));
  const signedPayload = concatAll(authDataLogin, clientHash);
  const rawP1363Sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, signedPayload)
  );
  const derSig = p1363ToDer(rawP1363Sig);

  // Tampered signature MUST fail with 401
  const tamperedSig = new Uint8Array(derSig);
  tamperedSig[tamperedSig.length - 1] ^= 0xff;
  const badSigResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin),
        client_data_json: auth.toBase64Url(clientDataLogin),
        signature: auth.toBase64Url(tamperedSig),
      }),
    }),
    env
  );
  assert.equal(badSigResp.status, 401);

  // Single-use challenge was burned on the failed attempt -> replaying the same challenge_id with valid sig MUST also fail!
  const replayChalResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin),
        client_data_json: auth.toBase64Url(clientDataLogin),
        signature: auth.toBase64Url(derSig),
      }),
    }),
    env
  );
  assert.equal(replayChalResp.status, 401);

  // Fresh challenge + authentic signature -> 200 OK + issues HttpOnly qp_session cookie!
  const loginOpt2 = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
        method: "POST",
        headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
        body: "{}",
      }),
      env
    )
  ).json();
  const clientDataLogin2 = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: loginOpt2.options.challenge,
      origin: "https://pulse.example.com",
    })
  );
  const clientHash2 = new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataLogin2));
  const sig2 = p1363ToDer(
    new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        kp.privateKey,
        concatAll(authDataLogin, clientHash2)
      )
    )
  );
  const goodLoginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt2.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin),
        client_data_json: auth.toBase64Url(clientDataLogin2),
        signature: auth.toBase64Url(sig2),
      }),
    }),
    env
  );
  assert.equal(goodLoginResp.status, 200);
  const issuedSetCookie = goodLoginResp.headers.get("Set-Cookie") || "";
  assert.ok(issuedSetCookie.includes("qp_session=") && issuedSetCookie.includes("HttpOnly"));

  // Clone detection: non-increasing signCount (2 <= 2) MUST be rejected!
  const loginOpt3 = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
        method: "POST",
        headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
        body: "{}",
      }),
      env
    )
  ).json();
  const clientDataLogin3 = new TextEncoder().encode(
    JSON.stringify({
      type: "webauthn.get",
      challenge: loginOpt3.options.challenge,
      origin: "https://pulse.example.com",
    })
  );
  const sig3 = p1363ToDer(
    new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        kp.privateKey,
        concatAll(
          authDataLogin,
          new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataLogin3))
        )
      )
    )
  );
  const clonedResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-verify", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        challenge_id: loginOpt3.challenge_id,
        id: credIdB64,
        authenticator_data: auth.toBase64Url(authDataLogin), // signCount is STILL 2!
        client_data_json: auth.toBase64Url(clientDataLogin3),
        signature: auth.toBase64Url(sig3),
      }),
    }),
    env
  );
  assert.equal(clonedResp.status, 401);
  const clonedJson = await clonedResp.json();
  assert.ok(clonedJson.error.includes("计数器"));

  // Delete Passkey requires current_password confirmation & returns rp_id/user_id for Signal API sync
  const delNoPwdResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/auth/passkeys/${credIdB64}`, {
      method: "DELETE",
      headers: { Cookie: sessionCookie, Origin: "https://pulse.example.com" },
    }),
    env
  );
  assert.equal(delNoPwdResp.status, 401);

  const delResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/auth/passkeys/${credIdB64}`, {
      method: "DELETE",
      headers: {
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(delResp.status, 200);
  const delJson = await delResp.json();
  assert.equal(delJson.passkeys.length, 0);
  assert.equal(delJson.rp_id, "pulse.example.com");
  assert.ok(/^[A-Za-z0-9_-]+$/.test(delJson.user_id) && delJson.user_id.length % 4 !== 1);

  // 6. Security hardening: missing Origin rejected (403, 0 D1 reads), challenge flood rate-limited (429, 0 D1 reads),
  //    and 127.0.0.1 clearly guided to http://localhost
  auth.resetLoginRateLimiterForTest();
  const forbiddenDb = {
    prepare() {
      throw new Error("D1 must not be touched when rejected before auth/rate-limit");
    },
  };
  const noOriginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: { "CF-Connecting-IP": "198.51.100.77", "Content-Type": "application/json" },
      body: "{}",
    }),
    { ...env, DB: forbiddenDb }
  );
  assert.equal(noOriginResp.status, 403);

  for (let i = 0; i < 12; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "198.51.100.88",
          Origin: "https://pulse.example.com",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      env
    );
    assert.equal(r.status, 404);
  }
  const throttledResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.100.88",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    { ...env, DB: forbiddenDb }
  );
  assert.equal(throttledResp.status, 429);
  assert.ok(Number(throttledResp.headers.get("Retry-After")) >= 1);

  const loopbackIpRp = passkey.resolveRpIdAndOrigin(new Request("http://127.0.0.1:8788/api/v1/auth/passkeys"));
  assert.equal(loopbackIpRp.ok, false);
  assert.ok(loopbackIpRp.error.includes("localhost"));
  const localhostRp = passkey.resolveRpIdAndOrigin(new Request("http://localhost:8788/api/v1/auth/passkeys"));
  assert.equal(localhostRp.ok, true);
  assert.equal(localhostRp.rpId, "localhost");
});

test("Privacy-first upstream update check: SSRF-safe repo validation, anonymous edge proxy, Isolate cache, auth guard & opt-in weekly digest hook", async () => {
  updates.resetUpdateCheckCache();

  // 1. Env controls & repo validation (blocks path traversal / URL injection)
  assert.equal(updates.isUpdateCheckEnabled({}), true);
  assert.equal(updates.isUpdateCheckEnabled({ UPDATE_CHECK_ENABLED: "false" }), false);
  assert.equal(updates.isUpdateCheckEnabled({ UPDATE_CHECK_ENABLED: "0" }), false);
  assert.equal(updates.resolveUpstreamRepo({}), "yfladgit/QuietPulse");
  assert.equal(updates.resolveUpstreamRepo({ UPDATE_CHECK_REPO: "acme/my-fork" }), "acme/my-fork");
  assert.equal(updates.resolveUpstreamRepo({ UPDATE_CHECK_REPO: "evil.com/a/b" }), "yfladgit/QuietPulse");
  assert.equal(updates.resolveUpstreamRepo({ UPDATE_CHECK_REPO: "../etc/passwd" }), "yfladgit/QuietPulse");
  assert.equal(updates.isStableSemverTag("v1.5.0"), true);
  assert.equal(updates.isStableSemverTag("v1.5.0-beta.1"), false);
  assert.equal(updates.compareSemver("v1.5.0", "1.4.1"), 1);
  assert.equal(updates.compareSemver("1.4.1", "v1.4.1"), 0);

  // HTML/XSS stripping on untrusted release notes
  const cleanLines = updates.sanitizeReleaseNotesSummary(
    "## What's Changed\n- <script>alert(1)</script>**Passkey** hardening\n- Fix `upgrade.mjs`\nFull Changelog: https://example.com"
  );
  assert.equal(cleanLines.length, 2);
  assert.ok(!cleanLines[0].includes("<script>"));
  assert.ok(cleanLines[0].includes("Passkey hardening"));

  // 2. Disabled via env -> strictly zero outbound fetch calls
  let fetchCalls = 0;
  const disabledRes = await updates.checkUpstreamRelease(
    { UPDATE_CHECK_ENABLED: "false" },
    {
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error("must not fetch when disabled");
      },
    }
  );
  assert.equal(disabledRes.ok, true);
  assert.equal(disabledRes.enabled, false);
  assert.equal(fetchCalls, 0);

  // 3. Authoritative github.com/releases/latest 302 Location + releases.atom enrichment (zero api.github.com 60/hr limit)
  const capturedUrls = [];
  const capturedRedirects = [];
  const mockFetchNewer = async (url, init) => {
    fetchCalls += 1;
    const u = String(url);
    capturedUrls.push(u);
    capturedRedirects.push(init?.redirect || "");
    if (u.endsWith("/releases/latest")) {
      return new Response(null, {
        status: 302,
        headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9" },
      });
    }
    if (u.endsWith("/releases.atom")) {
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v9.9.9</id>
    <updated>2026-12-30T12:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9"/>
    <title>QuietPulse v9.9.9</title>
    <content type="html">&lt;h2&gt;What&#39;s Changed&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;&lt;b&gt;Zero-RCE&lt;/b&gt; edge update check&lt;/li&gt;&lt;li&gt;Improved FinOps&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
</feed>`,
        { status: 200, headers: { "Content-Type": "application/atom+xml" } }
      );
    }
    return new Response("Not Found", { status: 404 });
  };
  const t0 = 1_800_000_000_000;
  const fresh = await updates.checkUpstreamRelease({}, { fetchImpl: mockFetchNewer, nowMs: t0 });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.update_available, true);
  assert.equal(fresh.latest_version, "9.9.9");
  assert.equal(fresh.published_at, "2026-12-30T12:00:00Z");
  assert.equal(fresh.cached, false);
  assert.deepEqual(capturedUrls, [
    "https://github.com/yfladgit/QuietPulse/releases/latest",
    "https://github.com/yfladgit/QuietPulse/releases.atom",
  ]);
  assert.deepEqual(capturedRedirects, ["manual", "manual"]);
  assert.equal(fresh.release_url, "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9");
  assert.ok(fresh.summary_lines[0].includes("Zero-RCE edge update check"));
  assert.ok(!fresh.summary_lines[0].includes("<b>"));
  assert.equal(fetchCalls, 2);

  const cachedRes = await updates.checkUpstreamRelease({}, { fetchImpl: mockFetchNewer, nowMs: t0 + 60_000 });
  assert.equal(cachedRes.cached, true);
  assert.equal(fetchCalls, 2);

  // Untrusted external redirect Location MUST be rejected (strict github.com/<repo>/releases/tag/ allowlist)
  updates.resetUpdateCheckCache();
  const redirRes = await updates.checkUpstreamRelease(
    {},
    {
      fetchImpl: async () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.example/releases/tag/v9.9.9" } }),
    }
  );
  assert.equal(redirRes.ok, false);
  assert.equal(redirRes.update_available, false);

  // Prerelease tag in Location is rejected
  updates.resetUpdateCheckCache();
  const preRes = await updates.checkUpstreamRelease(
    {},
    {
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9-rc.1" },
        }),
    }
  );
  assert.equal(preRes.ok, false);
  assert.equal(preRes.update_available, false);

  // 4. Router auth protection (401 with zero D1 reads) + settings project meta + backup roundtrip
  const db = createTestD1();
  const env = {
    DB: db,
    ADMIN_PASSWORD: "upd-test-password-2026",
    SESSION_SECRET: "upd-session-secret-0123456789abcdef0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
    UPDATE_CHECK_ENABLED: "false",
    UPDATE_CHECK_REPO: "acme/quietpulse-fork",
  };
  const unauthResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/update-check"),
    env
  );
  assert.equal(unauthResp.status, 401);

  const loginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  const cookie = (loginResp.headers.get("Set-Cookie") || "").split(";")[0];

  const getSetResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/settings", { headers: { Cookie: cookie } }),
    env
  );
  assert.equal(getSetResp.status, 200);
  const setJson = await getSetResp.json();
  assert.equal(setJson.project.update_check_enabled, false);
  assert.equal(setJson.project.repo, "acme/quietpulse-fork");
  assert.equal(setJson.notify.weeklyDigestCheckUpdates, false);

  const authedUpdResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/update-check", { headers: { Cookie: cookie } }),
    env
  );
  assert.equal(authedUpdResp.status, 200);
  const authedUpd = await authedUpdResp.json();
  assert.equal(authedUpd.enabled, false);

  // Save weeklyDigestCheckUpdates=true and confirm backup export/import preserves it
  const putResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      headers: { Cookie: cookie, Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "console",
        enabled: true,
        weeklyDigestEnabled: true,
        weeklyDigestCheckUpdates: true,
      }),
    }),
    env
  );
  assert.equal(putResp.status, 200);
  const putJson = await putResp.json();
  assert.equal(putJson.notify.weeklyDigestCheckUpdates, true);

  const expResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/backup/export", { headers: { Cookie: cookie } }),
    env
  );
  const expJson = await expResp.json();
  assert.equal(expJson.notify.weeklyDigestCheckUpdates, true);

  // 5. Weekly digest opt-in update check: zero GitHub fetch when disabled; appends notice when enabled
  const origFetch = globalThis.fetch;
  let globalGhCalls = 0;
  try {
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith("https://github.com/")) {
        globalGhCalls += 1;
        if (u.endsWith("/releases/latest")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9" },
          });
        }
        return new Response("", { status: 404 });
      }
      return origFetch(url, init);
    };

    const nowSec = Math.floor(Date.now() / 1000);
    await db
      .prepare(
        `INSERT INTO servers (id, name, region_code, token_hash, status, last_seen_at, created_at, updated_at)
         VALUES ('upd-node', 'Upd-Node', 'JP', 'hash_upd_node', 'online', ?, ?, ?)`
      )
      .bind(nowSec - 20, nowSec - 3600, nowSec)
      .run();

    // Case A: UPDATE_CHECK_ENABLED="false" -> 0 GitHub calls even though weeklyDigestCheckUpdates=true
    updates.resetUpdateCheckCache();
    await cron.dispatchWeeklyHealthDigest(env, undefined, nowSec, true);
    assert.equal(globalGhCalls, 0);

    // Case B: enabled in env + opted in -> queries github.com releases/latest (+ best-effort atom) during weekly digest
    updates.resetUpdateCheckCache();
    const envEnabled = { ...env, UPDATE_CHECK_ENABLED: "true", UPDATE_CHECK_REPO: "yfladgit/QuietPulse" };
    await cron.dispatchWeeklyHealthDigest(envEnabled, undefined, nowSec, true);
    assert.ok(globalGhCalls >= 1);
  } finally {
    globalThis.fetch = origFetch;
    updates.resetUpdateCheckCache();
  }
});

test("Hardening audit: PK-scoped weekly digest, streaming chunked body cap, reorder/enroll 413, and global Passkey challenge cap", async () => {
  auth.resetLoginRateLimiterForTest();

  // 1. Weekly digest uses PK-scoped server_id IN (...) queries (zero full-table SCAN) and chunks >50 servers cleanly
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "audit-hardening-password-2026",
    SESSION_SECRET: "audit-hardening-session-secret-0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
  };

  const hourlyDigestPlan = db.raw
    .prepare(
      "EXPLAIN QUERY PLAN SELECT server_id, SUM(samples) AS cnt FROM metrics_hourly WHERE server_id IN ('s1','s2') AND hour_ts >= 100 AND hour_ts < 200 GROUP BY server_id"
    )
    .all();
  assert.ok(
    hourlyDigestPlan.some((r) => r.detail.includes("USING PRIMARY KEY (server_id=? AND hour_ts>? AND hour_ts<?)"))
  );
  const rawDigestPlan = db.raw
    .prepare(
      "EXPLAIN QUERY PLAN SELECT server_id, COUNT(*) AS cnt FROM metrics_raw WHERE server_id IN ('s1','s2') AND ts >= 100 GROUP BY server_id"
    )
    .all();
  assert.ok(
    rawDigestPlan.some((r) => r.detail.includes("USING PRIMARY KEY (server_id=? AND ts>?)"))
  );

  // Seed 52 servers (> ROLLUP_SERVER_CHUNK_SIZE=50) with live + hourly samples across both chunks
  const nowSec = Math.floor(Date.UTC(2026, 11, 21, 10, 30, 0) / 1000); // 18:30 UTC+8
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;
  const createdAt = nowSec - 7200; // 2 hours old -> expected 120 samples per server
  const seedStmts = [];
  for (let i = 1; i <= 52; i++) {
    const id = `srv-${String(i).padStart(2, "0")}`;
    seedStmts.push(
      db
        .prepare(
          `INSERT INTO servers (id, name, region_code, token_hash, status, report_interval_sec, last_seen_at, created_at, updated_at)
           VALUES (?, ?, 'JP', ?, 'online', 60, ?, ?, ?)`
        )
        .bind(id, `Node-${i}`, `tokhash_${id}`, nowSec - 15, createdAt, nowSec),
      db
        .prepare(
          `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
           VALUES (?, ?, 60, 10, 20, 30, 40, 25, 100, 100, 1000, 1000)`
        )
        .bind(id, currentHourFloor - 3600),
      db
        .prepare(
          `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
           VALUES (?, ?, 12, 0.2, 30, 0, 25, 100, 100, 500, 500)`
        )
        .bind(id, currentHourFloor + 60)
    );
  }
  await db.batch(seedStmts);

  queryLog.length = 0;
  const digestRes = await cron.dispatchWeeklyHealthDigest(env, undefined, nowSec, true);
  assert.equal(digestRes.sent, true);
  // Every query against metrics_hourly / metrics_raw MUST be PK-scoped with server_id IN (...)
  const timeSeriesQueries = queryLog.filter((q) => /FROM\s+metrics_(hourly|raw)\b/i.test(q));
  assert.equal(timeSeriesQueries.length, 4); // 2 chunks * (hourly + raw)
  for (const q of timeSeriesQueries) {
    assert.ok(q.includes("WHERE server_id IN ("), `Expected PK-scoped query, got: ${q}`);
  }
  // 61 actual samples / 120 expected samples = 50.8% availability across all 52 nodes (both chunks merged!)
  assert.ok(digestRes.summary.includes("50.8%"), `Unexpected digest summary: ${digestRes.summary}`);

  // 2. Streaming chunked readBoundedJson aborts early on oversized stream WITHOUT buffering entire payload
  let chunksPulled = 0;
  const chunk8k = new Uint8Array(8192).fill(0x61); // 'a'
  const oversizedStream = new ReadableStream({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled > 100) {
        controller.close();
        return;
      }
      controller.enqueue(chunk8k);
    },
  });
  const chunkedReq = new Request("https://pulse.example.com/api/v1/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: oversizedStream,
    duplex: "half",
  });
  const boundedRes = await auth.readBoundedJson(chunkedReq, 32 * 1024);
  assert.equal(boundedRes.ok, false);
  assert.equal(boundedRes.status, 413);
  assert.ok(chunksPulled <= 6, `Stream should have cancelled early, pulled ${chunksPulled} chunks`);

  // Multi-byte UTF-8 JSON split mid-character across ReadableStream chunks decodes losslessly
  const utf8Bytes = new TextEncoder().encode(JSON.stringify({ note: "静默脉搏-测试" }));
  const splitIdx = utf8Bytes.indexOf(0xe9) + 1; // intentionally cut inside first 3-byte Chinese UTF-8 sequence
  const splitStream = new ReadableStream({
    start(controller) {
      controller.enqueue(utf8Bytes.slice(0, splitIdx));
      controller.enqueue(utf8Bytes.slice(splitIdx));
      controller.close();
    },
  });
  const splitReq = new Request("https://pulse.example.com/api/v1/test", {
    method: "POST",
    body: splitStream,
    duplex: "half",
  });
  const splitParsed = await auth.readBoundedJson(splitReq, 4096);
  assert.equal(splitParsed.ok, true);
  assert.equal(splitParsed.data.note, "静默脉搏-测试");

  // handleReorderServers (>64 KiB) & handleCreateEnrollToken (>16 KiB) enforce 413, while empty enroll body still works
  const bigReorder = await api.handleReorderServers(
    new Request("https://pulse.example.com/api/v1/servers/reorder", {
      method: "POST",
      body: JSON.stringify({ ids: [ "a".repeat(70 * 1024) ] }),
    }),
    env
  );
  assert.equal(bigReorder.status, 413);

  const bigEnrollTok = await enroll.handleCreateEnrollToken(
    new Request("https://pulse.example.com/api/v1/enroll-tokens", {
      method: "POST",
      body: JSON.stringify({ preset_name: "b".repeat(20 * 1024) }),
    }),
    env
  );
  assert.equal(bigEnrollTok.status, 413);

  const emptyEnrollTok = await enroll.handleCreateEnrollToken(
    new Request("https://pulse.example.com/api/v1/enroll-tokens", { method: "POST" }),
    env
  );
  assert.equal(emptyEnrollTok.status, 200);
  const emptyEnrollJson = await emptyEnrollTok.json();
  assert.equal(emptyEnrollJson.ok, true);
  assert.ok(emptyEnrollJson.enroll_key.startsWith("qpe_"));

  // 3. Global Passkey challenge cap blocks distributed login-challenge flooding while preserving admin registration & pruning expired rows
  const pkNow = Math.floor(Date.now() / 1000);
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('auth_passkeys', ?, ?)")
    .bind(
      JSON.stringify([
        {
          id: "cred-global-cap-test",
          public_key: "dummy",
          alg: -7,
          sign_count: 0,
          label: "CapTest",
          created_at: pkNow,
          last_used_at: pkNow,
        },
      ]),
      pkNow
    )
    .run();

  const floodStmts = [];
  for (let i = 0; i < passkey.MAX_ACTIVE_LOGIN_CHALLENGES; i++) {
    floodStmts.push(
      db
        .prepare("INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(
          `pkchal:flood${String(i).padStart(4, "0")}`,
          JSON.stringify({
            challenge: `chal-${i}`,
            rp_id: "pulse.example.com",
            origin: "https://pulse.example.com",
            purpose: "login",
            expires_at: pkNow + 180,
          }),
          pkNow
        )
    );
  }
  await db.batch(floodStmts);

  // Fresh IP bypasses per-isolate IP quota, yet hits global D1 active login challenge cap (429 + Retry-After)
  const capResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "203.0.113.55",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(capResp.status, 429);
  assert.equal(capResp.headers.get("Retry-After"), "60");

  // Authenticated admin registering a new Passkey MUST NOT be starved by unauthenticated login challenge flood
  const regOptRes = await passkey.createRegistrationOptions(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com" },
    }),
    env,
    "Backup Key"
  );
  assert.equal(regOptRes.ok, true);

  // Expiring one login challenge frees capacity on the next request
  await db
    .prepare("UPDATE kv_meta SET value = ? WHERE key = 'pkchal:flood0000'")
    .bind(
      JSON.stringify({
        challenge: "chal-0",
        rp_id: "pulse.example.com",
        origin: "https://pulse.example.com",
        purpose: "login",
        expires_at: pkNow - 10,
      })
    )
    .run();

  const recoveredResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "203.0.113.56",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(recoveredResp.status, 200);

  // Daily maintenance prunes expired pkchal:* rows from kv_meta
  const maintDb = createTestD1();
  await maintDb
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('pkchal:stale9999', ?, ?)")
    .bind(
      JSON.stringify({
        challenge: "stale",
        rp_id: "pulse.example.com",
        origin: "https://pulse.example.com",
        purpose: "login",
        expires_at: 1000,
      }),
      1000
    )
    .run();
  await cron.runScheduledTasks(
    { ...env, DB: maintDb, ALERT_EMAIL_PROVIDER: "none" },
    Date.UTC(2026, 11, 22, 2, 0, 0)
  ); // 10:00 UTC+8 triggers daily maint
  const staleRow = await maintDb.prepare("SELECT key FROM kv_meta WHERE key = 'pkchal:stale9999'").first();
  assert.equal(staleRow, null);
});

test("Tier 1 polish: 7d hourly+live history & Isolate cache, readJsonObject 413 preservation, streaming atom prefix, enroll PK range & Passkey Signal metadata", async () => {
  auth.resetLoginRateLimiterForTest();
  api.resetHistoryCacheForTest();
  updates.resetUpdateCheckCache();

  // 1. 7d history reads metrics_hourly + live metrics_raw AND caches in Worker Isolate (0 D1 reads on HIT)
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "Tier1Password!2026",
    SESSION_SECRET: "tier1-session-secret-0123456789abcdef0123456789",
    ALERT_EMAIL_PROVIDER: "console",
  };
  const cr = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Hist-7d-Node", region_code: "JP" }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  const currentHourFloor = Math.floor(nowSec / 3600) * 3600;
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 60, 18.5, 32.0, 44.0, 50.0, 35.0, 1024, 2048, 50000, 60000)`
    )
    .bind(cr.id, currentHourFloor - 2 * 3600)
    .run();
  await db
    .prepare(
      `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
       VALUES (?, ?, 27.0, 0.4, 48.0, 0, 36.0, 3000, 4000, 10000, 12000)`
    )
    .bind(cr.id, currentHourFloor + 120)
    .run();

  queryLog.length = 0;
  const h7MissResp = await api.handleServerHistory(
    cr.id,
    new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=7d`),
    env
  );
  assert.equal(h7MissResp.headers.get("X-History-Cache"), "MISS");
  const h7Miss = await h7MissResp.json();
  assert.equal(h7Miss.source, "metrics_hourly+live");
  assert.equal(h7Miss.points.length, 2);
  assert.equal(queryLog.length, 1);

  // Second call hits Isolate cache -> 0 D1 reads!
  const h7HitResp = await api.handleServerHistory(
    cr.id,
    new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=7d`),
    {
      ...env,
      DB: {
        prepare() {
          throw new Error("D1 must not be touched on Isolate history cache HIT");
        },
      },
    }
  );
  assert.equal(h7HitResp.headers.get("X-History-Cache"), "HIT");
  const h7Hit = await h7HitResp.json();
  assert.equal(h7Hit.points.length, 2);

  // Deleting server invalidates its history cache entries immediately
  await api.handleDeleteServer(cr.id, env);
  const afterDelResp = await api.handleServerHistory(
    cr.id,
    new URL(`https://pulse.example.com/api/v1/servers/${cr.id}/history?range=7d`),
    env
  );
  assert.equal(afterDelResp.headers.get("X-History-Cache"), "MISS");
  const afterDel = await afterDelResp.json();
  assert.equal(afterDel.points.length, 0);

  // 2. readJsonObject preserves HTTP 413 (not swallowed into 400) on oversized management & login payloads
  const hugePayload = JSON.stringify({ password: "x".repeat(70 * 1024) });
  const bigLogin = await api.handleAuthLogin(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: hugePayload,
    }),
    env
  );
  assert.equal(bigLogin.status, 413);

  const bigCreate = await api.handleCreateServer(
    new Request("https://pulse.example.com/api/v1/servers", {
      method: "POST",
      body: JSON.stringify({ name: "x".repeat(70 * 1024) }),
    }),
    env
  );
  assert.equal(bigCreate.status, 413);

  const bigSettings = await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ emailTo: "x".repeat(70 * 1024) }),
    }),
    env
  );
  assert.equal(bigSettings.status, 413);

  // 3. Streaming readBoundedPrefixText cancels huge releases.atom stream right at 64 KiB
  let atomChunksPulled = 0;
  const headerXml = new TextEncoder().encode(
    `<?xml version="1.0"?><feed><entry><updated>2026-12-30T00:00:00Z</updated><link href="https://github.com/yfladgit/QuietPulse/releases/tag/v9.9.9"/><title>v9.9.9</title><content>Top note</content></entry>`
  );
  const padChunk = new Uint8Array(16 * 1024).fill(0x20); // spaces
  const hugeAtomStream = new ReadableStream({
    pull(controller) {
      atomChunksPulled += 1;
      if (atomChunksPulled === 1) {
        controller.enqueue(headerXml);
      } else if (atomChunksPulled <= 64) {
        controller.enqueue(padChunk);
      } else {
        controller.close();
      }
    },
  });
  const atomPrefix = await updates.readBoundedPrefixText(new Response(hugeAtomStream), 64 * 1024);
  assert.ok(atomPrefix.includes("Top note"));
  assert.ok(new TextEncoder().encode(atomPrefix).byteLength <= 64 * 1024);
  assert.ok(atomChunksPulled <= 6, `Expected early stream cancel at 64 KiB, pulled ${atomChunksPulled} chunks`);

  // 4. Enroll list/revoke PK range queries & Passkey list Signal API rp_id/user_id metadata
  const createdTok = await (
    await enroll.handleCreateEnrollToken(
      new Request("https://pulse.example.com/api/v1/enroll-tokens", {
        method: "POST",
        body: JSON.stringify({ preset_name: "RangeTest" }),
      }),
      env
    )
  ).json();
  const listTok = await (await enroll.handleListEnrollTokens(env)).json();
  assert.equal(listTok.tokens.length, 1);
  assert.equal(listTok.tokens[0].id, createdTok.id);
  const revTok = await (await enroll.handleRevokeEnrollToken(createdTok.id, env)).json();
  assert.equal(revTok.revoked, true);

  const pkListJson = await (
    await api.handlePasskeysList(new Request("https://pulse.example.com/api/v1/auth/passkeys"), env)
  ).json();
  assert.equal(pkListJson.ok, true);
  assert.equal(pkListJson.rp_id, "pulse.example.com");
  assert.ok(/^[A-Za-z0-9_-]+$/.test(pkListJson.user_id) && pkListJson.user_id.length % 4 !== 1);
});

test("Red-team review fixes: atomic pkchal cap >200 expired rows, POST passkey delete + isolated rate limit, 7d fresh/backfill/top-of-hour watermark, and stream UTF-8 boundaries", async () => {
  auth.resetLoginRateLimiterForTest();
  api.resetHistoryCacheForTest();
  updates.resetUpdateCheckCache();

  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "RedTeamPassword!2026",
    SESSION_SECRET: "redteam-session-secret-0123456789abcdef0123456789",
    ALERT_EMAIL_PROVIDER: "console",
  };

  // 1. Atomic Passkey challenge cap: 220 expired rows + 100 active login rows MUST NOT bypass 100 cap
  const pkNow = Math.floor(Date.now() / 1000);
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('auth_passkeys', ?, ?)")
    .bind(
      JSON.stringify([
        {
          id: "dGVzdC1jcmVkLWRlbGV0ZS0wMQ",
          public_key: "dummy",
          alg: -7,
          sign_count: 0,
          label: "YubiKey RedTeam",
          created_at: pkNow,
          last_used_at: pkNow,
        },
      ]),
      pkNow
    )
    .run();

  const mixedStmts = [];
  for (let i = 0; i < 220; i++) {
    mixedStmts.push(
      db
        .prepare("INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(
          `pkchal:0000exp${String(i).padStart(4, "0")}`,
          JSON.stringify({
            challenge: `exp-${i}`,
            rp_id: "pulse.example.com",
            origin: "https://pulse.example.com",
            purpose: "login",
            expires_at: pkNow - 30,
          }),
          pkNow - 240
        )
    );
  }
  for (let i = 0; i < passkey.MAX_ACTIVE_LOGIN_CHALLENGES; i++) {
    mixedStmts.push(
      db
        .prepare("INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)")
        .bind(
          `pkchal:ffffact${String(i).padStart(4, "0")}`,
          JSON.stringify({
            challenge: `act-${i}`,
            rp_id: "pulse.example.com",
            origin: "https://pulse.example.com",
            purpose: "login",
            expires_at: pkNow + 180,
          }),
          pkNow
        )
    );
  }
  await db.batch(mixedStmts);

  const blockedCap = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkey/login-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.100.77",
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: "{}",
    }),
    env
  );
  assert.equal(blockedCap.status, 429);
  // All 220 expired rows must have been atomically purged in ONE pass, leaving only the 100 active rows
  const remainingChalCnt = await db
    .prepare("SELECT COUNT(*) AS c FROM kv_meta WHERE key >= 'pkchal:' AND key < 'pkchal;'")
    .first("c");
  assert.equal(remainingChalCnt, passkey.MAX_ACTIVE_LOGIN_CHALLENGES);

  // Admin registration remains isolated and unstarved even when login cap is saturated
  const regOptAllowed = await passkey.createRegistrationOptions(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com" },
    }),
    env,
    "Admin Key"
  );
  assert.equal(regOptAllowed.ok, true);

  // 2. POST /api/v1/auth/passkeys/:id/delete + INVALID_PASSWORD code + isolated rate limiter + audit event + localhost dev fallback
  const { cookie } = await auth.createSessionCookie(env, true);
  const sessionCookie = cookie.split(";")[0];

  // Expired/missing session returns 401 WITHOUT code="INVALID_PASSWORD"
  const unauthDel = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/dGVzdC1jcmVkLWRlbGV0ZS0wMQ/delete", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(unauthDel.status, 401);
  const unauthDelJson = await unauthDel.json();
  assert.equal(unauthDelJson.code, undefined);

  // 5 wrong confirmation passwords lock sensitive actions on that IP WITHOUT locking normal /api/v1/auth/login
  const sharedIp = "198.51.100.88";
  for (let attempt = 0; attempt < 5; attempt++) {
    const wrongResp = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/passkeys/dGVzdC1jcmVkLWRlbGV0ZS0wMQ/delete", {
        method: "POST",
        headers: {
          "CF-Connecting-IP": sharedIp,
          Cookie: sessionCookie,
          Origin: "https://pulse.example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ current_password: "wrong-password" }),
      }),
      env
    );
    if (attempt < 4) {
      assert.equal(wrongResp.status, 401);
      const wj = await wrongResp.json();
      assert.equal(wj.code, "INVALID_PASSWORD");
    } else {
      assert.equal(wrongResp.status, 429);
    }
  }

  // Normal password login from the SAME IP MUST NOT be locked by sensitive-action failures
  const normalLoginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": sharedIp,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(normalLoginResp.status, 200);

  // Valid POST /delete from clean IP removes Passkey and writes security audit event
  const okPostDel = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/passkeys/dGVzdC1jcmVkLWRlbGV0ZS0wMQ/delete", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "198.51.100.89",
        Cookie: sessionCookie,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(okPostDel.status, 200);
  const okPostDelJson = await okPostDel.json();
  assert.equal(okPostDelJson.deleted, true);
  assert.equal(okPostDelJson.passkeys.length, 0);
  const delAuditEvent = await db
    .prepare("SELECT title, detail FROM events WHERE title LIKE '%移除 WebAuthn Passkey%' ORDER BY id DESC LIMIT 1")
    .first();
  assert.ok(delAuditEvent && delAuditEvent.detail.includes("YubiKey RedTeam"));

  // Localhost dev fallback works when ADMIN_PASSWORD is unset
  const devEnv = { DB: db, ALERT_EMAIL_PROVIDER: "console" };
  const devCookie = (await auth.createSessionCookie(devEnv, false, true)).cookie.split(";")[0];
  const devRegResp = await workerEntry.fetch(
    new Request("http://localhost:8788/api/v1/auth/passkeys/register-options", {
      method: "POST",
      headers: {
        "CF-Connecting-IP": "127.0.0.1",
        Cookie: devCookie,
        Origin: "http://localhost:8788",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Local Dev", current_password: "quietpulse-dev-admin" }),
    }),
    devEnv
  );
  assert.equal(devRegResp.status, 200);

  // 3. 7d history dynamic watermark: fresh deploy (empty metrics_hourly), top-of-hour gap, and cross-hour backfill
  const nodeCreated = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Watermark-Node", region_code: "CN", is_domestic: true }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  const curHour = Math.floor(nowSec / 3600) * 3600;

  // 3a. Fresh deploy (0 rows in metrics_hourly, 4 hours in metrics_raw) -> 7d MUST show all 4 hours!
  for (const offset of [-3 * 3600 + 60, -2 * 3600 + 60, -3600 + 60, 60]) {
    await db
      .prepare(
        `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
         VALUES (?, ?, 22.0, 0.3, 40.0, 0, 30.0, 1000, 2000, 5000, 6000)`
      )
      .bind(nodeCreated.id, curHour + offset)
      .run();
  }
  api.resetHistoryCacheForTest();
  const fresh7d = await (
    await api.handleServerHistory(
      nodeCreated.id,
      new URL(`https://pulse.example.com/api/v1/servers/${nodeCreated.id}/history?range=7d`),
      env
    )
  ).json();
  assert.equal(fresh7d.points.length, 4);

  // 3b. Top-of-hour Cron race: metrics_hourly has H-2, missing H-1; metrics_raw has H-1 and H -> 7d returns H-2, H-1, H with ZERO gap/overlap
  await db.prepare("DELETE FROM metrics_raw WHERE server_id = ?").bind(nodeCreated.id).run();
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 60, 15.0, 25.0, 35.0, 40.0, 30.0, 1000, 1000, 10000, 10000)`
    )
    .bind(nodeCreated.id, curHour - 2 * 3600)
    .run();
  for (const offset of [-3600 + 120, 120]) {
    await db
      .prepare(
        `INSERT INTO metrics_raw (server_id, ts, cpu_pct, load_1, mem_pct, swap_pct, disk_pct, rx_rate_bps, tx_rate_bps, rx_delta_bytes, tx_delta_bytes)
         VALUES (?, ?, 30.0, 0.5, 45.0, 0, 31.0, 2000, 2000, 8000, 8000)`
      )
      .bind(nodeCreated.id, curHour + offset)
      .run();
  }
  // ?nocache=1 forces fresh D1 read (MISS)
  const raceResp = await api.handleServerHistory(
    nodeCreated.id,
    new URL(`https://pulse.example.com/api/v1/servers/${nodeCreated.id}/history?range=7d&nocache=1`),
    env
  );
  assert.equal(raceResp.headers.get("X-History-Cache"), "MISS");
  const race7d = await raceResp.json();
  assert.deepEqual(
    race7d.points.map((p) => p.bucket_ts),
    [curHour - 2 * 3600, curHour - 3600, curHour]
  );

  // 3c. Cross-hour offline backfill via handleAgentReport immediately updates metrics_hourly AND invalidates history cache
  const backfillNode = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ name: "Backfill-7d-Node", region_code: "CN", is_domestic: true }),
      }),
      env
    )
  ).json();
  // Seed an older completed hourly bucket so maxHourly = curHour - 3600 (simulating post-HH:00 rollup)
  await db
    .prepare(
      `INSERT INTO metrics_hourly (server_id, hour_ts, samples, cpu_avg, cpu_max, mem_avg, mem_max, disk_max, rx_rate_max, tx_rate_max, rx_bytes, tx_bytes)
       VALUES (?, ?, 1, 10.0, 10.0, 20.0, 20.0, 25.0, 500, 500, 1000, 1000)`
    )
    .bind(backfillNode.id, curHour - 3600)
    .run();
  // Prime cache before backfill
  const preBackfill = await api.handleServerHistory(
    backfillNode.id,
    new URL(`https://pulse.example.com/api/v1/servers/${backfillNode.id}/history?range=7d`),
    env
  );
  assert.equal((await preBackfill.json()).points.length, 1);

  // Agent replays 2.5h outage across H-3, H-2, and current hour H
  const reportResp = await ingest.handleAgentReport(
    new Request("https://pulse.example.com/api/v1/report", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${backfillNode.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        samples: [
          {
            ts: curHour - 3 * 3600 + 300,
            boot_id: "boot-bf-1",
            uptime_sec: 1000,
            cpu_pct: 41.0,
            load_1: 0.4,
            mem_used_bytes: 512 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 5 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 100_000,
            tx_total_bytes: 100_000,
            nic: "eth0",
          },
          {
            ts: curHour - 2 * 3600 + 300,
            boot_id: "boot-bf-1",
            uptime_sec: 4600,
            cpu_pct: 42.0,
            load_1: 0.5,
            mem_used_bytes: 512 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 5 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 200_000,
            tx_total_bytes: 200_000,
            nic: "eth0",
          },
          {
            ts: nowSec - 10,
            boot_id: "boot-bf-1",
            uptime_sec: 12000,
            cpu_pct: 43.0,
            load_1: 0.6,
            mem_used_bytes: 512 * 1024 * 1024,
            mem_total_bytes: 1024 * 1024 * 1024,
            disk_used_bytes: 5 * 1024 ** 3,
            disk_total_bytes: 20 * 1024 ** 3,
            rx_total_bytes: 300_000,
            tx_total_bytes: 300_000,
            nic: "eth0",
          },
        ],
      }),
    }),
    env
  );
  assert.equal(reportResp.status, 200);

  // Immediately visible in 7d (cache invalidated -> MISS, all 4 hourly buckets present!)
  const postBackfillResp = await api.handleServerHistory(
    backfillNode.id,
    new URL(`https://pulse.example.com/api/v1/servers/${backfillNode.id}/history?range=7d`),
    env
  );
  assert.equal(postBackfillResp.headers.get("X-History-Cache"), "MISS");
  const postBackfill = await postBackfillResp.json();
  assert.deepEqual(
    postBackfill.points.map((p) => p.bucket_ts),
    [curHour - 3 * 3600, curHour - 2 * 3600, curHour - 3600, curHour]
  );

  // 4. Streaming & UTF-8 boundary tests
  // 4a. Exact maxBytes accepted, maxBytes + 1 rejected, forged small/negative/NaN Content-Length rejected
  const exactJson = JSON.stringify({ k: "a".repeat(24) }); // 32 bytes
  assert.equal(new TextEncoder().encode(exactJson).byteLength, 32);
  const exactOk = await auth.readBoundedJson(
    new Request("https://pulse.example.com/test", { method: "POST", body: exactJson }),
    32
  );
  assert.equal(exactOk.ok, true);
  const oneOver = await auth.readBoundedJson(
    new Request("https://pulse.example.com/test", {
      method: "POST",
      headers: { "Content-Length": "-5" },
      body: exactJson,
    }),
    31
  );
  assert.equal(oneOver.ok, false);
  assert.equal(oneOver.status, 413);

  // reader.cancel() throwing during oversized stream still cleanly returns 413
  const throwingCancelStream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(64).fill(0x61));
    },
    cancel() {
      throw new Error("simulated cancel error");
    },
  });
  const cancelErrRes = await auth.readBoundedJson(
    new Request("https://pulse.example.com/test", {
      method: "POST",
      headers: { "Content-Length": "10" },
      body: throwingCancelStream,
      duplex: "half",
    }),
    32
  );
  assert.equal(cancelErrRes.ok, false);
  assert.equal(cancelErrRes.status, 413);

  // 4b. readBoundedPrefixText cutting mid-3-byte Chinese UTF-8 char produces ZERO U+FFFD & <= maxBytes
  const padBytes = new Uint8Array(63).fill(0x20);
  const zhBytes = new TextEncoder().encode("静默"); // 6 bytes
  const cutPayload = new Uint8Array(padBytes.length + zhBytes.length);
  cutPayload.set(padBytes, 0);
  cutPayload.set(zhBytes, padBytes.length);
  const cutText = await updates.readBoundedPrefixText(
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(cutPayload);
          c.close();
        },
      })
    ),
    64
  );
  assert.equal(cutText.includes("\uFFFD"), false);
  assert.ok(new TextEncoder().encode(cutText).byteLength <= 64);

  // 4c. checkUpstreamRelease cancels unread 302 headResp.body cleanly
  let headBodyCancelled = false;
  const headStream = new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode("<html>redirect</html>"));
    },
    cancel() {
      headBodyCancelled = true;
    },
  });
  const updRes = await updates.checkUpstreamRelease(env, {
    force: true,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/releases/latest")) {
        return new Response(headStream, {
          status: 302,
          headers: { Location: "https://github.com/yfladgit/QuietPulse/releases/tag/v1.5.0" },
        });
      }
      return new Response("<feed></feed>", { status: 200 });
    },
  });
  assert.equal(updRes.ok, true);
  assert.equal(headBodyCancelled, true);

  // 4d. Test D1 adapter enforces Cloudflare D1's 100 bind-parameter limit & supports batch(RETURNING)
  assert.throws(() => {
    db.prepare("SELECT 1").bind(...Array.from({ length: 101 }, (_, i) => i));
  }, /too many SQL variables/i);
  await db
    .prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES ('ret_test', 'ok', 1)")
    .run();
  const [retRes] = await db.batch([
    db.prepare("DELETE FROM kv_meta WHERE key = 'ret_test' RETURNING value"),
  ]);
  assert.equal(retRes.results.length, 1);
  assert.equal(retRes.results[0].value, "ok");

  // 4e. EXPLAIN QUERY PLAN verifies zero table SCAN on new atomic pkchal & dynamic watermark history SQL
  const wmPlan = db.raw
    .prepare(
      `EXPLAIN QUERY PLAN
       WITH wm AS (
         SELECT COALESCE(MIN(2000, (SELECT MAX(hour_ts) + 3600 FROM metrics_hourly WHERE server_id = 's1' AND hour_ts >= 1000 AND hour_ts < 2000)), 1000) AS split_ts
       )
       SELECT hour_ts FROM metrics_hourly WHERE server_id = 's1' AND hour_ts >= 1000 AND hour_ts < (SELECT split_ts FROM wm)
       UNION ALL
       SELECT (ts / 3600) * 3600 AS hour_ts FROM metrics_raw WHERE server_id = 's1' AND ts >= (SELECT split_ts FROM wm) GROUP BY (ts / 3600) * 3600`
    )
    .all();
  assert.ok(wmPlan.some((r) => r.detail.includes("SEARCH metrics_hourly USING PRIMARY KEY")));
  assert.ok(wmPlan.some((r) => r.detail.includes("SEARCH metrics_raw USING PRIMARY KEY")));
  assert.ok(!wmPlan.some((r) => /^SCAN metrics_(hourly|raw)\b/.test(r.detail)));

  const pkDelPlan = db.raw
    .prepare(
      "EXPLAIN QUERY PLAN DELETE FROM kv_meta WHERE key >= 'pkchal:' AND key < 'pkchal;' AND updated_at <= 1000"
    )
    .all();
  assert.ok(pkDelPlan.some((r) => r.detail.includes("SEARCH kv_meta USING INDEX sqlite_autoindex_kv_meta_1")));

  // 4f. History Isolate cache respects 128-entry cap & overwrites existing keys cleanly without unbounded growth
  api.resetHistoryCacheForTest();
  for (let i = 0; i < 135; i++) {
    const sid = `cap-node-${i}`;
    await api.handleServerHistory(
      sid,
      new URL(`https://pulse.example.com/api/v1/servers/${sid}/history?range=7d`),
      env
    );
  }
  // Oldest evicted (MISS), newest still cached (HIT)
  const oldestEvicted = await api.handleServerHistory(
    "cap-node-0",
    new URL("https://pulse.example.com/api/v1/servers/cap-node-0/history?range=7d"),
    env
  );
  assert.equal(oldestEvicted.headers.get("X-History-Cache"), "MISS");
  const newestStillHit = await api.handleServerHistory(
    "cap-node-134",
    new URL("https://pulse.example.com/api/v1/servers/cap-node-134/history?range=7d"),
    {
      ...env,
      DB: {
        prepare() {
          throw new Error("Expected HIT for newest cached server");
        },
      },
    }
  );
  assert.equal(newestStillHit.headers.get("X-History-Cache"), "HIT");
});

test("v1.5.0 M4: revocable read-only qpro_ tokens (0 D1 reads on invalid prefix, 3-route whitelist, PII redaction, rate limit) and CF GraphQL usage", async () => {
  roTokens.resetRoTokenRateLimiterForTest();
  auth.resetLoginRateLimiterForTest();
  cfUsage.resetCfUsageCacheForTest();

  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "m4-strong-admin-password",
    SESSION_SECRET: "m4-vault-master-secret-0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
    ALERT_EMAIL_TO: "private-ops@example.com",
  };

  // Seed one node with private notes & custom report origin
  const createdSrv = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({
          name: "Tokyo-Private-01",
          region_code: "JP",
          notes: "Root SSH port 22222 / private vendor info",
        }),
      }),
      env
    )
  ).json();

  await api.handlePutSettings(
    new Request("https://pulse.example.com/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({
        emailTo: "private-ops@example.com",
        customReportOrigin: "https://ingest.example.com",
      }),
    }),
    env
  );

  // 1. Invalid prefix / malformed Bearer tokens MUST return 401 with ZERO D1 reads
  queryLog.length = 0;
  for (const badHeader of ["Bearer not_qpro_token", "Bearer qpro_tooshort", "Bearer qp_agent_1234567890"]) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/overview", {
        headers: { Authorization: badHeader },
      }),
      env
    );
    assert.equal(r.status, 401);
  }
  assert.equal(queryLog.length, 0, "Invalid prefix Bearer tokens must touch D1 0 times");

  // 2. Admin login + secondary password verification when issuing read-only token
  const { cookie } = await auth.createSessionCookie(env, true);
  const cookiePair = cookie.split(";")[0];

  const badPwdCreate = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ label: "Widget", current_password: "wrong-password" }),
    }),
    env
  );
  assert.equal(badPwdCreate.status, 401);

  const okCreateResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        label: "iPhone Scriptable",
        include_notes: false,
        current_password: env.ADMIN_PASSWORD,
      }),
    }),
    env
  );
  assert.equal(okCreateResp.status, 200);
  const okCreate = await okCreateResp.json();
  assert.match(okCreate.token, /^qpro_[a-f0-9]{48}$/);
  assert.equal(okCreate.tokens.length, 1);
  assert.equal(okCreate.tokens[0].token_hash, undefined);

  // Also issue a second token with include_notes: true
  const withNotesResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        label: "Internal Display",
        include_notes: true,
        current_password: env.ADMIN_PASSWORD,
      }),
    }),
    env
  );
  assert.equal(withNotesResp.status, 200);
  const withNotes = await withNotesResp.json();

  // 3. Valid qpro_ token: allowed on 3 read-only routes ONLY, 0 D1 writes, PII redacted
  queryLog.length = 0;
  const roOverviewResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(roOverviewResp.status, 200);
  const roOverview = await roOverviewResp.json();
  assert.equal(roOverview.notify_summary.email_to, "");
  assert.equal(roOverview.custom_report_origin, "");
  assert.equal(roOverview.default_dev_password, false);
  assert.equal(roOverview.servers[0].token_hint, "");
  assert.equal(roOverview.servers[0].notes, "");
  assert.equal(
    queryLog.some((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q)),
    false,
    "Read-only token requests must perform 0 D1 writes"
  );

  // Second token with include_notes=true sees notes, still redacts email & token_hint
  const roNotesOv = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/overview", {
        headers: { Authorization: `Bearer ${withNotes.token}` },
      }),
      env
    )
  ).json();
  assert.equal(roNotesOv.servers[0].notes, "Root SSH port 22222 / private vendor info");
  assert.equal(roNotesOv.servers[0].token_hint, "");
  assert.equal(roNotesOv.notify_summary.email_to, "");

  // History and events allowed
  const roHistResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/servers/${createdSrv.id}/history?range=24h`, {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(roHistResp.status, 200);

  const roEvResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/events", {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(roEvResp.status, 200);

  // Strict 403 rejection on ALL admin & write endpoints
  for (const [method, path] of [
    ["GET", "/api/v1/settings"],
    ["PUT", "/api/v1/settings"],
    ["GET", "/api/v1/backup/export"],
    ["GET", "/api/v1/auth/ro-tokens"],
    ["GET", "/api/v1/auth/passkeys"],
    ["GET", "/api/v1/system/cf-usage"],
    ["POST", "/api/v1/servers"],
    ["DELETE", `/api/v1/servers/${createdSrv.id}`],
  ]) {
    const denied = await workerEntry.fetch(
      new Request(`https://pulse.example.com${path}`, {
        method,
        headers: { Authorization: `Bearer ${okCreate.token}` },
      }),
      env
    );
    assert.equal(denied.status, 403, `Expected 403 for ${method} ${path}`);
  }

  // 4. Revocation immediately invalidates the token
  const revResp = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/auth/ro-tokens/${okCreate.item.id}/delete`, {
      method: "POST",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ current_password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  assert.equal(revResp.status, 200);
  const afterRev = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${okCreate.token}` },
    }),
    env
  );
  assert.equal(afterRev.status, 401);

  // 5. Isolated rate limiter: 20 bad qpro_ guesses lock at 429 (0 D1 reads) without locking admin login
  const badValidShape = `qpro_${"a".repeat(48)}`;
  for (let i = 0; i < 20; i++) {
    const r = await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/overview", {
        headers: {
          Authorization: `Bearer ${badValidShape}`,
          "CF-Connecting-IP": "203.0.113.77",
        },
      }),
      env
    );
    assert.equal(r.status, 401);
  }
  queryLog.length = 0;
  const lockedRo = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: {
        Authorization: `Bearer ${badValidShape}`,
        "CF-Connecting-IP": "203.0.113.77",
      },
    }),
    env
  );
  assert.equal(lockedRo.status, 429);
  assert.equal(queryLog.length, 0, "Rate-limited qpro_ request must perform 0 D1 reads");
  assert.equal(auth.checkLoginRateLimit("203.0.113.77").allowed, true);

  // 6. Optional Cloudflare GraphQL Real Usage panel: validation, AES-GCM storage, 5m cache & error redaction
  const badAccResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/cf-usage", {
      method: "PUT",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: true, accountId: "not-32-hex" }),
    }),
    env
  );
  assert.equal(badAccResp.status, 400);

  const cfSecretToken = "cf_analytics_ro_secret_token_9876543210";
  const saveCfResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/system/cf-usage", {
      method: "PUT",
      headers: {
        Cookie: cookiePair,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        enabled: true,
        accountId: "0123456789abcdef0123456789abcdef",
        databaseId: "11111111-2222-3333-4444-555555555555",
        scriptName: "quietpulse",
        apiToken: cfSecretToken,
      }),
    }),
    env
  );
  assert.equal(saveCfResp.status, 200);
  const saveCfData = await saveCfResp.json();
  assert.equal(saveCfData.config.has_token, true);
  assert.equal(JSON.stringify(saveCfData).includes(cfSecretToken), false);

  let graphqlCalls = 0;
  cfUsage.setCfUsageFetchForTest(async (url, init) => {
    graphqlCalls += 1;
    assert.equal(String(url), "https://api.cloudflare.com/client/v4/graphql");
    assert.equal(init.headers.Authorization, `Bearer ${cfSecretToken}`);
    return new Response(
      JSON.stringify({
        data: {
          viewer: {
            accounts: [
              {
                d1AnalyticsAdaptiveGroups: [
                  { sum: { readQueries: 5000, writeQueries: 1200, rowsRead: 250000, rowsWritten: 25000 } },
                ],
                workersInvocationsAdaptive: [{ sum: { requests: 15000, errors: 1 } }],
              },
            ],
          },
        },
      }),
      { status: 200 }
    );
  });

  try {
    const u1 = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(u1.ok, true);
    assert.equal(u1.usage.cached, false);
    assert.equal(u1.usage.d1_rows_read, 250000);
    assert.equal(u1.usage.d1_reads_pct, 5);
    assert.equal(u1.usage.d1_rows_written, 25000);
    assert.equal(u1.usage.d1_writes_pct, 25);
    assert.equal(u1.usage.worker_requests, 15000);
    assert.equal(u1.usage.worker_requests_pct, 15);
    assert.equal(graphqlCalls, 1);

    // 2nd call hits 5-minute Isolate cache
    const u2 = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(u2.usage.cached, true);
    assert.equal(graphqlCalls, 1);

    // ?force=1 bypasses cache
    const u3 = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage?force=1", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(u3.usage.cached, false);
    assert.equal(graphqlCalls, 2);

    // Error fallback redacts secret token
    cfUsage.setCfUsageFetchForTest(async () => {
      return new Response(`forbidden for ${cfSecretToken}`, { status: 403 });
    });
    const uErr = await (
      await workerEntry.fetch(
        new Request("https://pulse.example.com/api/v1/system/cf-usage?force=1", {
          headers: { Cookie: cookiePair },
        }),
        env
      )
    ).json();
    assert.equal(uErr.ok, true);
    assert.equal(uErr.usage, null);
    assert.equal(uErr.error.includes(cfSecretToken), false);
    assert.match(uErr.error, /HTTP 403/);
  } finally {
    cfUsage.setCfUsageFetchForTest(null);
  }
});

test("v1.6.0 M4: Scoped qpro_ tokens isolate /overview, /events, /history, and /billing-history with 0 D1 reads on denied nodes", async () => {
  auth.resetLoginRateLimiterForTest();
  roTokens.resetRoTokenRateLimiterForTest();

  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "ScopedRoPassword!2026",
    SESSION_SECRET: "scoped-ro-token-session-secret-0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
  };

  // Seed 2 nodes + events (including a global 'system' event!) + billing_cycle_history
  const sA = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ id: "node-alpha", name: "Alpha-Public", notes: "Alpha secret note" }),
      }),
      env
    )
  ).json();
  const sB = await (
    await api.handleCreateServer(
      new Request("https://pulse.example.com/api/v1/servers", {
        method: "POST",
        body: JSON.stringify({ id: "node-beta", name: "Beta-Private", notes: "Beta secret note" }),
      }),
      env
    )
  ).json();

  const nowSec = Math.floor(Date.now() / 1000);
  await db.batch([
    db
      .prepare(
        "INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel) VALUES (?, 'node-alpha', 'Alpha-Public', 'offline', 'critical', 'Alpha down', 'd', 0, '')"
      )
      .bind(nowSec - 10),
    db
      .prepare(
        "INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel) VALUES (?, 'node-beta', 'Beta-Private', 'offline', 'critical', 'Beta down', 'd', 0, '')"
      )
      .bind(nowSec - 5),
    db
      .prepare(
        "INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel) VALUES (?, 'system', 'QuietPulse 安全', 'system', 'info', 'System audit', 'd', 0, '')"
      )
      .bind(nowSec - 2),
    db
      .prepare(
        "INSERT INTO billing_cycle_history (server_id, cycle_key, cycle_type, billing_mode, unit_base, quota_gb, rx_bytes, tx_bytes, billable_bytes, price_label, archived_at) VALUES ('node-alpha', '2026-01-01', 'monthly', 'bidirectional', 1024, 500, 100, 200, 300, '', ?)"
      )
      .bind(nowSec - 100),
    db
      .prepare(
        "INSERT INTO billing_cycle_history (server_id, cycle_key, cycle_type, billing_mode, unit_base, quota_gb, rx_bytes, tx_bytes, billable_bytes, price_label, archived_at) VALUES ('node-beta', '2026-01-01', 'monthly', 'bidirectional', 1024, 500, 400, 500, 900, '', ?)"
      )
      .bind(nowSec - 100),
  ]);

  // Admin login and issue a scoped qpro_ token restricted ONLY to `node-alpha`
  const loginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  const cookiePair = (loginResp.headers.get("Set-Cookie") || "").split(";")[0];

  const issueResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
      method: "POST",
      headers: { Cookie: cookiePair, Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({
        label: "Alpha-Only-Widget",
        include_notes: false,
        allowed_server_ids: [sA.id, "INVALID!ID", sA.id], // tests sanitize + dedupe
        current_password: env.ADMIN_PASSWORD,
      }),
    }),
    env
  );
  assert.equal(issueResp.status, 200);
  const issued = await issueResp.json();
  assert.deepEqual(issued.item.allowed_server_ids, ["node-alpha"]);
  const roHeader = { Authorization: `Bearer ${issued.token}` };

  // 1. /overview returns ONLY node-alpha (node-beta completely absent, token_hint & notes redacted)
  const ovResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", { headers: roHeader }),
    env
  );
  assert.equal(ovResp.status, 200);
  const ov = await ovResp.json();
  assert.equal(ov.servers.length, 1);
  assert.equal(ov.servers[0].id, "node-alpha");
  assert.equal(ov.servers[0].notes, "");
  assert.equal(ov.servers[0].token_hint, "");

  // 2. /events returns ONLY node-alpha events (excludes node-beta AND global 'system' events!)
  for (const cat of ["all", "offline", "system"]) {
    const evResp = await workerEntry.fetch(
      new Request(`https://pulse.example.com/api/v1/events?category=${cat}`, { headers: roHeader }),
      env
    );
    assert.equal(evResp.status, 200);
    const evData = await evResp.json();
    assert.ok(
      evData.events.every((e) => e.server_id === "node-alpha"),
      `Scoped token leaked non-alpha event on category=${cat}: ${JSON.stringify(evData.events)}`
    );
  }

  // 3. Allowed node /history and /billing-history succeed (200)
  const okHist = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/servers/${sA.id}/history?range=24h`, { headers: roHeader }),
    env
  );
  assert.equal(okHist.status, 200);
  const okBill = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/servers/${sA.id}/billing-history`, { headers: roHeader }),
    env
  );
  assert.equal(okBill.status, 200);
  const okBillJson = await okBill.json();
  assert.equal(okBillJson.cycles.length, 1);

  // 4. Denied node /history and /billing-history fail closed with 403 and ZERO metrics/billing D1 reads!
  queryLog.length = 0;
  const denyHist = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/servers/${sB.id}/history?range=24h`, { headers: roHeader }),
    env
  );
  assert.equal(denyHist.status, 403);
  assert.equal(
    queryLog.some((q) => /metrics_raw|metrics_hourly/i.test(q)),
    false,
    "denied /history must not touch time-series tables"
  );

  queryLog.length = 0;
  const denyBill = await workerEntry.fetch(
    new Request(`https://pulse.example.com/api/v1/servers/${sB.id}/billing-history`, { headers: roHeader }),
    env
  );
  assert.equal(denyBill.status, 403);
  assert.equal(
    queryLog.some((q) => /billing_cycle_history/i.test(q)),
    false,
    "denied /billing-history must not touch billing_cycle_history table"
  );
});

test("v1.7.0 M1: POST /api/v1/servers/batch enforces auth/CSRF/403 on qpro_, 1..64 cap, 8-tag limit, 3x interval threshold, and atomic DB.batch + audit event", async () => {
  const db = createTestD1();
  const env = {
    DB: db,
    ADMIN_PASSWORD: "batch-test-password-2026",
    SESSION_SECRET: "batch-session-secret-0123456789abcdef0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
  };

  // Seed 2 nodes
  const mkNode = async (id, name, tags) =>
    (
      await api.handleCreateServer(
        new Request("https://pulse.example.com/api/v1/servers", {
          method: "POST",
          body: JSON.stringify({ id, name, region_code: "JP", monthly_quota_gb: 1000, tags }),
        }),
        env
      )
    ).json();

  const n1 = await mkNode("batch-a", "Batch-A", ["prod", "t1", "t2", "t3", "t4", "t5", "t6"]);
  const n2 = await mkNode("batch-b", "Batch-B", ["staging", "Proxy"]);

  // Login as admin & issue a qpro_ read-only token
  const loginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  const cookiePair = (loginResp.headers.get("Set-Cookie") || "").split(";")[0];

  const roIssue = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
        method: "POST",
        headers: { Cookie: cookiePair, Origin: "https://pulse.example.com", "Content-Type": "application/json" },
        body: JSON.stringify({ label: "RO-Batch-Test", current_password: env.ADMIN_PASSWORD }),
      }),
      env
    )
  ).json();

  // 1. qpro_ token MUST be rejected with 403
  const roBatchResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/servers/batch", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${roIssue.token}`,
        Origin: "https://pulse.example.com",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "mute", server_ids: [n1.id], minutes: 60 }),
    }),
    env
  );
  assert.equal(roBatchResp.status, 403);

  // 2. Missing Origin CSRF check MUST be rejected with 403
  const csrfResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/servers/batch", {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "mute", server_ids: [n1.id], minutes: 60 }),
    }),
    env
  );
  assert.equal(csrfResp.status, 403);

  const postBatch = (payload) =>
    workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/servers/batch", {
        method: "POST",
        headers: {
          Cookie: cookiePair,
          Origin: "https://pulse.example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }),
      env
    );

  // 3. Reject empty or >64 server_ids
  assert.equal((await postBatch({ action: "mute", server_ids: [], minutes: 60 })).status, 400);
  const tooMany = Array.from({ length: 65 }, (_, i) => `srv-${i}`);
  assert.equal((await postBatch({ action: "mute", server_ids: tooMany, minutes: 60 })).status, 400);

  // 4. Batch mute 4h + unmute 0
  const muteResp = await postBatch({ action: "mute", server_ids: [n1.id, n2.id], minutes: 240 });
  assert.equal(muteResp.status, 200);
  const muteBody = await muteResp.json();
  assert.equal(muteBody.updated, 2);
  const rowA1 = await db.prepare("SELECT muted_until FROM servers WHERE id = ?").bind(n1.id).first();
  const rowB1 = await db.prepare("SELECT muted_until FROM servers WHERE id = ?").bind(n2.id).first();
  assert.ok(rowA1.muted_until > Math.floor(Date.now() / 1000) + 10000);
  assert.equal(rowA1.muted_until, rowB1.muted_until);

  const unmuteResp = await postBatch({ action: "mute", server_ids: [n1.id], minutes: 0 });
  assert.equal(unmuteResp.status, 200);
  const rowA2 = await db.prepare("SELECT muted_until FROM servers WHERE id = ?").bind(n1.id).first();
  assert.equal(rowA2.muted_until, 0);

  // 5. Batch add_tags (enforces 8-tag cap & case-insensitive dedupe) and remove_tags
  const addTagsResp = await postBatch({
    action: "add_tags",
    server_ids: [n1.id, n2.id],
    tags: ["PROD", "edge", "extra"],
  });
  assert.equal(addTagsResp.status, 200);
  const tagsA = JSON.parse((await db.prepare("SELECT tags_json FROM servers WHERE id = ?").bind(n1.id).first()).tags_json);
  const tagsB = JSON.parse((await db.prepare("SELECT tags_json FROM servers WHERE id = ?").bind(n2.id).first()).tags_json);
  assert.equal(tagsA.length, 8, "add_tags must enforce 8-tag cap per node");
  assert.deepEqual(tagsA, ["prod", "t1", "t2", "t3", "t4", "t5", "t6", "edge"]);
  assert.deepEqual(tagsB, ["staging", "Proxy", "PROD", "edge", "extra"]);

  const rmTagsResp = await postBatch({
    action: "remove_tags",
    server_ids: [n1.id, n2.id],
    tags: ["proxy", "EDGE"],
  });
  assert.equal(rmTagsResp.status, 200);
  const tagsA2 = JSON.parse((await db.prepare("SELECT tags_json FROM servers WHERE id = ?").bind(n1.id).first()).tags_json);
  const tagsB2 = JSON.parse((await db.prepare("SELECT tags_json FROM servers WHERE id = ?").bind(n2.id).first()).tags_json);
  assert.ok(!tagsA2.includes("edge"));
  assert.ok(!tagsB2.includes("Proxy") && !tagsB2.includes("edge"));

  // 6. Batch update_timing enforces offline_threshold_sec >= report_interval_sec * 3
  const badTiming = await postBatch({
    action: "update_timing",
    server_ids: [n1.id, n2.id],
    report_interval_sec: 120,
    offline_threshold_sec: 300, // < 360!
  });
  assert.equal(badTiming.status, 400);

  // Only interval specified -> threshold auto-raised to >= 3x interval
  const autoRaiseTiming = await postBatch({
    action: "update_timing",
    server_ids: [n1.id, n2.id],
    report_interval_sec: 120,
  });
  assert.equal(autoRaiseTiming.status, 200);
  const tRow = await db
    .prepare("SELECT report_interval_sec, offline_threshold_sec FROM servers WHERE id = ?")
    .bind(n1.id)
    .first();
  assert.equal(tRow.report_interval_sec, 120);
  assert.equal(tRow.offline_threshold_sec, 360);

  // Explicit valid interval + threshold
  const okTiming = await postBatch({
    action: "update_timing",
    server_ids: [n1.id, n2.id],
    report_interval_sec: 90,
    offline_threshold_sec: 600,
  });
  assert.equal(okTiming.status, 200);
  const tRow2 = await db
    .prepare("SELECT report_interval_sec, offline_threshold_sec FROM servers WHERE id = ?")
    .bind(n2.id)
    .first();
  assert.equal(tRow2.report_interval_sec, 90);
  assert.equal(tRow2.offline_threshold_sec, 600);

  // 7. System audit events recorded for each successful batch operation (6 successful ops above)
  const auditEvents = await db
    .prepare(
      "SELECT category, title FROM events WHERE category = 'system' AND server_name = 'QuietPulse 批量治理' ORDER BY id ASC"
    )
    .all();
  assert.equal(auditEvents.results.length, 6);
});

test("v1.7.0 M2: GET /api/v1/events supports server-side server_id/severity/days/category=system filtering and scoped qpro_ 0-read deny", async () => {
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "events-m2-password-2026",
    SESSION_SECRET: "events-m2-secret-0123456789abcdef0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
  };

  // Seed 2 nodes
  const mkNode = async (id, name) =>
    (
      await api.handleCreateServer(
        new Request("https://pulse.example.com/api/v1/servers", {
          method: "POST",
          body: JSON.stringify({ id, name, region_code: "US", monthly_quota_gb: 500 }),
        }),
        env
      )
    ).json();
  await mkNode("ev-alpha", "Ev-Alpha");
  await mkNode("ev-beta", "Ev-Beta");

  const nowSec = Math.floor(Date.now() / 1000);
  const insertEv = db.prepare(
    "INSERT INTO events (ts, server_id, server_name, category, severity, title, detail, notified, notify_channel) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );

  // Seed:
  // - 1 early critical event on ev-alpha (5 days ago)
  // - 1 old warn event on ev-alpha (45 days ago -> excluded by days=30, included by days=90)
  // - 1 delivery_failed event on ev-alpha (2 hours ago, notified=-1)
  // - 1 global system event (1 hour ago)
  // - 160 newer info events on ev-beta (to prove server_id SQL filter beats LIMIT 150!)
  const batch = [
    insertEv.bind(nowSec - 5 * 86400, "ev-alpha", "Ev-Alpha", "offline", "critical", "Alpha Offline", "lost heartbeat", 1, "telegram"),
    insertEv.bind(nowSec - 45 * 86400, "ev-alpha", "Ev-Alpha", "resource", "warn", "Alpha Old Warn", "disk 88%", 1, "email"),
    insertEv.bind(nowSec - 7200, "ev-alpha", "Ev-Alpha", "resource", "warn", "Alpha Failed Delivery", "webhook timeout", -1, "webhook"),
    insertEv.bind(nowSec - 3600, "system", "QuietPulse 系统", "system", "info", "Admin Audit", "config updated", 0, "none"),
  ];
  for (let i = 0; i < 160; i++) {
    batch.push(
      insertEv.bind(nowSec - 3000 + i, "ev-beta", "Ev-Beta", "resource", "ok", `Beta OK ${i}`, "normal", 0, "none")
    );
  }
  await db.batch(batch);

  // Login as admin + issue scoped qpro_ token restricted to ev-alpha
  const loginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  const cookiePair = (loginResp.headers.get("Set-Cookie") || "").split(";")[0];

  const roIssue = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
        method: "POST",
        headers: { Cookie: cookiePair, Origin: "https://pulse.example.com", "Content-Type": "application/json" },
        body: JSON.stringify({
          label: "Scoped-Alpha-M2",
          current_password: env.ADMIN_PASSWORD,
          allowed_server_ids: ["ev-alpha"],
        }),
      }),
      env
    )
  ).json();

  // 1. Admin server_id=ev-alpha&days=30 finds the 2 recent alpha events even behind 160 newer beta events
  const rAlpha30 = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?server_id=ev-alpha&days=30", {
        headers: { Cookie: cookiePair },
      }),
      env
    )
  ).json();
  assert.equal(rAlpha30.events.length, 2);
  assert.ok(rAlpha30.events.every((e) => e.server_id === "ev-alpha"));

  // 2. days=90 includes the 45-day-old event as well
  const rAlpha90 = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?server_id=ev-alpha&days=90", {
        headers: { Cookie: cookiePair },
      }),
      env
    )
  ).json();
  assert.equal(rAlpha90.events.length, 3);

  // 3. severity=critical & severity=delivery_failed & severity=alerts
  const rCrit = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?severity=critical&days=30", {
        headers: { Cookie: cookiePair },
      }),
      env
    )
  ).json();
  assert.equal(rCrit.events.length, 1);
  assert.equal(rCrit.events[0].title, "Alpha Offline");

  const rFail = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?severity=delivery_failed&days=30", {
        headers: { Cookie: cookiePair },
      }),
      env
    )
  ).json();
  assert.equal(rFail.events.length, 1);
  assert.equal(rFail.events[0].notified, -1);

  const rAlerts = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?severity=alerts&days=30", {
        headers: { Cookie: cookiePair },
      }),
      env
    )
  ).json();
  assert.equal(rAlerts.events.length, 2);
  assert.ok(rAlerts.events.every((e) => e.severity === "warn" || e.severity === "critical"));

  // 4. category=system returns system audit events for admin
  const rSys = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?category=system&days=30", {
        headers: { Cookie: cookiePair },
      }),
      env
    )
  ).json();
  assert.ok(rSys.events.some((e) => e.title === "Admin Audit" && e.category === "system"));

  // 5. Scoped qpro_ requesting unauthorized server_id=ev-beta returns [] with ZERO events table D1 reads
  queryLog.length = 0;
  const rScopedDeny = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?server_id=ev-beta&days=30", {
        headers: { Authorization: `Bearer ${roIssue.token}` },
      }),
      env
    )
  ).json();
  assert.equal(rScopedDeny.ok, true);
  assert.deepEqual(rScopedDeny.events, []);
  assert.equal(
    queryLog.some((q) => /FROM\s+events\b/i.test(q)),
    false,
    "scoped qpro_ requesting unauthorized server_id must perform 0 reads against events table"
  );

  // Scoped qpro_ requesting category=system gets [] (global system events excluded)
  const rScopedSys = await (
    await workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/events?category=system&days=30", {
        headers: { Authorization: `Bearer ${roIssue.token}` },
      }),
      env
    )
  ).json();
  assert.deepEqual(rScopedSys.events, []);
});

test("v1.7.0 M3: qpro_ optional TTL expiry returns 401 TOKEN_EXPIRED with 0 D1 writes and preserves permanent backward compatibility", async () => {
  roTokens.resetRoTokenRateLimiterForTest();
  const queryLog = [];
  const db = createTestD1(queryLog);
  const env = {
    DB: db,
    ADMIN_PASSWORD: "ttl-m3-password-2026",
    SESSION_SECRET: "ttl-m3-secret-0123456789abcdef0123456789abcdef",
    ALERT_EMAIL_PROVIDER: "console",
  };

  const loginResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/auth/login", {
      method: "POST",
      headers: { Origin: "https://pulse.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
    }),
    env
  );
  const cookiePair = (loginResp.headers.get("Set-Cookie") || "").split(";")[0];
  const postRo = (payload) =>
    workerEntry.fetch(
      new Request("https://pulse.example.com/api/v1/auth/ro-tokens", {
        method: "POST",
        headers: {
          Cookie: cookiePair,
          Origin: "https://pulse.example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ current_password: env.ADMIN_PASSWORD, ...payload }),
      }),
      env
    );

  // 1. Reject invalid ttl_days
  assert.equal((await postRo({ label: "Bad-Neg", ttl_days: -1 })).status, 400);
  assert.equal((await postRo({ label: "Bad-Over", ttl_days: 366 })).status, 400);
  assert.equal((await postRo({ label: "Bad-Float", ttl_days: 7.5 })).status, 400);

  // 2. Permanent token (ttl_days=0) has expires_at=null and succeeds
  const perm = await (await postRo({ label: "Perm-Widget", ttl_days: 0 })).json();
  assert.equal(perm.ok, true);
  assert.equal(perm.item.expires_at, null);
  const permCheck = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${perm.token}` },
    }),
    env
  );
  assert.equal(permCheck.status, 200);

  // 3. Expiring token (ttl_days=7) sets expires_at = created_at + 7*86400 and works while valid
  const temp = await (await postRo({ label: "Temp-7d", ttl_days: 7 })).json();
  assert.equal(temp.ok, true);
  assert.equal(temp.item.expires_at, temp.item.created_at + 7 * 86400);
  const validCheck = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${temp.token}` },
    }),
    env
  );
  assert.equal(validCheck.status, 200);

  // 4. Backdate expires_at in kv_meta to simulate expiry -> 401 TOKEN_EXPIRED with ZERO D1 writes!
  const storedRaw = await db.prepare("SELECT value FROM kv_meta WHERE key = 'readonly_tokens'").first("value");
  const storedList = JSON.parse(storedRaw);
  const targetEntry = storedList.find((t) => t.id === temp.item.id);
  targetEntry.expires_at = Math.floor(Date.now() / 1000) - 60;
  // Also simulate legacy token without expires_at property
  delete storedList.find((t) => t.id === perm.item.id).expires_at;
  await db
    .prepare("UPDATE kv_meta SET value = ? WHERE key = 'readonly_tokens'")
    .bind(JSON.stringify(storedList))
    .run();

  queryLog.length = 0;
  const expiredResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${temp.token}` },
    }),
    env
  );
  assert.equal(expiredResp.status, 401);
  const expiredBody = await expiredResp.json();
  assert.equal(expiredBody.ok, false);
  assert.equal(expiredBody.code, "TOKEN_EXPIRED");
  assert.equal(
    queryLog.some((q) => /^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q)),
    false,
    `expired token verification must perform 0 D1 writes, got: ${JSON.stringify(queryLog)}`
  );

  // Legacy token lacking expires_at continues to work seamlessly
  const legacyResp = await workerEntry.fetch(
    new Request("https://pulse.example.com/api/v1/overview", {
      headers: { Authorization: `Bearer ${perm.token}` },
    }),
    env
  );
  assert.equal(legacyResp.status, 200);
});
