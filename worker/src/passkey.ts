import { toBase64Url, fromBase64Url, randomHex } from "./auth";
import type { Env } from "./types";

export interface StoredPasskeyCredential {
  id: string; // base64url credentialId
  public_key: string; // base64url SPKI P-256 or raw 65-byte EC point / SPKI Ed25519
  alg: number; // -7 (ES256) or -8 (EdDSA)
  sign_count: number;
  label: string;
  created_at: number;
  last_used_at: number;
}

export interface PublicPasskeyItem {
  id: string;
  hint: string;
  alg: number;
  label: string;
  created_at: number;
  last_used_at: number;
}

interface PendingChallengeRecord {
  challenge: string; // base64url
  rp_id: string;
  origin: string;
  purpose: "register" | "login";
  label?: string;
  expires_at: number;
}

const PASSKEYS_META_KEY = "auth_passkeys";
const CHALLENGE_PREFIX = "pkchal:";
export const PASSKEY_CHALLENGE_TTL_SEC = 180; // 3 minutes
const MAX_PASSKEYS = 5;
export const MAX_ACTIVE_LOGIN_CHALLENGES = 100;
export const MAX_ACTIVE_REGISTER_CHALLENGES = 16;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return new Uint8Array(digest);
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export async function derivePasskeyUserId(rpId: string): Promise<string> {
  const userIdHash = await sha256Bytes(encoder.encode(`quietpulse-admin:${rpId}`));
  return toBase64Url(userIdHash.slice(0, 16));
}

export function resolveRpIdAndOrigin(req: Request): { ok: true; rpId: string; origin: string } | { ok: false; error: string } {
  let u: URL;
  try {
    u = new URL(req.url);
  } catch {
    return { ok: false, error: "Invalid request URL" };
  }
  const host = u.hostname.toLowerCase();
  if (host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return {
      ok: false,
      error: "WebAuthn Passkey 不支持纯 IP（127.0.0.1），本地调试请改用 http://localhost 访问",
    };
  }
  if (u.protocol !== "https:" && host !== "localhost") {
    return { ok: false, error: "WebAuthn Passkey requires HTTPS or localhost" };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) {
    return { ok: false, error: "WebAuthn Passkey requires a domain name (not a raw IP address)" };
  }
  return { ok: true, rpId: host, origin: u.origin };
}

export async function loadStoredPasskeys(env: Env): Promise<StoredPasskeyCredential[]> {
  try {
    const row = await env.DB.prepare("SELECT value FROM kv_meta WHERE key = ?")
      .bind(PASSKEYS_META_KEY)
      .first<{ value: string }>();
    if (!row?.value) return [];
    const parsed = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is StoredPasskeyCredential =>
        p &&
        typeof p === "object" &&
        typeof p.id === "string" &&
        typeof p.public_key === "string" &&
        typeof p.alg === "number"
    );
  } catch {
    return [];
  }
}

export function toPublicPasskeyList(list: StoredPasskeyCredential[]): PublicPasskeyItem[] {
  return list.map((p) => ({
    id: p.id,
    hint: p.id.length > 10 ? `${p.id.slice(0, 6)}...${p.id.slice(-4)}` : p.id,
    alg: p.alg,
    label: p.label || "Passkey",
    created_at: p.created_at || 0,
    last_used_at: p.last_used_at || 0,
  }));
}

async function saveStoredPasskeys(env: Env, list: StoredPasskeyCredential[], nowSec: number): Promise<void> {
  if (list.length === 0) {
    await env.DB.prepare("DELETE FROM kv_meta WHERE key = ?").bind(PASSKEYS_META_KEY).run();
    return;
  }
  await env.DB.prepare("INSERT OR REPLACE INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)")
    .bind(PASSKEYS_META_KEY, JSON.stringify(list), nowSec)
    .run();
}

export function buildPruneExpiredPasskeyChallengesStmt(env: Env, nowSec: number): D1PreparedStatement {
  // Single PK-range DELETE clears ALL expired/corrupt pkchal:* rows in one pass (no LIMIT 200 gap).
  return env.DB.prepare(
    `DELETE FROM kv_meta
     WHERE key >= 'pkchal:' AND key < 'pkchal;'
       AND (
         updated_at <= ?
         OR NOT json_valid(value)
         OR COALESCE(CAST(json_extract(value, '$.expires_at') AS INTEGER), 0) <= ?
       )`
  ).bind(nowSec - PASSKEY_CHALLENGE_TTL_SEC, nowSec);
}

async function issueChallenge(
  env: Env,
  purpose: "register" | "login",
  rpId: string,
  origin: string,
  label = ""
): Promise<
  | { ok: true; challengeId: string; challengeB64: string }
  | { ok: false; status: 429; error: string }
> {
  const nowSec = Math.floor(Date.now() / 1000);
  const rawChal = new Uint8Array(32);
  crypto.getRandomValues(rawChal);
  const challengeB64 = toBase64Url(rawChal);
  const challengeId = randomHex(12);

  const rec: PendingChallengeRecord = {
    challenge: challengeB64,
    rp_id: rpId,
    origin,
    purpose,
    label,
    expires_at: nowSec + PASSKEY_CHALLENGE_TTL_SEC,
  };
  const maxActive =
    purpose === "register" ? MAX_ACTIVE_REGISTER_CHALLENGES : MAX_ACTIVE_LOGIN_CHALLENGES;

  // Execute full expired purge + conditional capped INSERT inside ONE atomic D1 batch transaction
  // so concurrent distributed bursts across edge Isolates cannot bypass global challenge caps.
  const [, insertRes] = await env.DB.batch([
    buildPruneExpiredPasskeyChallengesStmt(env, nowSec),
    env.DB.prepare(
      `INSERT INTO kv_meta (key, value, updated_at)
       SELECT ?, ?, ?
       WHERE (
         SELECT COUNT(*)
         FROM kv_meta
         WHERE key >= 'pkchal:' AND key < 'pkchal;'
           AND COALESCE(json_extract(value, '$.purpose'), 'login') = ?
       ) < ?`
    ).bind(`${CHALLENGE_PREFIX}${challengeId}`, JSON.stringify(rec), nowSec, purpose, maxActive),
  ]);

  if ((insertRes?.meta?.changes ?? 0) < 1) {
    return {
      ok: false,
      status: 429,
      error:
        purpose === "register"
          ? "待完成的 Passkey 注册请求过多，请稍后再试"
          : "当前 Passkey 登录请求过多，请稍后再试",
    };
  }

  return { ok: true, challengeId, challengeB64 };
}

async function consumeChallenge(
  env: Env,
  challengeId: string,
  expectedPurpose: "register" | "login"
): Promise<PendingChallengeRecord | null> {
  if (!challengeId || !/^[0-9a-f]{16,40}$/.test(challengeId)) return null;
  const consumed = await env.DB.prepare("DELETE FROM kv_meta WHERE key = ? RETURNING value")
    .bind(`${CHALLENGE_PREFIX}${challengeId}`)
    .first<{ value: string }>();
  if (!consumed?.value) return null;
  try {
    const rec = JSON.parse(consumed.value) as PendingChallengeRecord;
    const nowSec = Math.floor(Date.now() / 1000);
    if (rec.purpose !== expectedPurpose || !rec.expires_at || rec.expires_at < nowSec) {
      return null;
    }
    return rec;
  } catch {
    return null;
  }
}

// ---------------- Minimal Safe CBOR COSE_Key Decoder (Zero Dependencies) ----------------

interface CborCursor {
  buf: Uint8Array;
  pos: number;
}

function readCborUint(cur: CborCursor, addl: number): number {
  if (addl < 24) return addl;
  if (addl === 24) {
    if (cur.pos + 1 > cur.buf.length) throw new Error("CBOR truncated uint8");
    return cur.buf[cur.pos++];
  }
  if (addl === 25) {
    if (cur.pos + 2 > cur.buf.length) throw new Error("CBOR truncated uint16");
    const v = (cur.buf[cur.pos] << 8) | cur.buf[cur.pos + 1];
    cur.pos += 2;
    return v;
  }
  if (addl === 26) {
    if (cur.pos + 4 > cur.buf.length) throw new Error("CBOR truncated uint32");
    const v =
      cur.buf[cur.pos] * 0x1000000 +
      ((cur.buf[cur.pos + 1] << 16) | (cur.buf[cur.pos + 2] << 8) | cur.buf[cur.pos + 3]);
    cur.pos += 4;
    return v;
  }
  throw new Error("CBOR integer size unsupported");
}

function readCborItem(cur: CborCursor, depth = 0): unknown {
  if (depth > 8 || cur.pos >= cur.buf.length) throw new Error("CBOR bounds/depth exceeded");
  const initial = cur.buf[cur.pos++];
  const major = initial >> 5;
  const addl = initial & 0x1f;

  if (major === 0) return readCborUint(cur, addl);
  if (major === 1) return -1 - readCborUint(cur, addl);
  if (major === 2) {
    const len = readCborUint(cur, addl);
    if (len > 4096 || cur.pos + len > cur.buf.length) throw new Error("CBOR bstr overflow");
    const out = cur.buf.slice(cur.pos, cur.pos + len);
    cur.pos += len;
    return out;
  }
  if (major === 3) {
    const len = readCborUint(cur, addl);
    if (len > 4096 || cur.pos + len > cur.buf.length) throw new Error("CBOR tstr overflow");
    const out = decoder.decode(cur.buf.subarray(cur.pos, cur.pos + len));
    cur.pos += len;
    return out;
  }
  if (major === 4) {
    const len = readCborUint(cur, addl);
    if (len > 64) throw new Error("CBOR array too large");
    const arr: unknown[] = [];
    for (let i = 0; i < len; i++) arr.push(readCborItem(cur, depth + 1));
    return arr;
  }
  if (major === 5) {
    const len = readCborUint(cur, addl);
    if (len > 64) throw new Error("CBOR map too large");
    const map = new Map<unknown, unknown>();
    for (let i = 0; i < len; i++) {
      const k = readCborItem(cur, depth + 1);
      const v = readCborItem(cur, depth + 1);
      map.set(k, v);
    }
    return map;
  }
  if (major === 7) {
    if (addl === 20) return false;
    if (addl === 21) return true;
    if (addl === 22) return null;
  }
  throw new Error(`Unsupported CBOR major type ${major}`);
}

/**
 * Wraps uncompressed P-256 point (0x04 || X[32] || Y[32]) into standard ASN.1 SPKI DER.
 */
function buildP256SpkiFromXY(x: Uint8Array, y: Uint8Array): Uint8Array {
  // ASN.1 SPKI header for id-ecPublicKey + secp256r1 (26 bytes) + 0x04 + X(32) + Y(32) = 91 bytes
  const header = new Uint8Array([
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
    0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04,
  ]);
  const out = new Uint8Array(header.length + 64);
  out.set(header, 0);
  out.set(x, header.length);
  out.set(y, header.length + 32);
  return out;
}

/**
 * Wraps raw 32-byte Ed25519 public key into standard ASN.1 SPKI DER (44 bytes).
 */
function buildEd25519Spki(rawPub: Uint8Array): Uint8Array {
  const header = new Uint8Array([
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
  ]);
  return concatBytes(header, rawPub);
}

/**
 * Converts ASN.1 DER ECDSA signature (`SEQUENCE { INTEGER r, INTEGER s }`) into
 * IEEE P1363 fixed 64-byte `r || s` expected by Web Crypto `crypto.subtle.verify("ECDSA")`.
 */
export function ecdsaDerToP1363(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der.length > 74 || der[0] !== 0x30) return null;
  let offset = 1;
  let seqLen = der[offset++];
  if (seqLen & 0x80) {
    const nBytes = seqLen & 0x7f;
    if (nBytes !== 1 || offset >= der.length) return null;
    seqLen = der[offset++];
  }
  if (offset + seqLen !== der.length) return null;

  const readInt32 = (): Uint8Array | null => {
    if (offset + 2 > der.length || der[offset] !== 0x02) return null;
    offset++;
    const len = der[offset++];
    if (len < 1 || len > 33 || offset + len > der.length) return null;
    let slice = der.subarray(offset, offset + len);
    offset += len;
    while (slice.length > 32 && slice[0] === 0x00) {
      slice = slice.subarray(1);
    }
    if (slice.length > 32) return null;
    const padded = new Uint8Array(32);
    padded.set(slice, 32 - slice.length);
    return padded;
  };

  const r = readInt32();
  const s = readInt32();
  if (!r || !s || offset !== der.length) return null;
  return concatBytes(r, s);
}

export interface ParsedAuthData {
  rpIdHash: Uint8Array;
  flags: number;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
  credentialId?: Uint8Array;
  spkiPublicKey?: Uint8Array;
  alg?: number;
}

export function parseAuthenticatorData(authData: Uint8Array, expectAttestedCred: boolean): ParsedAuthData | null {
  if (authData.length < 37) return null;
  const rpIdHash = authData.slice(0, 32);
  const flags = authData[32];
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const hasAttested = (flags & 0x40) !== 0;
  const signCount =
    authData[33] * 0x1000000 + ((authData[34] << 16) | (authData[35] << 8) | authData[36]);

  if (!expectAttestedCred) {
    return { rpIdHash, flags, userPresent, userVerified, signCount };
  }
  if (!hasAttested || authData.length < 55) return null;

  // Skip 16-byte AAGUID at [37..53]
  const credIdLen = (authData[53] << 8) | authData[54];
  if (credIdLen < 16 || credIdLen > 512 || 55 + credIdLen >= authData.length) return null;
  const credentialId = authData.slice(55, 55 + credIdLen);

  // Decode COSE_Key CBOR map starting at 55 + credIdLen
  const cur: CborCursor = { buf: authData, pos: 55 + credIdLen };
  const coseKey = readCborItem(cur);
  if (!(coseKey instanceof Map)) return null;

  const kty = coseKey.get(1);
  const alg = coseKey.get(3);
  const crv = coseKey.get(-1);

  // ES256: kty=2 (EC2), alg=-7, crv=1 (P-256)
  if (kty === 2 && alg === -7 && crv === 1) {
    const x = coseKey.get(-2);
    const y = coseKey.get(-3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) {
      return null;
    }
    return {
      rpIdHash,
      flags,
      userPresent,
      userVerified,
      signCount,
      credentialId,
      spkiPublicKey: buildP256SpkiFromXY(x, y),
      alg: -7,
    };
  }

  // EdDSA: kty=1 (OKP), alg=-8, crv=6 (Ed25519)
  if (kty === 1 && alg === -8 && crv === 6) {
    const x = coseKey.get(-2);
    if (!(x instanceof Uint8Array) || x.length !== 32) return null;
    return {
      rpIdHash,
      flags,
      userPresent,
      userVerified,
      signCount,
      credentialId,
      spkiPublicKey: buildEd25519Spki(x),
      alg: -8,
    };
  }

  return null;
}

export function extractAuthDataFromAttestationObject(attObjBytes: Uint8Array): Uint8Array | null {
  try {
    const cur: CborCursor = { buf: attObjBytes, pos: 0 };
    const root = readCborItem(cur);
    if (!(root instanceof Map)) return null;
    const authData = root.get("authData");
    return authData instanceof Uint8Array ? authData : null;
  } catch {
    return null;
  }
}

function validateClientDataJson(
  clientDataBytes: Uint8Array,
  expectedType: "webauthn.create" | "webauthn.get",
  expectedChallenge: string,
  expectedOrigin: string
): boolean {
  try {
    const parsed = JSON.parse(decoder.decode(clientDataBytes)) as {
      type?: string;
      challenge?: string;
      origin?: string;
      crossOrigin?: boolean;
    };
    if (parsed.type !== expectedType) return false;
    if (parsed.challenge !== expectedChallenge) return false;
    if (parsed.origin !== expectedOrigin) return false;
    if (parsed.crossOrigin === true) return false;
    return true;
  } catch {
    return false;
  }
}

async function verifyWebAuthnAssertionSignature(
  spkiBytes: Uint8Array,
  alg: number,
  signedPayload: Uint8Array,
  signatureBytes: Uint8Array
): Promise<boolean> {
  try {
    if (alg === -7) {
      const p1363Sig = ecdsaDerToP1363(signatureBytes);
      if (!p1363Sig) return false;
      const key = await crypto.subtle.importKey(
        "spki",
        spkiBytes as BufferSource,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      );
      return await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        p1363Sig as BufferSource,
        signedPayload as BufferSource
      );
    }
    if (alg === -8) {
      const key = await crypto.subtle.importKey(
        "spki",
        spkiBytes as BufferSource,
        { name: "Ed25519" },
        false,
        ["verify"]
      );
      return await crypto.subtle.verify(
        { name: "Ed25519" },
        key,
        signatureBytes as BufferSource,
        signedPayload as BufferSource
      );
    }
    return false;
  } catch {
    return false;
  }
}

// ---------------- High-Level Registration & Authentication Ceremonies ----------------

export async function createRegistrationOptions(
  req: Request,
  env: Env,
  label = ""
): Promise<
  | {
      ok: true;
      challenge_id: string;
      options: {
        challenge: string;
        rp: { name: string; id: string };
        user: { id: string; name: string; displayName: string };
        pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
        timeout: number;
        attestation: "none";
        authenticatorSelection: {
          residentKey: "preferred";
          userVerification: "preferred";
        };
        excludeCredentials: Array<{ type: "public-key"; id: string }>;
      };
    }
  | { ok: false; status: number; error: string }
> {
  const rp = resolveRpIdAndOrigin(req);
  if (!rp.ok) return { ok: false, status: 400, error: rp.error };

  const existing = await loadStoredPasskeys(env);
  if (existing.length >= MAX_PASSKEYS) {
    return {
      ok: false,
      status: 400,
      error: `最多允许绑定 ${MAX_PASSKEYS} 把硬件通行密钥 (Passkey)，请先移除旧密钥`,
    };
  }

  const cleanLabel = (label || "").trim().slice(0, 40) || `Passkey #${existing.length + 1}`;
  const issued = await issueChallenge(env, "register", rp.rpId, rp.origin, cleanLabel);
  if (!issued.ok) {
    return { ok: false, status: issued.status, error: issued.error };
  }
  const { challengeId, challengeB64 } = issued;

  // Deterministic non-secret admin user handle per RP ID
  const userIdB64 = await derivePasskeyUserId(rp.rpId);

  return {
    ok: true,
    challenge_id: challengeId,
    options: {
      challenge: challengeB64,
      rp: { name: "QuietPulse", id: rp.rpId },
      user: {
        id: userIdB64,
        name: "admin",
        displayName: "QuietPulse Admin",
      },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 }, // ES256 (Touch ID / Face ID / Windows Hello / Android / YubiKey)
        { type: "public-key", alg: -8 }, // Ed25519
      ],
      timeout: 60000,
      attestation: "none",
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "preferred",
      },
      excludeCredentials: existing.map((c) => ({ type: "public-key", id: c.id })),
    },
  };
}

export async function verifyAndStoreRegistration(
  req: Request,
  env: Env,
  payload: {
    challenge_id?: unknown;
    id?: unknown;
    client_data_json?: unknown;
    attestation_object?: unknown;
    public_key_spki?: unknown;
    alg?: unknown;
    label?: unknown;
  }
): Promise<{ ok: true; passkeys: PublicPasskeyItem[] } | { ok: false; status: number; error: string }> {
  const rp = resolveRpIdAndOrigin(req);
  if (!rp.ok) return { ok: false, status: 400, error: rp.error };

  const challengeId = typeof payload.challenge_id === "string" ? payload.challenge_id.trim() : "";
  const chal = await consumeChallenge(env, challengeId, "register");
  if (!chal || chal.rp_id !== rp.rpId || chal.origin !== rp.origin) {
    return { ok: false, status: 400, error: "Passkey 注册挑战已过期或不匹配，请重试" };
  }

  const credIdStr = typeof payload.id === "string" ? payload.id.trim() : "";
  const credIdBytes = fromBase64Url(credIdStr);
  const clientDataBytes =
    typeof payload.client_data_json === "string" ? fromBase64Url(payload.client_data_json) : null;
  const attObjBytes =
    typeof payload.attestation_object === "string"
      ? fromBase64Url(payload.attestation_object)
      : null;

  if (!credIdBytes || !clientDataBytes || !attObjBytes) {
    return { ok: false, status: 400, error: "无效的 WebAuthn 注册响应负载" };
  }

  if (!validateClientDataJson(clientDataBytes, "webauthn.create", chal.challenge, chal.origin)) {
    return { ok: false, status: 400, error: "WebAuthn clientDataJSON 校验未通过" };
  }

  const authDataBytes = extractAuthDataFromAttestationObject(attObjBytes);
  if (!authDataBytes) {
    return { ok: false, status: 400, error: "无法解析 attestationObject" };
  }

  let parsedAuth: ParsedAuthData | null = null;
  try {
    parsedAuth = parseAuthenticatorData(authDataBytes, true);
  } catch {
    parsedAuth = null;
  }
  if (!parsedAuth || !parsedAuth.userPresent || !parsedAuth.credentialId || !parsedAuth.spkiPublicKey || !parsedAuth.alg) {
    return { ok: false, status: 400, error: "不支持的认证器公钥算法（仅支持 ES256 P-256 与 Ed25519）" };
  }

  const expectedRpHash = await sha256Bytes(encoder.encode(chal.rp_id));
  if (!timingSafeEqualBytes(parsedAuth.rpIdHash, expectedRpHash)) {
    return { ok: false, status: 400, error: "RP ID 哈希不匹配" };
  }

  if (!timingSafeEqualBytes(parsedAuth.credentialId, credIdBytes)) {
    return { ok: false, status: 400, error: "Credential ID 不一致" };
  }

  const existing = await loadStoredPasskeys(env);
  if (existing.length >= MAX_PASSKEYS) {
    return { ok: false, status: 400, error: `最多允许绑定 ${MAX_PASSKEYS} 把 Passkey` };
  }
  const canonicalId = toBase64Url(parsedAuth.credentialId);
  if (existing.some((c) => c.id === canonicalId)) {
    return { ok: false, status: 409, error: "该 Passkey 已绑定过" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const customLabel =
    (typeof payload.label === "string" ? payload.label.trim() : "") ||
    chal.label ||
    `Passkey #${existing.length + 1}`;

  existing.push({
    id: canonicalId,
    public_key: toBase64Url(parsedAuth.spkiPublicKey),
    alg: parsedAuth.alg,
    sign_count: parsedAuth.signCount,
    label: customLabel.slice(0, 40),
    created_at: nowSec,
    last_used_at: nowSec,
  });

  await saveStoredPasskeys(env, existing, nowSec);
  return { ok: true, passkeys: toPublicPasskeyList(existing) };
}

export async function createLoginAssertionOptions(
  req: Request,
  env: Env
): Promise<
  | {
      ok: true;
      challenge_id: string;
      options: {
        challenge: string;
        rpId: string;
        timeout: number;
        userVerification: "preferred";
        allowCredentials: Array<{ type: "public-key"; id: string }>;
      };
    }
  | { ok: false; status: number; error: string }
> {
  const rp = resolveRpIdAndOrigin(req);
  if (!rp.ok) return { ok: false, status: 400, error: rp.error };

  const existing = await loadStoredPasskeys(env);
  if (existing.length === 0) {
    return { ok: false, status: 404, error: "当前尚未绑定任何 Passkey，请先使用口令登录后在「设置 → 系统」中添加" };
  }

  const issued = await issueChallenge(env, "login", rp.rpId, rp.origin);
  if (!issued.ok) {
    return { ok: false, status: issued.status, error: issued.error };
  }
  const { challengeId, challengeB64 } = issued;
  return {
    ok: true,
    challenge_id: challengeId,
    options: {
      challenge: challengeB64,
      rpId: rp.rpId,
      timeout: 60000,
      userVerification: "preferred",
      allowCredentials: existing.map((c) => ({ type: "public-key", id: c.id })),
    },
  };
}

export async function verifyLoginAssertion(
  req: Request,
  env: Env,
  payload: {
    challenge_id?: unknown;
    id?: unknown;
    authenticator_data?: unknown;
    client_data_json?: unknown;
    signature?: unknown;
  }
): Promise<{ ok: true; credentialLabel: string } | { ok: false; status: number; error: string }> {
  const rp = resolveRpIdAndOrigin(req);
  if (!rp.ok) return { ok: false, status: 400, error: rp.error };

  const challengeId = typeof payload.challenge_id === "string" ? payload.challenge_id.trim() : "";
  const chal = await consumeChallenge(env, challengeId, "login");
  if (!chal || chal.rp_id !== rp.rpId || chal.origin !== rp.origin) {
    return { ok: false, status: 401, error: "Passkey 登录挑战已过期，请重试" };
  }

  const credIdStr = typeof payload.id === "string" ? payload.id.trim() : "";
  const authDataBytes =
    typeof payload.authenticator_data === "string"
      ? fromBase64Url(payload.authenticator_data)
      : null;
  const clientDataBytes =
    typeof payload.client_data_json === "string" ? fromBase64Url(payload.client_data_json) : null;
  const sigBytes =
    typeof payload.signature === "string" ? fromBase64Url(payload.signature) : null;

  if (!credIdStr || !authDataBytes || !clientDataBytes || !sigBytes) {
    return { ok: false, status: 400, error: "无效的 Passkey 签名断言数据" };
  }

  const existing = await loadStoredPasskeys(env);
  const matched = existing.find((c) => c.id === credIdStr);
  if (!matched) {
    return { ok: false, status: 401, error: "未识别的 Passkey 凭证" };
  }

  if (!validateClientDataJson(clientDataBytes, "webauthn.get", chal.challenge, chal.origin)) {
    return { ok: false, status: 401, error: "Passkey clientDataJSON 校验失败" };
  }

  const parsedAuth = parseAuthenticatorData(authDataBytes, false);
  if (!parsedAuth || !parsedAuth.userPresent) {
    return { ok: false, status: 401, error: "认证器状态标志位校验失败" };
  }

  const expectedRpHash = await sha256Bytes(encoder.encode(chal.rp_id));
  if (!timingSafeEqualBytes(parsedAuth.rpIdHash, expectedRpHash)) {
    return { ok: false, status: 401, error: "Passkey 域名 RP ID 不匹配" };
  }

  // Clone detection: if both stored and incoming counters are > 0, incoming must strictly advance
  if (matched.sign_count > 0 && parsedAuth.signCount > 0 && parsedAuth.signCount <= matched.sign_count) {
    return { ok: false, status: 401, error: "检测到认证器签名计数器回退异常，已拒绝登录" };
  }

  const spkiBytes = fromBase64Url(matched.public_key);
  if (!spkiBytes) {
    return { ok: false, status: 500, error: "存储的公钥格式损坏" };
  }

  const clientDataHash = await sha256Bytes(clientDataBytes);
  const signedPayload = concatBytes(authDataBytes, clientDataHash);
  const validSig = await verifyWebAuthnAssertionSignature(
    spkiBytes,
    matched.alg,
    signedPayload,
    sigBytes
  );
  if (!validSig) {
    return { ok: false, status: 401, error: "Passkey 数字签名校验未通过" };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  matched.sign_count = Math.max(matched.sign_count, parsedAuth.signCount);
  matched.last_used_at = nowSec;
  await saveStoredPasskeys(env, existing, nowSec);

  return { ok: true, credentialLabel: matched.label };
}

export async function deleteStoredPasskey(
  env: Env,
  credentialId: string
): Promise<{ ok: boolean; removed?: PublicPasskeyItem; passkeys: PublicPasskeyItem[] }> {
  const existing = await loadStoredPasskeys(env);
  const removedRaw = existing.find((c) => c.id === credentialId);
  const next = existing.filter((c) => c.id !== credentialId);
  const nowSec = Math.floor(Date.now() / 1000);
  await saveStoredPasskeys(env, next, nowSec);
  return {
    ok: next.length !== existing.length,
    removed: removedRaw ? toPublicPasskeyList([removedRaw])[0] : undefined,
    passkeys: toPublicPasskeyList(next),
  };
}
