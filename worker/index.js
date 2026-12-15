import { createFreebuffAuth, isSameOriginRequest } from "@freebuff/auth";
import asnetLogo from "../src/assets/asnet-logo.png";
import corporateSeed from "./corporate-seed.json";
import {
  corporateLeadMissing,
  enrichCorporateEmails,
  findCorporateLeadForCompany,
  isCorporateLeadComplete,
  readCorporateLeads,
  refreshCorporateCity,
  relabelCorporateLeads,
} from "./corporate.js";
import {
  repairCorporateCoordinates,
  researchCorporateLead,
} from "./research.js";
import { verifyGithubOidc } from "./github-oidc.js";
import {
  askLeaderModel,
  appendLeaderMemory,
  buildLeaderReply,
  ensureTelegramWebhook,
  executeLeaderCommand,
  handleTelegramLeaderWebhook,
  readLeaderSnapshot,
} from "./leader.js";
import {
  getWhatsAppStatus,
  handleWhatsAppWebhook,
  sendQuoteWhatsApp,
} from "./whatsapp.js";
import {
  addRobotCandidates,
  backfillCorporateScreening,
  detectTelegramChat,
  ensureCronOwner,
  getCronHealth,
  getRobotStatus,
  probeAnswer,
  probeExa,
  probeScreening,
  probeTelegram,
  probeTelegramSend,
  markCronTick,
  maybeRunCorporateRobot,
  retryStuckTelegram,
  reviewCorporateScreening,
  runCorporateRobot,
  sendTestTelegram,
  updateRobotSettings,
} from "./robot.js";

const MAX_PAYLOAD_CHARS = 1_500_000;
const MAX_FILE_BYTES = 15 * 1024 * 1024;

const TABLE_SQL = `CREATE TABLE IF NOT EXISTS app_state (
  user_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL
)`;

let authInstance;
let appHandler;
let schemaPromise;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
    },
  });
}

function isLoopbackOrigin(origin) {
  try {
    const url = new URL(origin);
    return (
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Cocokkan asal permintaan dengan alamat resmi dan alamat cadangan.
 * `APP_ORIGIN_ALIAS` berisi daftar dipisah koma selama pindah domain, supaya
 * aplikasi tetap bisa menulis dari dua alamat sebelum alamat lama pensiun.
 */
function sameOriginRequest(request, env) {
  const origins = [env.APP_ORIGIN, ...String(env.APP_ORIGIN_ALIAS || "").split(",")]
    .map((value) => String(value || "").trim().replace(/\/$/, ""))
    .filter(Boolean);
  return origins.some((origin) => isSameOriginRequest(request, origin));
}

function getAuth(env, hasStoredOwnerPassword = false) {
  // Hosting tanpa Freebuff memakai satu kata sandi pemilik.
  if (env.OWNER_PASSWORD || hasStoredOwnerPassword) {
    if (!ownerAuthCache || ownerAuthCache.password !== env.OWNER_PASSWORD) {
      ownerAuthCache = {
        password: env.OWNER_PASSWORD,
        auth: createOwnerAuth(env),
      };
    }
    return ownerAuthCache.auth;
  }
  if (!authInstance) {
    if (!env.FREEBUFF_CLIENT_ID || !env.APP_ORIGIN) {
      throw new Error("Konfigurasi autentikasi belum lengkap");
    }
    authInstance = createFreebuffAuth({
      clientId: env.FREEBUFF_CLIENT_ID,
      issuer: env.FREEBUFF_ISSUER,
      baseUrl: env.APP_ORIGIN,
      allowInsecureLocalhost: isLoopbackOrigin(env.APP_ORIGIN),
    });
  }
  return authInstance;
}

const OWNER_SESSION_COOKIE = "owner_session";
const OWNER_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const OWNER_ATTEMPT_LIMIT = 6;
const OWNER_ATTEMPT_WINDOW_MS = 10 * 60 * 1000;
const OWNER_PASSWORD_KEY = "owner_password";
// Workers produksi menolak PBKDF2 di atas 100.000 iterasi.
const OWNER_PASSWORD_ITERATIONS = 100_000;
const OWNER_PASSWORD_MIN_LENGTH = 8;
const OWNER_PASSWORD_MAX_LENGTH = 128;

let ownerAuthCache;
const ownerAttempts = new Map();

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function safeStringEqual(left, right) {
  const a = new TextEncoder().encode(String(left));
  const b = new TextEncoder().encode(String(right));
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}

async function ownerSigningKey(env) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(`owner-session:${env.OWNER_PASSWORD}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

function ownerCookie(env, value, maxAge) {
  const secure = String(env.APP_ORIGIN || "").startsWith("https:") ? "; Secure" : "";
  return `${OWNER_SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

async function readOwnerSession(env, request) {
  const header = request.headers.get("cookie") || "";
  const match = header.match(/(?:^|;\s*)owner_session=([^;]+)/);
  if (!match) return null;
  const [version, payload, signature] = match[1].split(".");
  if (version !== "v1" || !payload || !signature) return null;
  try {
    const key = await ownerSigningKey(env);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(signature),
      new TextEncoder().encode(`${version}.${payload}`),
    );
    if (!valid) return null;
    const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
    if (!claims || claims.sub !== "owner") return null;
    if (typeof claims.exp !== "number" || claims.exp * 1000 < Date.now()) return null;
    return { sub: "owner", name: "Pemilik" };
  } catch {
    return null;
  }
}

let ownerSettingsPromise;

function ensureOwnerSettings(db) {
  if (!ownerSettingsPromise) {
    ownerSettingsPromise = db
      .prepare(
        "CREATE TABLE IF NOT EXISTS owner_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)",
      )
      .run()
      .then(
        () => undefined,
        (error) => {
          ownerSettingsPromise = undefined;
          throw error;
        },
      );
  }
  return ownerSettingsPromise;
}

async function hashOwnerPassword(password, salt, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const saltBuffer = salt.buffer.slice(
    salt.byteOffset,
    salt.byteOffset + salt.byteLength,
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBuffer, iterations },
    key,
    256,
  );
  return base64UrlEncode(new Uint8Array(bits));
}

// Password yang sudah diganti disimpan sebagai hash di D1. Secret
// OWNER_PASSWORD hanya dipakai selama password belum pernah diganti.
async function hasStoredOwnerPassword(env) {
  return Boolean(await readStoredOwnerPassword(env));
}

async function readStoredOwnerPassword(env) {
  if (!env.DB) return null;
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM owner_settings WHERE key = ?",
    )
      .bind(OWNER_PASSWORD_KEY)
      .first();
    if (!row || typeof row.value !== "string") return null;
    const parsed = JSON.parse(row.value);
    if (typeof parsed?.hash !== "string" || typeof parsed?.salt !== "string") {
      return null;
    }
    return {
      hash: parsed.hash,
      salt: parsed.salt,
      iterations: Number.isInteger(parsed.iterations)
        ? parsed.iterations
        : OWNER_PASSWORD_ITERATIONS,
    };
  } catch {
    return null;
  }
}

async function verifyOwnerPassword(env, password) {
  const value = String(password ?? "");
  if (!value) return false;
  const stored = await readStoredOwnerPassword(env);
  if (!stored) {
    return Boolean(env.OWNER_PASSWORD) && safeStringEqual(value, env.OWNER_PASSWORD);
  }
  try {
    const hash = await hashOwnerPassword(
      value,
      base64UrlDecode(stored.salt),
      stored.iterations,
    );
    return safeStringEqual(hash, stored.hash);
  } catch {
    return false;
  }
}

async function saveOwnerPassword(env, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashOwnerPassword(password, salt, OWNER_PASSWORD_ITERATIONS);
  const value = JSON.stringify({
    hash,
    salt: base64UrlEncode(salt),
    iterations: OWNER_PASSWORD_ITERATIONS,
  });
  await ensureOwnerSettings(env.DB);
  await env.DB.prepare(
    "INSERT INTO owner_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  )
    .bind(OWNER_PASSWORD_KEY, value, new Date().toISOString())
    .run();
}

async function handleOwnerVerify(request, env) {
  if (request.method !== "POST") return json({ error: "Gunakan POST." }, 405);
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }

  const address = request.headers.get("cf-connecting-ip") || "lokal";
  if (ownerAttemptsExceeded(address)) {
    return json({ ok: false, error: "Terlalu banyak percobaan. Coba lagi dalam 10 menit." }, 429);
  }

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const password = typeof body?.password === "string" ? body.password : "";

  if (!(await verifyOwnerPassword(env, password))) {
    recordOwnerAttempt(address);
    return json({ ok: false, error: "Password salah." }, 401);
  }

  ownerAttempts.delete(address);
  return json({ ok: true });
}

async function handleOwnerPassword(request, env) {
  if (request.method !== "POST") return json({ error: "Gunakan POST." }, 405);
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }

  const user = await readOwnerSession(env, request);
  if (!user) return json({ error: "Sign in required" }, 401);
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const current = typeof body?.current === "string" ? body.current : "";
  const next = typeof body?.password === "string" ? body.password : "";

  if (!(await verifyOwnerPassword(env, current))) {
    return json({ error: "Password sekarang salah." }, 401);
  }
  if (next.length < OWNER_PASSWORD_MIN_LENGTH) {
    return json(
      { error: `Password baru minimal ${OWNER_PASSWORD_MIN_LENGTH} karakter.` },
      400,
    );
  }
  if (next.length > OWNER_PASSWORD_MAX_LENGTH) {
    return json(
      { error: `Password baru maksimal ${OWNER_PASSWORD_MAX_LENGTH} karakter.` },
      400,
    );
  }
  if (next === current) {
    return json({ error: "Password baru harus berbeda dari password sekarang." }, 400);
  }

  try {
    await saveOwnerPassword(env, next);
  } catch (error) {
    console.error(
      "owner_password_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Password belum bisa disimpan. Coba lagi." }, 500);
  }

  ownerAttempts.delete(request.headers.get("cf-connecting-ip") || "lokal");
  return json({ ok: true });
}

async function createOwnerSession(env, password) {
  if (!(await verifyOwnerPassword(env, password))) return null;
  const claims = {
    sub: "owner",
    name: "Pemilik",
    exp: Math.floor(Date.now() / 1000) + OWNER_SESSION_TTL_SECONDS,
  };
  const payload = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(claims)),
  );
  const key = await ownerSigningKey(env);
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v1.${payload}`),
  );
  return `v1.${payload}.${base64UrlEncode(new Uint8Array(signature))}`;
}

function ownerAttemptsExceeded(key) {
  const now = Date.now();
  const entry = ownerAttempts.get(key);
  if (!entry || entry.resetAt <= now) return false;
  return entry.count >= OWNER_ATTEMPT_LIMIT;
}

function recordOwnerAttempt(key) {
  const now = Date.now();
  const entry = ownerAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    ownerAttempts.set(key, { count: 1, resetAt: now + OWNER_ATTEMPT_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

function safeReturnTo(value) {
  if (typeof value !== "string") return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

function ownerLoginPage(message = "") {
  const notice = message
    ? `<p class="notice">${message}</p>`
    : "";
  return new Response(
    `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="theme-color" content="#061525" />
<title>Masuk · ISP Management</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 28px; font-family: "Plus Jakarta Sans", system-ui, -apple-system, "Segoe UI", sans-serif; color: #0f1b2b;
    background: radial-gradient(70% 60% at 85% 10%, rgba(56,214,255,.12), transparent 70%), radial-gradient(60% 55% at 10% 90%, rgba(47,123,255,.1), transparent 70%), #eef1f5; }
  .shell { width: min(1060px, 100%); min-height: 640px; display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1fr); overflow: hidden; border: 1px solid rgba(15,27,43,.06); border-radius: 26px; background: #fff; box-shadow: 0 34px 90px rgba(15,27,43,.16); }
  .form-side { display: flex; flex-direction: column; padding: 40px 48px 34px; background: #fff; }
  .wordmark { display: flex; align-items: center; gap: 10px; }
  .wordmark .mini { width: 34px; height: 34px; flex: none; display: grid; place-items: center; border-radius: 10px; background: #07192b; box-shadow: 0 6px 18px rgba(7,25,43,.28); }
  .wordmark svg { width: 24px; height: 24px; }
  .wordmark strong { font-size: 15px; font-weight: 700; letter-spacing: -.01em; }
  .form-body { width: 100%; max-width: 352px; margin: auto; padding: 34px 0; }
  h1 { margin: 0; font-size: clamp(26px, 3vw, 32px); font-weight: 700; letter-spacing: -.03em; }
  .sub { margin: 8px 0 0; font-size: 13px; line-height: 1.6; color: #667789; }
  form { display: flex; flex-direction: column; margin-top: 26px; }
  label { margin-bottom: 7px; font-size: 12px; font-weight: 600; color: #26384c; }
  input { width: 100%; padding: 13px 14px; border: 1px solid #dbe2ea; border-radius: 11px; background: #fbfcfe; font: inherit; font-size: 16px; color: #0f1b2b; }
  input::placeholder { font-size: 13px; color: #9aa7b6; }
  input:focus { border-color: #8fb2ff; outline: none; box-shadow: 0 0 0 3px rgba(20,86,216,.12); }
  button { margin-top: 18px; padding: 13px 16px; border: 0; border-radius: 11px; background: linear-gradient(180deg, #2f7bff, #1456d8); color: #fff; font: inherit; font-size: 13.5px; font-weight: 600; cursor: pointer; box-shadow: 0 8px 20px rgba(20,86,216,.28); }
  button:hover { background: linear-gradient(180deg, #2a70ec, #0f45b3); }
  .notice { margin: 18px 0 0; padding: 10px 12px; border: 1px solid #f3c1bb; border-radius: 10px; background: #fdecea; color: #b42318; font-size: 12.4px; }
  .note { margin-top: 18px; font-size: 11.4px; line-height: 1.7; color: #8a97a7; }
  .legal { margin-top: auto; padding-top: 12px; font-size: 10.6px; line-height: 1.6; color: #9aa7b6; }
  .art { position: relative; overflow: hidden; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 40px 32px 110px; color: #eaf6ff;
    background: radial-gradient(70% 45% at 50% 38%, rgba(56,214,255,.14), transparent 70%), radial-gradient(90% 60% at 100% 100%, rgba(20,86,216,.28), transparent 70%), linear-gradient(165deg, #061525 0%, #081d31 55%, #051320 100%); }
  .art::before { content: ""; position: absolute; inset: 0; background-image: radial-gradient(circle at 1px 1px, rgba(160,220,255,.14) 1px, transparent 0); background-size: 26px 26px; pointer-events: none; }
  .glow { position: absolute; top: 24%; left: 50%; width: 340px; height: 340px; transform: translateX(-50%); border-radius: 50%; background: radial-gradient(circle, rgba(56,214,255,.22), transparent 68%); filter: blur(6px); pointer-events: none; }
  .art-inner { position: relative; display: flex; flex-direction: column; align-items: center; text-align: center; }
  .art-inner > svg { width: min(250px, 62%); height: auto; filter: drop-shadow(0 0 26px rgba(56,214,255,.4)); }
  .name { margin: 10px 0 0; font-size: clamp(34px, 4vw, 46px); font-weight: 800; letter-spacing: -.035em; color: #fff; }
  .tagline { margin: 6px 0 0; font-size: 11.4px; font-weight: 600; letter-spacing: .2em; color: #dbeafe; }
  .art-foot { position: absolute; bottom: 34px; left: 0; right: 0; display: flex; flex-direction: column; align-items: center; gap: 4px; }
  .art-foot img { width: 132px; height: auto; }
  .art-foot span { font-size: 10.4px; color: #9fb3c8; }
  @media (max-width: 980px) {
    body { padding: 18px; }
    .shell { grid-template-columns: 1fr; min-height: 0; }
    .art { grid-row: 1; padding: 30px 24px 74px; }
    .art-inner > svg { width: 118px; }
    .name { margin-top: 4px; font-size: 28px; }
    .tagline { font-size: 9.6px; letter-spacing: .16em; }
    .art-foot { bottom: 18px; }
    .art-foot img { width: 96px; }
    .form-side { padding: 28px 28px 26px; }
    .form-body { padding: 26px 0; }
  }
  @media (max-width: 640px) {
    body { padding: 0; }
    .shell { width: 100%; min-height: 100vh; border: 0; border-radius: 0; box-shadow: none; }
    .art { padding: 22px 20px 62px; }
    .art-inner > svg { width: 96px; }
    .name { font-size: 24px; }
    .art-foot img { width: 84px; }
    .form-side { padding: 22px 22px 24px; }
    .form-body { max-width: none; }
  }
</style>
</head>
<body>
  <div class="shell">
    <section class="form-side">
      <div class="wordmark">
        <span class="mini">${paneMarkSvg()}</span>
        <strong>ISP Management</strong>
      </div>
      <div class="form-body">
        <h1>Welcome Back!</h1>
        <p class="sub">Silakan masuk ke akun Anda.</p>
        <form method="post" action="/auth/owner">
          <label for="password">Kata sandi</label>
          <input id="password" name="password" type="password" autocomplete="current-password" placeholder="Masukkan kata sandi" autofocus required />
          ${notice}
          <button type="submit">Masuk</button>
        </form>
        <p class="note">Halaman ini hanya untuk pemilik akun. Data prospek dan penawaran terbuka setelah Anda masuk.</p>
      </div>
      <p class="legal">Dengan masuk, Anda setuju bahwa data hanya dipakai untuk mengelola prospek dan penawaran.</p>
    </section>
    <aside class="art">
      <div class="glow"></div>
      <div class="art-inner">
        ${paneMarkSvg()}
        <p class="name">Pane</p>
        <p class="tagline">ISP MANAGEMENT SYSTEM</p>
      </div>
      <div class="art-foot">
        <img src="${asnetLogo}" alt="ASNET" />
        <span>www.as.net.id</span>
      </div>
    </aside>
  </div>
</body>
</html>`,
    {
      status: message ? 401 : 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
      },
    },
  );
}

function paneMarkSvg() {
  return `<svg viewBox="0 0 240 240" fill="none" aria-hidden="true">
  <defs><linearGradient id="pane-mark" x1="72" y1="46" x2="176" y2="196" gradientUnits="userSpaceOnUse"><stop stop-color="#5ef2ff"/><stop offset=".55" stop-color="#38d6ff"/><stop offset="1" stop-color="#2f7bff"/></linearGradient></defs>
  <g stroke="url(#pane-mark)" stroke-linecap="round"><path d="M120 20a98 98 0 0 1 94 74" stroke-width="3" opacity=".6"/><path d="M42 86a98 98 0 0 1 52-58" stroke-width="3" opacity=".45"/><path d="M24 136a98 98 0 0 0 48 73" stroke-width="3" opacity=".35"/><path d="M120 44a74 74 0 0 1 70 56" stroke-width="2.4" opacity=".5"/><path d="M62 96a74 74 0 0 1 32-42" stroke-width="2.4" opacity=".4"/><path d="M52 138a74 74 0 0 0 32 54" stroke-width="2.4" opacity=".3"/></g>
  <g stroke="url(#pane-mark)" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"><path d="M92 172V84h26a30 30 0 0 1 0 60h-18"/><path d="M92 172v14"/><path d="M166 116h22"/><path d="M70 62h20a10 10 0 0 1 10 10"/><path d="M170 164l-24 8"/></g>
  <g fill="#08192b" stroke="url(#pane-mark)" stroke-width="6"><circle cx="58" cy="70" r="10"/><circle cx="196" cy="70" r="10"/><circle cx="192" cy="170" r="10"/><circle cx="62" cy="180" r="10"/></g>
</svg>`;
}

async function handleOwnerLogin(request, env, url) {
  const returnTo = safeReturnTo(url.searchParams.get("returnTo"));
  if (request.method === "GET") return ownerLoginPage();
  if (request.method !== "POST") {
    return new Response("Gunakan GET atau POST.", { status: 405 });
  }

  const address = request.headers.get("cf-connecting-ip") || "lokal";
  if (ownerAttemptsExceeded(address)) {
    return ownerLoginPage("Terlalu banyak percobaan. Coba lagi dalam 10 menit.");
  }

  let password = "";
  try {
    const form = await request.formData();
    password = String(form.get("password") ?? "");
  } catch {
    password = "";
  }

  const token = await createOwnerSession(env, password);
  if (!token) {
    recordOwnerAttempt(address);
    return ownerLoginPage("Kata sandi salah.");
  }

  ownerAttempts.delete(address);
  return new Response(null, {
    status: 303,
    headers: {
      Location: returnTo,
      "Set-Cookie": ownerCookie(env, token, OWNER_SESSION_TTL_SECONDS),
      "Cache-Control": "private, no-store",
    },
  });
}

function createOwnerAuth(env) {
  const auth = {
    async getUser(request) {
      return readOwnerSession(env, request);
    },
    wrap(handler) {
      return async (request, environment) => {
        const url = new URL(request.url);
        const activeEnv = environment ?? env;

        if (url.pathname === "/auth/owner") {
          return handleOwnerLogin(request, activeEnv, url);
        }
        if (url.pathname === "/auth/freebuff/signin") {
          const target = new URL("/auth/owner", url.origin);
          const returnTo = url.searchParams.get("returnTo");
          if (returnTo) target.searchParams.set("returnTo", returnTo);
          return new Response(null, {
            status: 303,
            headers: { Location: target.toString(), "Cache-Control": "private, no-store" },
          });
        }
        if (url.pathname === "/auth/freebuff/session") {
          const user = await readOwnerSession(activeEnv, request);
          return json({ user });
        }
        if (url.pathname === "/auth/owner/verify") {
          return handleOwnerVerify(request, activeEnv);
        }
        if (url.pathname === "/auth/owner/password") {
          return handleOwnerPassword(request, activeEnv);
        }
        if (url.pathname === "/auth/freebuff/signout") {
          if (request.method !== "POST") return json({ error: "Gunakan POST." }, 405);
          if (!sameOriginRequest(request, activeEnv)) {
            return json({ error: "Asal permintaan tidak dikenal" }, 403);
          }
          return new Response(null, {
            status: 303,
            headers: {
              Location: "/",
              "Set-Cookie": ownerCookie(activeEnv, "", 0),
              "Cache-Control": "private, no-store",
            },
          });
        }
        return handler(request, environment);
      };
    },
  };
  return auth;
}

function ensureSchema(db) {
  if (!schemaPromise) {
    schemaPromise = db
      .prepare(TABLE_SQL)
      .run()
      .then(
        () => undefined,
        (error) => {
          schemaPromise = undefined;
          throw error;
        },
      );
  }
  return schemaPromise;
}

async function readRow(db, userId) {
  return db
    .prepare("SELECT payload, revision, updated_at FROM app_state WHERE user_id = ?")
    .bind(userId)
    .first();
}

function parseData(payload) {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function isStoredFile(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    value.id.length <= 120 &&
    typeof value.name === "string" &&
    value.name.length <= 300 &&
    typeof value.size === "number" &&
    Number.isFinite(value.size) &&
    typeof value.uploadedAt === "string"
  );
}

function isValidDatabase(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { companies, quotes, locations } = value;
  if (!Array.isArray(companies) || !Array.isArray(quotes) || !Array.isArray(locations)) {
    return false;
  }
  if (companies.length > 5000 || quotes.length > 5000 || locations.length > 200) {
    return false;
  }
  if (!locations.every((loc) => typeof loc === "string" && loc.length > 0 && loc.length <= 150)) {
    return false;
  }
  const companiesValid = companies.every(
    (company) =>
      company &&
      typeof company === "object" &&
      typeof company.id === "string" &&
      company.id.length <= 120 &&
      typeof company.name === "string" &&
      company.name.length <= 300 &&
      typeof company.location === "string",
  );
  const quotesValid = quotes.every((quote) => {
    if (!quote || typeof quote !== "object") return false;
    if (typeof quote.id !== "string" || quote.id.length > 120) return false;
    if (typeof quote.companyId !== "string" || quote.companyId.length > 120) return false;
    if (quote.poFile !== undefined && quote.poFile !== null && !isStoredFile(quote.poFile)) {
      return false;
    }
    if (quote.bastFile !== undefined && quote.bastFile !== null && !isStoredFile(quote.bastFile)) {
      return false;
    }
    if (
      quote.bastSignedFile !== undefined &&
      quote.bastSignedFile !== null &&
      !isStoredFile(quote.bastSignedFile)
    ) {
      return false;
    }
    if (
      quote.quoteHistory !== undefined &&
      (!Array.isArray(quote.quoteHistory) ||
        !quote.quoteHistory.every((file) => isStoredFile(file)))
    ) {
      return false;
    }
    if (quote.quoteFile !== undefined && quote.quoteFile !== null) {
      return isStoredFile(quote.quoteFile);
    }
    // Draft lama (sebelum alur upload) masih diterima saat data lama dimuat.
    return Array.isArray(quote.items);
  });
  return companiesValid && quotesValid;
}

function sanitizeFilename(input) {
  const cleaned = String(input || "")
    .replace(/[\\/:*?"<>|\r\n]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  return cleaned || "penawaran.pdf";
}

function contentDisposition(name, download = false) {
  const ascii = sanitizeFilename(name).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const mode = download ? "attachment" : "inline";
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function fileStore(env) {
  if (env.FILES) return { kind: "r2", bucket: env.FILES };
  if (env.FILES_KV) return { kind: "kv", bucket: env.FILES_KV };
  return null;
}

async function handleFiles(request, env, auth) {
  const store = fileStore(env);
  if (!store) return json({ error: "Penyimpanan file belum tersedia" }, 500);

  const url = new URL(request.url);

  if (url.pathname === "/api/files") {
    if (request.method !== "POST") {
      return new Response(null, {
        status: 405,
        headers: { Allow: "POST", "Cache-Control": "private, no-store" },
      });
    }
    if (!sameOriginRequest(request, env)) {
      return json({ error: "Forbidden" }, 403);
    }

    const user = await auth.getUser(request);
    if (!user) return json({ error: "Sign in required" }, 401);

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("multipart/form-data")) {
      return json({ error: "Content-Type harus multipart/form-data" }, 415);
    }

    const contentLength = Number(request.headers.get("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_FILE_BYTES + 256 * 1024) {
      return json({ error: "Ukuran PDF melebihi batas 15 MB" }, 413);
    }

    let form;
    try {
      form = await request.formData();
    } catch {
      return json({ error: "Form unggahan tidak valid" }, 400);
    }

    const file = form.get("file");
    if (!(file instanceof File)) {
      return json({ error: "File PDF belum dipilih" }, 400);
    }
    if (file.size === 0) return json({ error: "File PDF kosong" }, 400);
    if (file.size > MAX_FILE_BYTES) {
      return json({ error: "Ukuran PDF melebihi batas 15 MB" }, 413);
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    const isPdf =
      bytes.length >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d;
    if (!isPdf) return json({ error: "File harus berupa PDF" }, 415);

    const id = crypto.randomUUID();
    const key = `${user.sub}/${id}.pdf`;
    const name = sanitizeFilename(file.name || "penawaran.pdf");
    const uploadedAt = new Date().toISOString();

    try {
      if (store.kind === "r2") {
        await store.bucket.put(key, bytes, {
          httpMetadata: { contentType: "application/pdf" },
          customMetadata: { name },
        });
      } else {
        await store.bucket.put(key, bytes, { metadata: { name } });
      }
    } catch (error) {
      console.error(
        "file_put_error",
        error instanceof Error ? error.message : "unknown error",
      );
      return json({ error: "Gagal menyimpan PDF" }, 500);
    }

    return json(
      { file: { id, name, size: bytes.byteLength, uploadedAt } },
      201,
    );
  }

  const match = /^\/api\/files\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (!match) return json({ error: "Not found" }, 404);
  if (
    request.method !== "GET" &&
    request.method !== "HEAD" &&
    request.method !== "DELETE"
  ) {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD, DELETE", "Cache-Control": "private, no-store" },
    });
  }

  if (request.method === "DELETE" && !sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }

  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);

  const key = `${user.sub}/${match[1]}.pdf`;
  if (request.method === "DELETE") {
    try {
      await store.bucket.delete(key);
    } catch (error) {
      console.error(
        "file_delete_error",
        error instanceof Error ? error.message : "unknown error",
      );
      return json({ error: "Gagal menghapus PDF" }, 500);
    }
    return json({ ok: true });
  }

  let body = null;
  let storedName = "";
  let size = 0;
  try {
    if (store.kind === "r2") {
      const object = await store.bucket.get(key);
      if (!object) return json({ error: "PDF tidak ditemukan" }, 404);
      body = object.body;
      storedName = object.customMetadata?.name || "";
      size = object.size;
    } else {
      const object = await store.bucket.getWithMetadata(key, "arrayBuffer");
      if (!object?.value) return json({ error: "PDF tidak ditemukan" }, 404);
      body = object.value;
      storedName = object.metadata?.name || "";
      size = object.value.byteLength;
    }
  } catch (error) {
    console.error(
      "file_get_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Gagal membaca PDF" }, 500);
  }

  const name = sanitizeFilename(storedName || "penawaran.pdf");
  const download = url.searchParams.get("download") === "1";
  const headers = new Headers({
    "Content-Type": "application/pdf",
    "Content-Disposition": contentDisposition(name, download),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(size),
  });
  return new Response(request.method === "HEAD" ? null : body, { headers });
}

async function handleCorporate(request, env, auth, isRefresh) {
  const db = env.DB;
  if (!db) return json({ error: "Database belum tersedia" }, 500);

  if (isRefresh) {
    if (request.method !== "POST") {
      return new Response(null, {
        status: 405,
        headers: { Allow: "POST", "Cache-Control": "private, no-store" },
      });
    }
    if (!sameOriginRequest(request, env)) {
      return json({ error: "Forbidden" }, 403);
    }
  } else if (request.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET", "Cache-Control": "private, no-store" },
    });
  }

  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);

  try {
    if (isRefresh) {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Body bukan JSON yang valid" }, 400);
      }
      const city = typeof body?.city === "string" ? body.city.trim() : "";
      if (!city) return json({ error: "Kota belum dipilih" }, 400);
      return json(await refreshCorporateCity(db, city, corporateSeed));
    }
    return json(await readCorporateLeads(db, corporateSeed));
  } catch (error) {
    console.error(
      "corporate_api_error",
      error instanceof Error ? error.message : "unknown error",
    );
    if (error && error.status === 400) {
      return json({ error: error.message }, 400);
    }
    return json(
      { error: "Gagal menarik data Corporate Engine dari sumber publik. Coba lagi." },
      502,
    );
  }
}

async function handleCorporateEnrich(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);

  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);

  try {
    return json(await enrichCorporateEmails(env.DB, 8));
  } catch (error) {
    console.error(
      "corporate_enrich_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Pencarian email belum berhasil. Coba lagi nanti." }, 502);
  }
}

async function handleCorporateProspectSync(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body bukan JSON yang valid" }, 400);
  }
  const company = body?.company;
  if (!company || (!company.name && !company.website && !company.sourceLeadId)) {
    return json({ error: "Perusahaan belum dipilih" }, 400);
  }

  try {
    const match = await findCorporateLeadForCompany(env.DB, company);
    if (!match) {
      return json(
        {
          error: "Belum ada lead Corporate Engine yang cocok untuk perusahaan ini.",
          complete: false,
          missing: ["lead Corporate Engine"],
        },
        404,
      );
    }
    let lead = match;
    if (!isCorporateLeadComplete(lead)) {
      const researched = await researchCorporateLead(env.DB, lead.id, env);
      if (researched?.lead) lead = researched.lead;
    }
    const missing = corporateLeadMissing(lead);
    const complete = missing.length === 0;
    return json({
      lead,
      complete,
      missing,
      message: complete
        ? "Data lengkap dan tervalidasi ditemukan."
        : `Robot belum melengkapi: ${missing.join(", ")}.`,
    });
  } catch (error) {
    console.error(
      "corporate_prospect_sync_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Robot belum bisa melengkapi data perusahaan ini." }, 502);
  }
}

async function handleCorporateLeadEnrich(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);

  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body bukan JSON yang valid" }, 400);
  }
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id || id.length > 160) return json({ error: "Lead belum dipilih" }, 400);

  try {
    const result = await researchCorporateLead(env.DB, id, env);
    if (!result) return json({ error: "Lead tidak ditemukan" }, 404);
    return json(result);
  } catch (error) {
    console.error(
      "corporate_lead_enrich_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Pencarian kontak belum berhasil. Coba lagi." }, 502);
  }
}

async function handleCorporateCoordinateRepair(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* limit opsional */
  }
  try {
    const result = await repairCorporateCoordinates(env.DB, body?.limit);
    return json(result);
  } catch (error) {
    console.error(
      "corporate_coordinate_repair_api_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Perbaikan koordinat belum berhasil." }, 502);
  }
}

async function handleCorporateRobotStatus(request, env, auth) {
  if (request.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET", "Cache-Control": "private, no-store" },
    });
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  try {
    return json(await getRobotStatus(env.DB, env, user.sub));
  } catch (error) {
    console.error(
      "corporate_robot_status_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Status robot belum bisa dimuat." }, 502);
  }
}

/**
 * Relabel wilayah sekali jalan dari baris D1 yang tersimpan, tanpa Overpass.
 * Body `{ apply: true }` menulis perubahan; tanpa itu hanya audit read-only
 * yang menampilkan lead mana yang pindah, alasannya, dan bukti koordinat.
 */
async function handleCorporateRelabel(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* apply opsional */
  }
  try {
    return json(await relabelCorporateLeads(env.DB, { apply: body?.apply === true }));
  } catch (error) {
    console.error(
      "corporate_relabel_api_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Relabel wilayah belum berhasil." }, 502);
  }
}

async function handleCorporateScreeningBackfill(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* limit opsional */
  }
  try {
    return json(await backfillCorporateScreening(env.DB, env, body?.limit));
  } catch (error) {
    console.error(
      "corporate_screening_backfill_api_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Backfill screening belum berhasil." }, 502);
  }
}

async function handleCorporateRobotScreeningReview(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body bukan JSON yang valid" }, 400);
  }
  const leadId = typeof body?.leadId === "string" ? body.leadId.trim() : "";
  if (!leadId || leadId.length > 160) {
    return json({ error: "Lead belum dipilih" }, 400);
  }
  if (typeof body?.reviewed !== "boolean") {
    return json({ error: "Status review tidak valid" }, 400);
  }
  try {
    const result = await reviewCorporateScreening(
      env.DB,
      user.sub,
      leadId,
      body.reviewed,
    );
    return json(result, result.ok ? 200 : 400);
  } catch (error) {
    console.error(
      "corporate_robot_screening_review_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Review sanksi global belum bisa disimpan." }, 502);
  }
}

async function handleCorporateRobotSettings(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body bukan JSON yang valid" }, 400);
  }
  try {
    await updateRobotSettings(env.DB, user.sub, body || {});
    return json(await getRobotStatus(env.DB, env, user.sub));
  } catch (error) {
    console.error(
      "corporate_robot_settings_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Pengaturan robot belum bisa disimpan." }, 502);
  }
}

async function handleCorporateRobotCandidates(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body bukan JSON yang valid" }, 400);
  }
  try {
    return json(await addRobotCandidates(env.DB, body?.candidates));
  } catch (error) {
    console.error(
      "corporate_robot_candidates_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Kandidat belum bisa dimasukkan ke antrean." }, 502);
  }
}

async function handleCorporateRobotRun(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* body opsional */
  }
  try {
    // Satu lead per invokasi agar kuota subrequest Worker tidak habis di
    // tengah riset lead berikutnya.
    const limit = 1;
    const leadIds = Array.isArray(body?.leadIds)
      ? body.leadIds.filter((id) => typeof id === "string" && id.trim()).slice(0, 12)
      : [];
    const result = await runCorporateRobot(env.DB, env, {
      ownerId: user.sub,
      limit,
      leadIds,
      restartSelected: body?.restart === true,
      resendSelected: body?.resend === true,
      force: true,
      source: "manual",
    });
    return json(result);
  } catch (error) {
    console.error(
      "corporate_robot_run_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Robot belum bisa dijalankan. Coba lagi." }, 502);
  }
}

async function handleCorporateLeaderChat(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) return json({ error: "Pesan belum diisi." }, 400);
  try {
    const snapshot = await readLeaderSnapshot(env.DB);
    if (!snapshot.ownerId) snapshot.ownerId = user.sub;
    if (!snapshot.settings) snapshot.settings = { owner_id: user.sub };
    const exec = await executeLeaderCommand(message, snapshot, env, env.DB);
    let reply = exec.reply;
    if (!reply) {
      reply = buildLeaderReply(message, snapshot);
      if (!reply) {
        const generated = await askLeaderModel(env.DB, env, snapshot, message);
        if (generated) reply = generated;
      }
      if (!reply) reply = "Maaf, saya belum bisa menjawab. Coba tanyakan progress tim, prospek, atau penawaran.";
    }
    // Simpan percakapan agar AI Leader belajar dari interaksi sebelumnya.
    void appendLeaderMemory(env.DB, message, reply);
    return json({ reply, executed: exec.executed, actions: exec.actions || [] });
  } catch (error) {
    console.error(
      "corporate_leader_chat_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Chat AI Leader belum berhasil." }, 502);
  }
}

async function handleCorporateRobotTelegramTest(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  try {
    return json(await sendTestTelegram(env.DB, env, user.sub));
  } catch (error) {
    console.error(
      "corporate_robot_telegram_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ ok: false, message: "Tes Telegram belum berhasil." }, 502);
  }
}

async function handleCorporateRobotTelegramRetry(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  try {
    const body = await request.json().catch(() => ({}));
    return json(
      await retryStuckTelegram(env.DB, env, user.sub, {
        includeUncertain: body?.includeUncertain === true,
        leadIds: Array.isArray(body?.leadIds) ? body.leadIds : [],
      }),
    );
  } catch (error) {
    console.error(
      "corporate_robot_telegram_retry_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Pesan macet belum bisa dikirim ulang." }, 502);
  }
}

async function handleCorporateRobotTelegramDetect(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  try {
    return json(await detectTelegramChat(env.DB, env, user.sub));
  } catch (error) {
    console.error(
      "corporate_robot_telegram_detect_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ ok: false, message: "Deteksi chat ID belum berhasil." }, 502);
  }
}

async function handleCorporateRobotCronHealth(request, env) {
  if (request.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET", "Cache-Control": "private, no-store" },
    });
  }
  try {
    const url = new URL(request.url);
    // Uji manual: memastikan daftar sanksi bisa diunduh dari dalam Worker.
    const probeKind = url.searchParams.get("probe");
    if (probeKind === "answer") {
      return json({ ok: true, probe: await probeAnswer(env) });
    }
    if (probeKind === "exa") {
      return json({ ok: true, probe: await probeExa(env) });
    }
    if (probeKind === "telegram") {
      return json({ ok: true, probe: await probeTelegram(env) });
    }
    if (probeKind === "telegram-send") {
      return json({ ok: true, probe: await probeTelegramSend(env.DB, env) });
    }
    if (probeKind === "1") {
      const probe = await probeScreening(env, {
        refresh: url.searchParams.get("refresh") === "1",
      });
      return json({ ok: true, probe });
    }
    return json(
      await getCronHealth(env.DB, {
        reconcile: url.searchParams.get("reconcile") === "1",
      }),
    );
  } catch {
    return json({ ok: false, lastTick: "", lastRun: "" }, 502);
  }
}

async function runRobotBatchAndEnsureWebhook(db, env, options) {
  try {
    return await runCorporateRobot(db, env, options);
  } finally {
    // AI Leader memakai webhook, bukan polling. Pastikan webhook tetap
    // terdaftar sekali meskipun batch robot melempar error. Kegagalan
    // pendaftaran webhook tidak boleh menutupi hasil/error batch.
    await ensureTelegramWebhook(db, env).catch((error) => {
      console.error(
        "ai_leader_webhook_maintenance_error",
        error instanceof Error ? error.message : "unknown error",
      );
    });
  }
}

/** Batas lead per tick dari scheduler; dijaga kecil agar subrequest aman. */
function robotBatchLimit(body) {
  const value = Number(body?.limit);
  if (!Number.isFinite(value)) return 2;
  return Math.max(1, Math.min(6, Math.floor(value)));
}

async function handleCorporateRobotCron(request, env) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!env.ROBOT_CRON_SECRET) {
    return json({ error: "Scheduler robot belum diaktifkan." }, 503);
  }
  const authorization = request.headers.get("authorization") || "";
  if (authorization !== `Bearer ${env.ROBOT_CRON_SECRET}`) {
    return json({ error: "Unauthorized" }, 401);
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* body opsional */
  }
  try {
    await markCronTick(env.DB);
    await ensureCronOwner(env.DB);
    const result = await runRobotBatchAndEnsureWebhook(env.DB, env, {
      limit: robotBatchLimit(body),
      force: true,
      source: "cron",
      withStatus: false,
    });
    return json(result);
  } catch (error) {
    console.error(
      "corporate_robot_cron_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Robot cron gagal dijalankan." }, 502);
  }
}

async function handleCorporateRobotCronOidc(request, env) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!env.DB) return json({ error: "Database belum tersedia" }, 500);
  const authorization = request.headers.get("authorization") || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length).trim()
    : "";
  if (!token) return json({ error: "Unauthorized" }, 401);
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* body opsional */
  }

  try {
    const verification = await verifyGithubOidc(token, env);
    if (!verification.ok) {
      console.error("corporate_robot_oidc_rejected", verification.reason);
      return json({ error: "Unauthorized" }, 401);
    }
    await markCronTick(env.DB);
    await ensureCronOwner(env.DB);
    const result = await runRobotBatchAndEnsureWebhook(env.DB, env, {
      limit: robotBatchLimit(body),
      force: true,
      source: "github-oidc",
      withStatus: false,
    });
    return json(result);
  } catch (error) {
    console.error(
      "corporate_robot_oidc_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Robot cron gagal dijalankan." }, 502);
  }
}

async function conflictResponse(db, userId) {
  const row = await readRow(db, userId);
  return json(
    {
      error: "conflict",
      revision: row?.revision ?? 0,
      data: row ? parseData(row.payload) : null,
      updatedAt: row?.updated_at ?? null,
    },
    409,
  );
}

async function handleWhatsAppStatus(request, env, auth) {
  if (request.method !== "GET") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET", "Cache-Control": "private, no-store" },
    });
  }
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);
  const url = new URL(request.url);
  try {
    return json(await getWhatsAppStatus(env, env.DB, url.searchParams.get("phone") || ""));
  } catch (error) {
    console.error(
      "whatsapp_status_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Status WhatsApp belum bisa dimuat." }, 502);
  }
}

async function handleWhatsAppSend(request, env, auth) {
  if (request.method !== "POST") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "POST", "Cache-Control": "private, no-store" },
    });
  }
  if (!sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }
  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body bukan JSON yang valid" }, 400);
  }
  try {
    const result = await sendQuoteWhatsApp(env, env.DB, user.sub, body || {});
    return json(result, result.status || 200);
  } catch (error) {
    console.error(
      "whatsapp_send_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ ok: false, error: "PDF belum bisa dikirim otomatis." }, 502);
  }
}

async function handleState(request, env, auth) {
  const db = env.DB;
  if (!db) return json({ error: "Database belum tersedia" }, 500);

  // Tolak permintaan lintas-origin untuk semua perubahan data.
  if (request.method === "PUT" && !sameOriginRequest(request, env)) {
    return json({ error: "Forbidden" }, 403);
  }

  const user = await auth.getUser(request);
  if (!user) return json({ error: "Sign in required" }, 401);

  try {
    await ensureSchema(db);

    if (request.method === "GET") {
      const row = await readRow(db, user.sub);
      if (!row) return json({ data: null, revision: 0, updatedAt: null });
      return json({
        data: parseData(row.payload),
        revision: row.revision,
        updatedAt: row.updated_at,
      });
    }

    if (request.method !== "PUT") {
      return new Response(null, {
        status: 405,
        headers: { Allow: "GET, PUT", "Cache-Control": "private, no-store" },
      });
    }

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      return json({ error: "Content-Type harus application/json" }, 415);
    }

    const text = await request.text();
    if (text.length > MAX_PAYLOAD_CHARS) {
      return json({ error: "Data terlalu besar" }, 413);
    }

    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: "Body bukan JSON yang valid" }, 400);
    }

    const baseRevision = body?.baseRevision;
    if (!Number.isInteger(baseRevision) || baseRevision < 0) {
      return json({ error: "baseRevision tidak valid" }, 400);
    }
    if (!isValidDatabase(body?.data)) {
      return json({ error: "Struktur data tidak valid" }, 400);
    }

    const payload = JSON.stringify(body.data);
    if (payload.length > MAX_PAYLOAD_CHARS) {
      return json({ error: "Data terlalu besar" }, 413);
    }
    const now = new Date().toISOString();

    if (baseRevision === 0) {
      const result = await db
        .prepare(
          "INSERT INTO app_state (user_id, payload, revision, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(user_id) DO NOTHING",
        )
        .bind(user.sub, payload, now)
        .run();
      if (!result.meta?.changes) return conflictResponse(db, user.sub);
      return json({ ok: true, revision: 1, updatedAt: now });
    }

    const result = await db
      .prepare(
        "UPDATE app_state SET payload = ?, revision = revision + 1, updated_at = ? WHERE user_id = ? AND revision = ?",
      )
      .bind(payload, now, user.sub, baseRevision)
      .run();
    if (!result.meta?.changes) return conflictResponse(db, user.sub);
    return json({ ok: true, revision: baseRevision + 1, updatedAt: now });
  } catch (error) {
    console.error(
      "state_api_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return json({ error: "Gagal memproses data" }, 500);
  }
}

async function setup(env) {
  const hasStored = await hasStoredOwnerPassword(env);
  const auth = getAuth(env, hasStored);

  if (!appHandler) {
    appHandler = auth.wrap(async (request, environment) => {
      const url = new URL(request.url);

      if (url.pathname === "/api/data") {
        return handleState(request, environment, auth);
      }
      if (url.pathname === "/api/whatsapp/status") {
        return handleWhatsAppStatus(request, environment, auth);
      }
      if (url.pathname === "/api/whatsapp/send") {
        return handleWhatsAppSend(request, environment, auth);
      }
      if (url.pathname === "/api/files" || url.pathname.startsWith("/api/files/")) {
        return handleFiles(request, environment, auth);
      }
      if (url.pathname === "/api/corporate") {
        return handleCorporate(request, environment, auth, false);
      }
      if (url.pathname === "/api/corporate/refresh") {
        return handleCorporate(request, environment, auth, true);
      }
      if (url.pathname === "/api/corporate/enrich") {
        return handleCorporateEnrich(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/lead") {
        return handleCorporateLeadEnrich(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/coordinates/repair") {
        return handleCorporateCoordinateRepair(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/prospect/sync") {
        return handleCorporateProspectSync(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot") {
        return handleCorporateRobotStatus(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/settings") {
        return handleCorporateRobotSettings(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/screening/review") {
        return handleCorporateRobotScreeningReview(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/screening/backfill") {
        return handleCorporateScreeningBackfill(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/relabel") {
        return handleCorporateRelabel(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/run") {
        return handleCorporateRobotRun(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/leader/chat") {
        return handleCorporateLeaderChat(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/candidates") {
        return handleCorporateRobotCandidates(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/telegram/test") {
        return handleCorporateRobotTelegramTest(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/telegram/retry") {
        return handleCorporateRobotTelegramRetry(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/telegram/detect") {
        return handleCorporateRobotTelegramDetect(request, environment, auth);
      }
      if (url.pathname === "/api/corporate/robot/cron") {
        return handleCorporateRobotCron(request, environment);
      }
      if (url.pathname === "/api/corporate/robot/cron-oidc") {
        return handleCorporateRobotCronOidc(request, environment);
      }
      if (url.pathname === "/api/corporate/robot/cron-health") {
        return handleCorporateRobotCronHealth(request, environment);
      }
      if (url.pathname.startsWith("/api/")) {
        return json({ error: "Not found" }, 404);
      }
      if (!environment.ASSETS) {
        return new Response("Assets tidak tersedia", { status: 500 });
      }
      return environment.ASSETS.fetch(request);
    });
  }

  return appHandler;
}

export default {
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      // WhatsApp memverifikasi webhook lewat GET dan mengirim update lewat POST.
      // Keduanya memakai secret webhook, bukan sesi pengguna.
      if (
        (request.method === "GET" || request.method === "POST") &&
        url.pathname === "/api/whatsapp/webhook"
      ) {
        return await handleWhatsAppWebhook(env.DB, env, request);
      }
      // Telegram memanggil endpoint ini langsung setelah update masuk.
      // Jangan lewat auth aplikasi: autentikasi memakai secret webhook.
      if (
        request.method === "POST" &&
        url.pathname === "/api/telegram/webhook"
      ) {
        const result = await handleTelegramLeaderWebhook(env.DB, env, request);
        return json({ ok: result.ok }, result.status);
      }
      // Worker hosting tidak punya proses latar terus-menerus. Heartbeat ini
      // melanjutkan antrean saat aplikasi dibuka; cron endpoint menangani
      // pemicu terjadwal ketika scheduler tersedia.
      if (ctx?.waitUntil && env.DB) {
        if (
          request.method === "GET" &&
          (url.pathname === "/" ||
            url.pathname === "/api/corporate" ||
            url.pathname === "/api/corporate/robot")
        ) {
          ctx.waitUntil(maybeRunCorporateRobot(env.DB, env));
          if (url.pathname === "/api/corporate/robot") {
            ctx.waitUntil(ensureTelegramWebhook(env.DB, env));
          }
        }
      }
      const handler = await setup(env);
      return await handler(request, env);
    } catch (error) {
      console.error(
        "worker_error",
        error instanceof Error ? error.message : "unknown error",
      );
      return json({ error: "Terjadi kesalahan pada server" }, 500);
    }
  },

  async scheduled(_controller, env) {
    if (!env.DB) return;
    try {
      await markCronTick(env.DB);
      await ensureCronOwner(env.DB);
      await runRobotBatchAndEnsureWebhook(env.DB, env, {
        limit: 1,
        force: false,
        source: "cron",
        withStatus: false,
      });
    } catch (error) {
      console.error(
        "corporate_robot_scheduled_error",
        error instanceof Error ? error.message : "unknown error",
      );
    }
  },
};
