/**
 * Robot Corporate Engine.
 *
 * Tiga tahap yang berjalan berurutan:
 * 1. Finding   — menilai kebutuhan internet/jaringan dari website dan sumber
 *                publik, bukan hanya menebak dari kategori.
 * 2. Klarifikasi — mencari dan memverifikasi kontak IT/PIC dari website,
 *                LinkedIn/direktori publik, serta memeriksa domain e-mail.
 * 3. Publish   — menyimpan hasil ke D1, menambahkannya ke Prospek bila
 *                diaktifkan, lalu mengirim notifikasi Telegram.
 *
 * Catatan privasi: robot tidak mengakses CCTV, kamera, akun sosial media
 * pribadi, atau area yang membutuhkan login. Verifikasi hanya memakai sumber
 * publik dan data bisnis yang memang dipublikasikan.
 */

import {
  CORPORATE_CITIES,
  companyEmailReady,
  coordinateInRegion,
  coordinateReadyForPublish,
  exaAnswer,
  ensureCorporateSchema,
  hasBoundPicPhoneEvidence,
  picEmailReady,
  picEvidenceMatchesLead,
  exaSearch,
  readPublicText,
  resolveLeadCoordinates,
  rowToLead,
  isPicRole,
  sanitizePicName,
  sanitizePicRole,
  screeningHoldReason,
  screeningReviewRequired,
} from "./corporate.js";
import {
  getExaSearchUsage,
  getFreeSearchUsage,
  repairCorporateCoordinates,
  researchCorporateLead,
} from "./research.js";
import { freeSourcesStatus, freeWebSearch } from "./freeSources.js";
import { openosintConfigured } from "./openosint.js";
import { askRobotLLM, robotLlmConfigured } from "./llm.js";
import {
  screeningConfigured,
  screenLeadSanctions,
} from "./screening.js";
import { formatPicPhones, isMobilePhone, validPicPhone } from "./phone.js";
import {
  sendWhatsAppTemplate,
  whatsappOutreachConfigured,
} from "./whatsapp.js";

const ROBOT_INTERVAL_MS = 1 * 60 * 1000;
const ROBOT_LOCK_MS = 10 * 60 * 1000;
// Saat tidak ada antrean, pemeliharaan (perbaikan koordinat, screening,
// rekonsiliasi Prospek) cukup sekali sejam. Tanpa ini setiap tick 1 menit
// tetap menulis baris run dan meta meski tidak ada yang berubah.
const ROBOT_MAINTENANCE_MS = 60 * 60 * 1000;
// Jeda riset ulang setelah lead gagal gate. Dulu 2 jam, sehingga antrean
// publish_prospect yang macet baru dicoba lagi berjam-jam kemudian. Sepuluh
// menit cukup untuk menghindari tabrakan tick, tetapi gate tetap diperiksa
// ulang sepenuhnya setiap percobaan.
const RESEARCH_RETRY_MINUTES = 10;
// Rekonsiliasi memindai semua lead terkirim beserta job-nya. Dijalankan di
// setiap tick, pemindaian itu menghabiskan kuota baca D1 bulanan dalam beberapa
// hari dan membuat situs di-pause platform. Cukup sekali tiap 30 menit: antrean
// publish tetap berjalan sendiri lewat job, rekonsiliasi hanya menarik lead yang
// lolos gate tetapi belum pernah masuk antrean. Ringkasan hasilnya disimpan di
// corporate_meta sehingga polling status robot tidak perlu memindai ulang.
const RECONCILE_MIN_INTERVAL_MS = 30 * 60 * 1000;
const ROBOT_SCHEMA_VERSION = "5";
const DEFAULT_TELEGRAM_PHONE = "+6285156590261";
const MAX_APP_STATE_CHARS = 1_500_000;
// Baris terakhir setiap laporan Publisher Agent 1. Pengguna memakai label ini
// untuk memilih lead yang harus ditelepon, jadi teksnya tetap dan seragam.
const TELEGRAM_STATUS_LABEL = "Need to call";

/**
 * Struktur 9 agen sesuai bagan pengguna:
 * - Finding: 3 agen (Profil Entitas, Sinyal Publik, Pencari Entitas Baru);
 * - Klarifikasi & Validasi: 4 agen (Scout, Contact Finder, Verifier, Screening);
 * - Publish: 2 agen (Kurir Telegram, Penulis Prospek).
 *
 * Mesin lain tetap dipakai sebagai tool, bukan agen terpisah: Penilai
 * Kebutuhan (rule engine) dipakai bersama kedua agen Finding; OpenOSINT
 * (DNS/RDAP) dan daftar sanksi resmi dipakai agen Screening; kode draft WhatsApp
 * tetap ada tetapi tidak termasuk tim Publish, supaya himpunan data Telegram
 * dan Prospek selalu sama.
 */
export const AGENT_BLUEPRINT = {
  finding: [
    {
      id: "finding-profile",
      name: "Finding Agent 1 · Profil Entitas",
      role: "Membaca website resmi, alamat, kontak publik, dan sinyal operasional; LLM merangkum temuan bila tersedia.",
      provider: "Website publik (gratis)",
      tools: ["Website publik", "Penilai Kebutuhan"],
    },
    {
      id: "finding-signals",
      name: "Finding Agent 2 · Sinyal Publik",
      role: "Mencari sinyal internet, jaringan, dan ekspansi; memakai sumber gratis lebih dulu lalu Exa bila perlu; berbagi antrean dengan Agent 1 agar satu entitas tidak dicari dua kali.",
      provider: "Serper/Tavily/Firecrawl + Exa Search",
      tools: ["Pencarian web gratis", "Exa Search", "Penilai Kebutuhan"],
    },
    {
      id: "finding-discovery",
      name: "Finding Agent 3 · Pencari Entitas Baru",
      role: "Mencari perusahaan, sekolah, hotel, kafe, kampus, travel, dan tempat wisata baru lewat OpenStreetMap (Nominatim) secara bergilir per kota lalu memasukkannya ke antrean Finding.",
      provider: "OpenStreetMap/Nominatim (gratis)",
      tools: ["OpenStreetMap/Nominatim", "Antrean Finding"],
    },
  ],
  clarification: [
    {
      id: "clarification-scout",
      name: "Scout",
      role: "Website resmi, alamat, dan koordinat.",
      provider: "Exa Answer",
    },
    {
      id: "clarification-contact",
      name: "Contact Finder",
      role: "Nama PIC, jabatan, nomor PIC, dan e-mail PIC.",
      provider: "Exa Answer",
    },
    {
      id: "clarification-verifier",
      name: "Verifier",
      role: "Verifikasi independen: nama PIC harus cocok dengan nomor, e-mail, website, dan koordinat; LLM meninjau konflik data.",
      provider: "Exa Answer",
    },
    {
      id: "clarification-screening",
      name: "Screening & Gate",
      role: "Memeriksa DNS/RDAP domain resmi dan menyaring nama entitas/PIC terhadap daftar sanksi; menahan lead berisiko sebelum Publish.",
      provider: "OpenOSINT + daftar sanksi resmi (gratis)",
      tools: ["OpenOSINT (DNS/RDAP)", "OFAC SDN/ALT + UN Consolidated"],
    },
  ],
  publish: [
    {
      id: "publish-telegram",
      name: "Publisher Agent 1 · Kurir Telegram",
      role: "Mengirim laporan tujuh baris berstatus Need to call; tepat satu kali per lead; LLM merangkum hasil Finding dan Klarifikasi pada laporan harian.",
      provider: "Telegram Bot API (gratis)",
    },
    {
      id: "publish-prospect",
      name: "Publisher Agent 2 · Penulis Prospek",
      role: "Menulis lead yang sama ke daftar Prospek; isi dan jumlahnya harus sama dengan Kurir Telegram; LLM menyusun ringkasan laporan tim.",
      provider: "D1 / data aplikasi + LLM",
    },
  ],
};

function findingStatusLabel(status) {
  return (
    {
      ok: "berhasil",
      skipped: "dilewati",
      empty: "tanpa hasil",
      error: "gagal",
      disabled: "belum aktif",
    }[status] || status
  );
}

function agentStructure(env = {}, telegramConfigured = false) {
  const exa = Boolean(clean(env.EXA_API_KEY));
  const whatsapp = whatsappOutreachConfigured(env);
  return {
    finding: AGENT_BLUEPRINT.finding.map((agent) => {
      if (agent.id === "finding-discovery") {
        return { ...agent, active: true };
      }
      if (agent.id === "finding-signals") {
        const serper = Boolean(clean(env.SERPER_API_KEY));
        return {
          ...agent,
          active: true,
          provider: exa || serper ? agent.provider : "Firecrawl (tanpa kunci)",
        };
      }
      return { ...agent, active: true };
    }),
    clarification: AGENT_BLUEPRINT.clarification.map((agent) => {
      if (agent.id === "clarification-screening") {
        // OpenOSINT dan daftar sanksi berjalan native di Worker, tanpa API key
        // dan tanpa kuota, jadi agen ini selalu aktif.
        return {
          ...agent,
          active: true,
          provider: "OpenOSINT + daftar sanksi resmi (OFAC, UN)",
        };
      }
      return {
        ...agent,
        active: exa,
        provider: exa ? agent.provider : "Exa Answer (belum aktif)",
      };
    }),
    publish: AGENT_BLUEPRINT.publish.map((agent) => ({
      ...agent,
      active: agent.id === "publish-telegram" ? Boolean(telegramConfigured) : true,
      provider:
        agent.id === "publish-telegram" && !telegramConfigured
          ? "Telegram (belum aktif)"
          : agent.provider,
    })),
  };
}

const ROBOT_SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS corporate_robot_jobs (
    lead_id TEXT PRIMARY KEY,
    stage TEXT NOT NULL DEFAULT 'finding',
    status TEXT NOT NULL DEFAULT 'queued',
    need_score INTEGER NOT NULL DEFAULT 0,
    need_label TEXT NOT NULL DEFAULT '',
    need_evidence TEXT NOT NULL DEFAULT '[]',
    contact_status TEXT NOT NULL DEFAULT 'pending',
    contact_confidence INTEGER NOT NULL DEFAULT 0,
    contact_evidence TEXT NOT NULL DEFAULT '[]',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',
    next_run_at TEXT NOT NULL,
    published_at TEXT NOT NULL DEFAULT '',
    telegram_sent_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS corporate_telegram_outbox (
    id TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL,
    message_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    claimed_at TEXT NOT NULL DEFAULT '',
    sent_at TEXT NOT NULL DEFAULT '',
    telegram_message_id TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    next_attempt_at TEXT NOT NULL DEFAULT '',
    last_attempt_at TEXT NOT NULL DEFAULT '',
    review_reason TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (lead_id, message_type)
  )`,
  `CREATE INDEX IF NOT EXISTS corporate_telegram_outbox_due
    ON corporate_telegram_outbox (status, created_at)`,
  `CREATE TABLE IF NOT EXISTS corporate_whatsapp_outbox (
    id TEXT PRIMARY KEY,
    lead_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    claimed_at TEXT NOT NULL DEFAULT '',
    sent_at TEXT NOT NULL DEFAULT '',
    message_id TEXT NOT NULL DEFAULT '',
    last_error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (lead_id)
  )`,
  `CREATE INDEX IF NOT EXISTS corporate_whatsapp_outbox_due
    ON corporate_whatsapp_outbox (status, created_at)`,
  `CREATE TABLE IF NOT EXISTS corporate_robot_settings (
    owner_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    auto_publish INTEGER NOT NULL DEFAULT 1,
    telegram_chat_id TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS corporate_robot_runs (
    id TEXT PRIMARY KEY,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    checked INTEGER NOT NULL DEFAULT 0,
    found INTEGER NOT NULL DEFAULT 0,
    published INTEGER NOT NULL DEFAULT 0,
    notified INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS corporate_robot_jobs_due
    ON corporate_robot_jobs (stage, next_run_at)`,
  // Pemeriksaan "ada pekerjaan?" dan hitungan status memakai dua indeks ini.
  // Tanpa indeks, satu tick memindai seluruh tabel dan menghabiskan kuota baca.
  `CREATE INDEX IF NOT EXISTS corporate_robot_jobs_status
    ON corporate_robot_jobs (status, next_run_at)`,
  // Daftar tim di panel mengurutkan need_score lalu updated_at per stage.
  // Tanpa indeks ini, satu panggilan status memindai seluruh tabel job.
  `CREATE INDEX IF NOT EXISTS corporate_robot_jobs_team
    ON corporate_robot_jobs (stage, need_score DESC, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS corporate_leads_screening
    ON corporate_leads (screening_status, screening_reviewed_at)`,
  `CREATE TABLE IF NOT EXISTS app_state (
    user_id TEXT PRIMARY KEY,
    payload TEXT NOT NULL,
    revision INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`,
];

let robotSchemaPromise;

export async function ensureRobotSchema(db) {
  if (!robotSchemaPromise) {
    robotSchemaPromise = (async () => {
      // Penanda versi mencegah CREATE/ALTER/INDEX dijalankan ulang setiap
      // isolate dingin; pernyataan DDL ikut dihitung sebagai penulisan.
      try {
        const marker = await db
          .prepare("SELECT value FROM corporate_meta WHERE key = 'robot_schema_version'")
          .first();
        if (marker?.value === ROBOT_SCHEMA_VERSION) return;
      } catch {
        /* tabel corporate_meta belum ada */
      }
      for (const sql of ROBOT_SCHEMA_SQL) {
        await db.prepare(sql).run();
      }
      // Migrasi tanpa menghapus outbox lama. Database yang dibuat sebelum
      // mekanisme retry belum memiliki dua kolom ini.
      for (const column of [
        "next_attempt_at TEXT NOT NULL DEFAULT ''",
        "last_attempt_at TEXT NOT NULL DEFAULT ''",
        "review_reason TEXT NOT NULL DEFAULT ''",
      ]) {
        try {
          await db
            .prepare(
              `ALTER TABLE corporate_telegram_outbox ADD COLUMN ${column}`,
            )
            .run();
        } catch {
          /* kolom sudah ada */
        }
      }
      await db
        .prepare(
          `CREATE INDEX IF NOT EXISTS corporate_telegram_outbox_retry
           ON corporate_telegram_outbox (status, next_attempt_at, created_at)`,
        )
        .run();
      try {
        await db
          .prepare(
            "INSERT INTO corporate_meta (key, value) VALUES ('robot_schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          )
          .bind(ROBOT_SCHEMA_VERSION)
          .run();
      } catch {
        /* penanda opsional */
      }
    })().catch((error) => {
      robotSchemaPromise = undefined;
      throw error;
    });
  }
  return robotSchemaPromise;
}

function clean(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function nowIso() {
  return new Date().toISOString();
}

function addDays(days) {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function addMinutes(minutes) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}

function addHours(hours) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function parseEvidence(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed)
      ? parsed.filter((item) => typeof item === "string" && item.trim()).slice(0, 12)
      : [];
  } catch {
    return [];
  }
}

function rowToJob(row) {
  return {
    lead: rowToLead(row),
    stage: row.stage || "finding",
    status: row.status || "queued",
    needScore: Number(row.need_score || 0),
    needLabel: row.need_label || "",
    needEvidence: parseEvidence(row.need_evidence),
    contactStatus: row.contact_status || "pending",
    contactConfidence: Number(row.contact_confidence || 0),
    contactEvidence: parseEvidence(row.contact_evidence),
    attempts: Number(row.attempts || 0),
    lastError: row.last_error || "",
    publishedAt: row.published_at || "",
    telegramSentAt: row.telegram_sent_at || "",
    updatedAt: row.job_updated_at || row.lead_updated_at || "",
  };
}

const JOB_SELECT = `
  SELECT
    j.lead_id, j.stage, j.status, j.need_score, j.need_label, j.need_evidence,
    j.contact_status, j.contact_confidence, j.contact_evidence, j.attempts,
    j.last_error, j.next_run_at, j.published_at, j.telegram_sent_at,
    j.updated_at AS job_updated_at,
    l.id, l.name, l.city, l.area, l.category, l.email, l.phone, l.entity_phone, l.website,
    l.updated_at AS lead_updated_at,
    l.contact_name, l.contact_role, l.contact_url, l.contact_source,
    l.latitude, l.longitude, l.coordinate_address, l.coordinate_source,
    l.validation_status, l.validation_evidence, l.validated_at, l.ai_confidence,
    l.screening_status, l.screening_evidence, l.screening_checked_at,
    l.screening_reviewed_at, l.screening_reviewed_by
  FROM corporate_robot_jobs j
  JOIN corporate_leads l ON l.id = j.lead_id
`;

async function readMeta(db, key) {
  const row = await db
    .prepare("SELECT value FROM corporate_meta WHERE key = ?")
    .bind(key)
    .first();
  return row?.value || "";
}

async function writeMeta(db, key, value) {
  // WHERE pada DO UPDATE membuat penulisan dilewati bila nilainya sama,
  // sehingga meta yang ditulis tiap tick tidak membakar kuota saat statis.
  await db
    .prepare(
      "INSERT INTO corporate_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE excluded.value <> corporate_meta.value",
    )
    .bind(key, value)
    .run();
}

// Cache ringan di memori isolate. Panel memanggil status robot berulang kali,
// dan setiap panggilan dulu memindai seluruh lead dan job. Kuota baca D1
// bulanan pernah habis karena itu, jadi angka ringkasan disimpan sebentar.
// Cache sengaja tidak menulis ke D1 agar snapshot pemilik tetap hanya SELECT.
const ENSURE_JOBS_TTL_MS = 60 * 60 * 1000;
const STATS_CACHE_TTL_MS = 5 * 60 * 1000;
const SCREENING_STATS_TTL_MS = 10 * 60 * 1000;
const STATS_CACHE_KEY = "robot_stats_cache";
const SCREENING_STATS_CACHE_KEY = "robot_screening_stats_cache";
const STATS_SHARED_KEY = "robot_stats_shared";
const SCREENING_STATS_SHARED_KEY = "robot_screening_stats_shared";
const STATS_SHARED_TTL_MS = 15 * 60 * 1000;
const SCREENING_STATS_SHARED_TTL_MS = 15 * 60 * 1000;
const ENSURE_JOBS_MARKER_KEY = "robot_jobs_ensured_at";

const runtimeCache = new WeakMap();

function cacheFor(db) {
  let entry = runtimeCache.get(db);
  if (!entry) {
    entry = new Map();
    runtimeCache.set(db, entry);
  }
  return entry;
}

/** Cache di memori isolate; tidak menulis D1 dan tidak menambah kuota baca. */
async function readCachedJson(db, key, ttlMs) {
  if (!db || typeof db !== "object") return null;
  const entry = cacheFor(db).get(key);
  if (!entry) return null;
  if (Date.now() - entry.at >= ttlMs) {
    cacheFor(db).delete(key);
    return null;
  }
  return entry.value;
}

async function writeCachedJson(db, key, value) {
  if (!db || typeof db !== "object") return;
  cacheFor(db).set(key, { at: Date.now(), value });
}

/**
 * Cache ringkasan lintas isolate. Cache memori saja tidak cukup: binding D1
 * berbeda tiap request, jadi isolate dingin selalu memindai ulang semua lead
 * dan job. Salinan di corporate_meta dibaca sebagai satu baris.
 */
async function readSharedJson(db, key, ttlMs) {
  const memoryKey = `shared:${key}`;
  const hit = await readCachedJson(db, memoryKey, ttlMs);
  if (hit) return hit;
  try {
    const row = await db
      .prepare("SELECT value FROM corporate_meta WHERE key = ?")
      .bind(key)
      .first();
    if (!row?.value) return null;
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed.at !== "number") return null;
    if (Date.now() - parsed.at >= ttlMs) return null;
    await writeCachedJson(db, memoryKey, parsed.value);
    return parsed.value;
  } catch {
    return null;
  }
}

async function writeSharedJson(db, key, value) {
  await writeCachedJson(db, `shared:${key}`, value);
  try {
    await db
      .prepare(
        "INSERT INTO corporate_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .bind(key, JSON.stringify({ at: Date.now(), value }))
      .run();
  } catch {
    /* cache opsional: ringkasan tetap benar walau penulisan gagal */
  }
}

/**
 * Jadwal pemeliharaan lintas isolate. Cache memori dipakai dulu; bila kosong,
 * satu baris meta dibaca. Ini menggantikan cache memori saja, karena binding D1
 * dapat berbeda tiap request sehingga cache lama selalu meleset dan query
 * pemeliharaan berat ikut berjalan di setiap tick.
 */
async function maintenanceDue(db, key, ttlMs) {
  const memoryKey = `maintenance:${key}`;
  if (await readCachedJson(db, memoryKey, ttlMs)) return false;
  const last = await readMeta(db, key).catch(() => "");
  if (last) {
    const at = Date.parse(last);
    if (Number.isFinite(at) && Date.now() - at < ttlMs) return false;
  }
  await writeMeta(db, key, nowIso()).catch(() => undefined);
  await writeCachedJson(db, memoryKey, true);
  return true;
}

/**
 * Hitung pekerjaan yang benar-benar jatuh tempo. Dipakai agar tick robot tidak
 * menulis apa pun saat antrean, outbox, dan screening sudah kosong.
 */
export async function robotDueWorkCounts(db, env = {}) {
  const now = nowIso();
  try {
    // Tick hanya perlu tahu apakah ada pekerjaan, bukan berapa banyak. COUNT(*)
    // membaca semua baris pada setiap tick (1.440 kali sehari). SELECT ... LIMIT 1
    // berhenti di baris pertama dan memakai indeks, jadi biayanya beberapa baris.
    // Antrean dihitung dari stage yang masih berjalan, bukan dari status.
    // Job Klarifikasi yang gagal sementara berstatus `needs_validation` dan
    // tetap punya next_run_at; dulu status itu tidak dihitung, sehingga tick
    // mengira antrean kosong lalu berhenti total (laporan Publisher mati).
    const jobs = await db
      .prepare(
        `SELECT 1 AS total FROM corporate_robot_jobs
         WHERE stage IN ('finding', 'clarification', 'publish_telegram', 'publish_prospect', 'publish')
           AND (next_run_at = '' OR next_run_at <= ?)
         LIMIT 1`,
      )
      .bind(now)
      .first();
    const outbox = await db
      .prepare(
        "SELECT 1 AS total FROM corporate_telegram_outbox WHERE status IN ('pending', 'failed') AND (next_attempt_at = '' OR next_attempt_at <= ?) LIMIT 1",
      )
      .bind(now)
      .first();
    // Screening sanksi tidak butuh key atau kuota, jadi lead yang belum
    // diperiksa selalu dihitung sebagai pekerjaan yang siap dijalankan.
    const screeningRow = await db
      .prepare(
        "SELECT 1 AS total FROM corporate_leads WHERE screening_status IN ('', 'disabled', 'error') AND screening_reviewed_at = '' LIMIT 1",
      )
      .first();
    const ready = (row) => (Number(row?.total || 0) > 0 ? 1 : 0);
    return {
      jobs: ready(jobs),
      outbox: ready(outbox),
      screening: ready(screeningRow),
    };
  } catch {
    // Gagal membaca antrean tidak boleh mematikan robot: anggap ada kerja.
    return { jobs: 1, outbox: 0, screening: 0 };
  }
}

async function readJob(db, leadId) {
  const row = await db
    .prepare(`${JOB_SELECT} WHERE j.lead_id = ?`)
    .bind(leadId)
    .first();
  return row ? rowToJob(row) : null;
}

async function updateJob(db, leadId, fields) {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return;
  const sets = entries.map(([key]) => `${key} = ?`).join(", ");
  const values = entries.map(([, value]) =>
    typeof value === "boolean" ? (value ? 1 : 0) : value,
  );
  await db
    .prepare(
      `UPDATE corporate_robot_jobs SET ${sets}, updated_at = ? WHERE lead_id = ?`,
    )
    .bind(...values, nowIso(), leadId)
    .run();
}

async function getSettings(db, ownerId = "") {
  if (ownerId) {
    return db
      .prepare("SELECT * FROM corporate_robot_settings WHERE owner_id = ?")
      .bind(ownerId)
      .first();
  }
  return db
    .prepare(
      "SELECT * FROM corporate_robot_settings WHERE enabled = 1 ORDER BY updated_at DESC LIMIT 1",
    )
    .first();
}

export async function updateRobotSettings(db, ownerId, input = {}) {
  await ensureRobotSchema(db);
  const previous = await getSettings(db, ownerId);
  // Robot ini sengaja tidak punya mode jeda/manual: scheduler harus selalu
  // aktif, dan setiap hasil yang lolos validasi wajib masuk Prospek.
  const enabled = true;
  const autoPublish = true;
  const telegramChatId =
    typeof input.telegramChatId === "string"
      ? clean(input.telegramChatId).replace(/[^0-9@A-Za-z_-]/g, "").slice(0, 64)
      : previous?.telegram_chat_id || "";
  const now = nowIso();
  await db
    .prepare(
      `INSERT INTO corporate_robot_settings
        (owner_id, enabled, auto_publish, telegram_chat_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET
         enabled = excluded.enabled,
         auto_publish = excluded.auto_publish,
         telegram_chat_id = excluded.telegram_chat_id,
         updated_at = excluded.updated_at`,
    )
    .bind(ownerId, enabled ? 1 : 0, autoPublish ? 1 : 0, telegramChatId, now, now)
    .run();
  return getSettings(db, ownerId);
}

async function ensureJobs(db) {
  const now = nowIso();
  // Pemeriksaan duplikat dan pembuatan job memindai banyak baris. Cukup sekali
  // per jam; lead baru tetap mendapat job dari tick berikutnya.
  if (!(await maintenanceDue(db, "robot_jobs_ensured_meta_at", ENSURE_JOBS_TTL_MS))) {
    return;
  }
  // Job yang lead-nya sudah tidak ada lagi tidak boleh ikut dihitung sebagai
  // antrean. Tanpa pembersihan ini, angka robot bisa lebih besar dari
  // Corporate Engine dan membuat progres terlihat salah.
  await db
    .prepare(
      "DELETE FROM corporate_robot_jobs WHERE lead_id NOT IN (SELECT id FROM corporate_leads)",
    )
    .run();
  await db
    .prepare(
      `INSERT INTO corporate_robot_jobs
        (lead_id, stage, status, need_score, need_label, need_evidence,
         contact_status, contact_confidence, contact_evidence, attempts,
         last_error, next_run_at, published_at, telegram_sent_at, created_at, updated_at)
       SELECT l.id, 'finding', 'queued', 0, '', '[]', 'pending', 0, '[]', 0,
              '', ?, '', '', ?, ?
       FROM corporate_leads l
       WHERE NOT EXISTS (
         SELECT 1 FROM corporate_robot_jobs j WHERE j.lead_id = l.id
       )`,
    )
    .bind(now, now, now)
    .run();
  // Job lama yang dulu berhenti hanya karena skor kebutuhan belum terbukti
  // tetap harus diverifikasi kontaknya. Job yang berhenti karena validasi
  // gagal tidak direset berulang kali.
  await db
    .prepare(
      `UPDATE corporate_robot_jobs
       SET stage = 'clarification', status = 'queued', attempts = 0,
           next_run_at = ?, last_error = '', updated_at = ?
       WHERE stage = 'paused'
         AND attempts < 3`,
    )
    .bind(now, now)
    .run();
  // Stage publish versi lama melakukan Telegram + Prospek sekaligus. Pecah
  // data lama ke agen Telegram terlebih dahulu agar perilakunya konsisten.
  await db
    .prepare(
      "UPDATE corporate_robot_jobs SET stage = 'publish_telegram', updated_at = ? WHERE stage = 'publish'",
    )
    .bind(now)
    .run();
  // Kedua agen Finding berbagi satu antrean. Bila satu entitas muncul dua kali
  // di Corporate Engine (dua elemen OSM, tambahan manual, atau kota berbeda
  // dengan nama sama), job kedua diparkir di stage 'duplicate' agar kedua agen
  // tidak mencari entitas yang sama dan Prospek tidak menerima dua record.
  // Satu pemindaian dengan window function. Query lama membandingkan setiap
  // job dengan semua job lain (kuadrat), yang membaca ratusan ribu baris sekali
  // jalan dan menghabiskan kuota D1.
  await db
    .prepare(
      `UPDATE corporate_robot_jobs
       SET stage = 'duplicate', status = 'duplicate',
           last_error = 'Nama dan kota yang sama sudah diantrekan pada lead lain; digabung agar tidak dicari dua kali.',
           next_run_at = ?, updated_at = ?
       WHERE lead_id IN (
         SELECT lead_id FROM (
           SELECT j.lead_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY lower(trim(l.name)), lower(trim(l.city))
                    ORDER BY j.created_at ASC, j.lead_id ASC
                  ) AS rn
           FROM corporate_robot_jobs j
           JOIN corporate_leads l ON l.id = j.lead_id
           WHERE j.stage IN ('finding', 'duplicate')
         ) WHERE rn > 1
       )
         AND stage = 'finding'`,
    )
    .bind(now, now)
    .run();
}

/**
 * Buka kembali sebagian lead yang berhenti setelah 3 percobaan. Tanpa ini,
 * job `paused/waiting` tidak pernah dicoba lagi meski perbaikan gate dan
 * screening sudah berubah. Dua belas lead per jam cukup untuk menguji ulang
 * tanpa menghabiskan kuota riset.
 */
async function healPausedJobs(db) {
  if (!(await maintenanceDue(db, "robot_paused_heal_at", 15 * 60 * 1000))) {
    return { requeued: 0 };
  }
  const now = nowIso();
  const result = await db
    .prepare(
      `UPDATE corporate_robot_jobs
       SET stage = 'clarification', status = 'needs_validation', attempts = 0,
           last_error = '', next_run_at = ?, updated_at = ?
       WHERE lead_id IN (
         SELECT lead_id FROM corporate_robot_jobs
         WHERE stage = 'paused' AND attempts >= 3
           AND (status = 'waiting' OR status = 'screening_review')
         ORDER BY CASE WHEN contact_evidence LIKE '%Kuota pencarian gratis%' THEN 0 ELSE 1 END,
                  next_run_at ASC
         LIMIT 12
       )`,
    )
    .bind(now, now)
    .run()
    .catch(() => null);
  return { requeued: Number(result?.meta?.changes || 0) };
}

const NEED_DEFINITIONS = [
  {
    id: "upgrade-intent",
    label: "Rencana upgrade/pengadaan jaringan",
    weight: 20,
    strong: true,
    // Kata "upgrade" saja tidak cukup: ulasan "upgrade villa" bukan sinyal
    // jaringan. Objek upgrade harus eksplisit menyebut jaringan/internet/
    // perangkat dalam jarak dekat.
    re: /\b(?:upgrade|peningkatan|pengadaan|modernisasi|migrasi|perluasan|refresh|penggantian|replacement)\b[^.!?\n]{0,45}\b(?:jaringan|network|wifi|wi-fi|internet|bandwidth|perangkat|infrastruktur|server|access\s*point|akses\s*point)\b/i,
  },
  {
    id: "network",
    label: "Menyebut perangkat/jaringan",
    weight: 18,
    strong: true,
    re: /\b(?:access point|mikrotik|router|jaringan|network|lan|vpn|firewall|switch|poe|fiber|serat optik|bandwidth|internet dedicated|cctv)\b/i,
  },
  {
    id: "expansion",
    label: "Sinyal ekspansi/gedung baru",
    weight: 16,
    strong: true,
    re: /\b(?:renovasi|pembangunan|gedung baru|cabang baru|ekspansi|expansion|new branch|grand opening|pengembangan)\b/i,
  },
  {
    id: "digital-learning",
    label: "Digitalisasi/ujian berbasis komputer",
    weight: 14,
    strong: true,
    re: /\b(?:lab(?:oratorium)? komputer|cbt|computer based test|ujian online|e-?learning|lms|smart school|digitalisasi|kelas digital)\b/i,
  },
  {
    id: "hospitality-network",
    label: "Operasional hotel membutuhkan jaringan",
    weight: 12,
    strong: true,
    re: /\b(?:meeting room|ballroom|property management system|pms|smart hotel|renovasi kamar|new wing|upgrade wifi)\b/i,
  },
  {
    id: "it-role",
    label: "Menyebut peran/divisi IT",
    weight: 12,
    strong: true,
    re: /\b(?:it support|network engineer|sysadmin|system administrator|teknisi|helpdesk|teknologi informasi|divisi it)\b/i,
  },
  {
    id: "hiring",
    label: "Membuka posisi/rekrutmen",
    weight: 8,
    strong: false,
    re: /\b(?:lowongan|career|karir|rekrutmen|hiring|dibutuhkan|open position)\b/i,
  },
  {
    id: "internet",
    label: "Menyebut internet/WiFi/bandwidth",
    weight: 8,
    strong: false,
    re: /\b(?:wifi|wi-?fi|internet|hotspot|koneksi|uplink)\b/i,
  },
  {
    id: "many-users",
    label: "Operasional dengan banyak pengguna",
    weight: 6,
    strong: false,
    re: /\b(?:reservasi|booking|tamu|guest|siswa|mahasiswa|laboratorium komputer|kampus|ruang meeting|co-?working)\b/i,
  },
];

function excerptAround(text, index) {
  const start = Math.max(0, index - 80);
  return clean(text.slice(start, index + 150)).slice(0, 190);
}

/** Agen Finding 1: hanya membaca website resmi. */
async function runFindingProfileAgent(lead, options = {}) {
  const website = clean(lead.website);
  if (!website) {
    return {
      id: "finding-profile",
      name: "Profil Entitas",
      status: "skipped",
      summary: "Website belum tersedia; agen profil tidak memiliki halaman untuk dibaca.",
      evidence: [],
      text: "",
      pages: [],
    };
  }
  try {
    const sitePages = Math.max(1, Math.min(4, Number(options.sitePages) || 2));
    const site = await readPublicText(website, sitePages);
    const text = clean(site.text);
    if (!site.pages.length || text.length < 40) {
      return {
        id: "finding-profile",
        name: "Profil Entitas",
        status: "empty",
        summary: `Website ${website} tidak dapat dibaca atau isinya terlalu tipis.`,
        evidence: [],
        text,
        pages: site.pages,
      };
    }
    return {
      id: "finding-profile",
      name: "Profil Entitas",
      status: "ok",
      summary: `${site.pages.length} halaman website terbaca (${text.length} karakter).`,
      evidence: site.pages.slice(0, 3).map((url) => `Halaman dibaca: ${url}`),
      text,
      pages: site.pages,
    };
  } catch (error) {
    return {
      id: "finding-profile",
      name: "Profil Entitas",
      status: "error",
      summary: `Website ${website} gagal dibaca: ${
        error instanceof Error ? error.message : "kesalahan tidak diketahui"
      }.`,
      evidence: [],
      text: "",
      pages: [],
    };
  }
}

/** Query pencarian yang menargetkan sinyal upgrade, bukan hanya profil umum. */
export function findingSearchQueries(lead = {}) {
  const name = clean(lead.name);
  if (!name) return [];
  const place = [lead.area, lead.city, "Indonesia"].filter(Boolean).join(" ");
  const base = `"${name}" ${place}`;
  const categoryQuery =
    lead.category === "hotel"
      ? `${base} ("meeting room" OR ballroom OR "wifi hotel" OR "property management system" OR "renovasi kamar")`
      : lead.category === "school"
        ? `${base} ("lab komputer" OR CBT OR "ujian online" OR "wifi sekolah" OR "smart school" OR e-learning)`
        : lead.category === "university"
          ? `${base} ("wifi kampus" OR "jaringan kampus" OR LMS OR "e-learning" OR "lab komputer")`
          : lead.category === "cafe"
            ? `${base} ("wifi" OR hotspot OR "co-working" OR "internet kafe" OR "coffee shop")`
            : lead.category === "travel"
              ? `${base} ("booking online" OR "website travel" OR "kantor travel" OR "biro wisata")`
              : lead.category === "tourism"
                ? `${base} ("wifi tamu" OR hotspot OR "ticketing online" OR "reservasi online")`
                : `${base} (kantor cabang OR pabrik OR gudang OR server OR "network upgrade")`;
  return [
    `${base} (upgrade OR peningkatan OR pengadaan OR modernisasi) (wifi OR internet OR jaringan OR bandwidth OR "access point")`,
    `${base} (lowongan OR karir OR hiring) (IT OR network OR teknisi OR helpdesk)`,
    `${base} (renovasi OR "gedung baru" OR "cabang baru" OR ekspansi OR expansion) (wifi OR jaringan OR internet)`,
    categoryQuery,
  ];
}

/** Agen Finding 2: mencari sumber publik lewat sumber gratis, lalu Exa bila perlu. */
async function runFindingSignalAgent(lead, env = {}, options = {}) {
  if (options.run === false) {
    return {
      id: "finding-signals",
      name: "Sinyal Publik",
      status: "skipped",
      summary: "Dilewati karena opsi pencarian publik dimatikan.",
      evidence: [],
      results: [],
      error: "",
    };
  }

  const queries = findingSearchQueries(lead).slice(0, 2);
  const searches = await Promise.all(
    queries.map(async (query) => {
      let free = { results: [], error: "", provider: "" };
      try {
        free = await freeWebSearch(env, query, { numResults: 4 });
      } catch (error) {
        free = {
          results: [],
          error: error instanceof Error ? error.message : "Pencarian gratis gagal.",
          provider: "",
        };
      }
      const mapped = (free.results || []).map((item) => ({
        title: item.title,
        url: item.url,
        highlights: [clean(item.snippet)].filter(Boolean),
      }));
      if (mapped.length > 0) return { results: mapped, error: "", provider: free.provider };
      if (clean(env.EXA_API_KEY)) {
        const exa = await exaSearch(env, query, { numResults: 4 });
        if ((exa.results || []).length > 0) {
          return { results: exa.results, error: "", provider: "Exa" };
        }
        return { results: [], error: exa.error || free.error || "", provider: "" };
      }
      return { results: [], error: free.error || "", provider: free.provider || "" };
    }),
  );
  const results = [];
  const seen = new Set();
  let firstError = "";
  const providers = new Set();
  for (const search of searches) {
    if (search.error && !firstError) firstError = search.error;
    if (search.provider) providers.add(search.provider);
    for (const result of search.results || []) {
      const highlights = Array.isArray(result?.highlights) ? result.highlights : [];
      const text = clean(
        `${result?.title || ""} ${highlights.join(" ")} ${result?.url || ""}`,
      );
      if (!searchResultMatches(lead, text)) continue;
      const key = clean(result?.url) || text.slice(0, 180);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      results.push({
        text,
        source: /linkedin\.com/i.test(result?.url || "") ? "LinkedIn/publik" : "sumber publik",
        url: clean(result?.url),
      });
    }
  }
  return {
    id: "finding-signals",
    name: "Sinyal Publik",
    status: results.length > 0 ? "ok" : "empty",
    summary:
      results.length > 0
        ? `${results.length} hasil relevan dari ${queries.length} query (${[...providers].join(", ") || "sumber publik"}).`
        : `Sumber publik tidak menemukan hasil relevan dari ${queries.length} query.`,
    evidence: results.slice(0, 4).map(
      (result) => `${result.source}: ${result.url || result.text.slice(0, 120)}`,
    ),
    results,
    error: firstError,
  };
}

/** Agen Finding 3: hanya menilai hasil dua agen sebelumnya; tidak mengambil data baru. */
export function runFindingQualifierAgent(lead, profile, signal) {
  const base =
    lead.category === "hotel"
      ? 34
      : lead.category === "school" || lead.category === "university"
        ? 36
        : lead.category === "tourism"
          ? 30
          : lead.category === "cafe"
            ? 28
            : lead.category === "travel"
              ? 24
              : 22;
  const evidence = [];
  const seen = new Set();
  let strongCount = 0;
  let score = base;

  const scan = (text, source) => {
    if (!text) return;
    for (const definition of NEED_DEFINITIONS) {
      if (seen.has(definition.id)) continue;
      const match = definition.re.exec(text);
      if (!match) continue;
      seen.add(definition.id);
      score += definition.weight;
      if (definition.strong) strongCount += 1;
      evidence.push(`${definition.label} — ${source} — ${excerptAround(text, match.index)}`);
    }
  };

  scan(profile.text, "Profil Entitas/website");
  for (const result of signal.results || []) {
    scan(result.text, result.source);
  }

  score = Math.max(0, Math.min(100, score));
  // Satu kata "wifi" di website bukan bukti kebutuhan upgrade. Minimal harus
  // ada satu sinyal kuat (jaringan, upgrade, ekspansi, IT, digitalisasi, atau
  // kebutuhan jaringan hotel) sebelum lead dianggap qualified.
  const qualified = evidence.length > 0 && strongCount > 0 && score >= 48;
  const label =
    score >= 75
      ? "Kebutuhan kuat"
      : score >= 58
        ? "Peluang baik"
        : score >= 42
          ? "Perlu verifikasi"
          : "Belum terbukti";

  return {
    id: "finding-qualifier",
    name: "Penilai Kebutuhan",
    status: "ok",
    summary: `Skor ${score}/100 · ${label} · ${evidence.length} sinyal (${strongCount} kuat) dari dua agen sebelumnya.`,
    evidence: evidence.slice(0, 4),
    score,
    label,
    strongCount,
    qualified,
    allEvidence: evidence,
  };
}

/**
 * Orkestrasi tiga agen Finding. Setiap agen memiliki input dan proses sendiri:
 * profil membaca website, sinyal mencari sumber publik, lalu penilai hanya
 * mengolah keluaran keduanya. Hasil per agen dikembalikan untuk ditampilkan.
 */
export async function assessNeed(lead, env = {}, options = {}) {
  const shouldRunSignal = options.exaSearch !== false;
  const [profile, signal] = await Promise.all([
    runFindingProfileAgent(lead, options),
    runFindingSignalAgent(lead, env, { run: shouldRunSignal }),
  ]);
  const qualifier = runFindingQualifierAgent(lead, profile, signal);
  const agentResults = [profile, signal, qualifier];

  // Langkah sintesis LLM (opsional). Tidak mengubah skor/qualified yang
  // ditentukan aturan, tetapi menambah ringkasan dan bukti dari LLM agar tim
  // Finding semakin pintar dalam menilai kebutuhan nyata.
  let llmSummary = "";
  if (robotLlmConfigured(env)) {
    const llm = await askRobotLLM(env, {
      system:
        "Anda adalah Finding Agent (Penilai Kebutuhan) untuk robot prospek ISP ASNET. Jawab 1-2 kalimat dalam Bahasa Indonesia. Jangan mengarang data yang tidak ada; bila bukti tidak cukup, katakan belum terbukti.",
      user: [
        `Entitas: ${clean(lead.name)} (${clean(lead.category) || "perusahaan"}) di ${[
          lead.area,
          lead.city,
        ]
          .filter(Boolean)
          .join(", ")}.`,
        `Teks website: ${clean(profile.text || "").slice(0, 1400)}`,
        `Hasil pencarian: ${(signal.results || [])
          .map((item) => clean(item.text))
          .join(" ")
          .slice(0, 1400)}`,
        `Skor aturan: ${qualifier.score}/100 (${qualifier.label}); kuat=${qualifier.strongCount}.`,
        "Apakah ada kebutuhan internet/jaringan yang nyata? Sebutkan bukti utama.",
      ].join("\n"),
    });
    if (llm.ok) {
      llmSummary = llm.text;
      qualifier.summary = `${qualifier.summary} LLM: ${llm.text.slice(0, 150)}`;
      qualifier.evidence = [
        ...(qualifier.evidence || []),
        `LLM (${llm.provider}): ${llm.text}`,
      ].slice(0, 6);
    }
  }

  return {
    score: qualifier.score,
    label: qualifier.label,
    evidence: qualifier.allEvidence.slice(0, 6),
    qualified: qualifier.qualified,
    exaEnabled: signal.status !== "disabled",
    exaError: signal.error || "",
    llmSummary,
    agents: agentResults.map((agent) => ({
      id: agent.id,
      name: agent.name,
      status: agent.status,
      summary: agent.summary,
      evidence: agent.evidence.slice(0, 4),
    })),
  };
}

function searchResultMatches(lead, haystack) {
  const tokens = clean(lead.name)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 4);
  // Wilayah disimpan sebagai "Kab. Cianjur", "Kec. Gunung Sindur", dan
  // sejenisnya; teks hasil pencarian biasanya hanya menulis nama wilayahnya.
  const regionKey = (value) =>
    clean(value)
      .toLowerCase()
      .replace(/^(?:kota|kabupaten|kab\.?|kecamatan|kec\.?)\s+/, "")
      .trim();
  const city = regionKey(lead.city);
  const area = regionKey(lead.area);
  const hay = haystack.toLowerCase();
  return (
    tokens.some((token) => hay.includes(token)) ||
    Boolean(city && hay.includes(city)) ||
    Boolean(area && hay.includes(area))
  );
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function categoryLabel(category) {
  if (category === "hotel") return "Hotel";
  if (category === "school") return "Sekolah";
  if (category === "cafe") return "Kafe";
  if (category === "university") return "Universitas";
  if (category === "travel") return "Travel/Biro Wisata";
  if (category === "tourism") return "Tempat Wisata";
  return "Perusahaan";
}

function telegramConfig(env, settings) {
  const token = clean(env?.TELEGRAM_BOT_TOKEN);
  const chatId = clean(settings?.telegram_chat_id) || clean(env?.TELEGRAM_CHAT_ID);
  return {
    token,
    chatId,
    target: clean(env?.TELEGRAM_TARGET_PHONE) || DEFAULT_TELEGRAM_PHONE,
    configured: Boolean(token && chatId),
  };
}

export async function sendTelegram(env, settings, text, options = {}) {
  const config = telegramConfig(env, settings);
  if (!config.token) {
    return { ok: false, configured: false, error: "TELEGRAM_BOT_TOKEN belum diatur." };
  }
  if (!config.chatId) {
    return { ok: false, configured: false, error: "TELEGRAM_CHAT_ID belum diatur." };
  }
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${config.token}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: config.chatId,
          text,
          ...(options.parseMode === "plain" ? {} : { parse_mode: "HTML" }),
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(12_000),
      },
    );
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok === false) {
      const description =
        typeof body?.description === "string" ? body.description.trim() : "";
      return {
        ok: false,
        configured: true,
        error: description
          ? `Telegram menolak pesan: ${description}`
          : "Telegram menolak pesan. Periksa bot token dan chat ID.",
      };
    }
    return {
      ok: true,
      configured: true,
      error: "",
      messageId: String(body?.result?.message_id || ""),
    };
  } catch (error) {
    console.error(
      "corporate_robot_telegram_error",
      error instanceof Error ? error.message : "unknown error",
    );
    // Hasil jaringan yang ambigu tidak boleh di-retry otomatis: Telegram bisa
    // saja sudah menerima pesan sebelum respons terputus.
    return {
      ok: false,
      configured: true,
      uncertain: true,
      error: "Telegram tidak dapat dihubungi; status pengiriman belum pasti.",
    };
  }
}

const TELEGRAM_PLACEHOLDER = "Belum tersedia";
const TELEGRAM_MESSAGE_TYPE = "lead_ready";
// Kurir Telegram tidak memakai kuota harian. Batas per batch hanya menjaga
// waktu respons Worker; sisa antrean dikirim pada batch cron berikutnya.
const TELEGRAM_BATCH_LIMIT = 10;
const TELEGRAM_MAX_ATTEMPTS = 8;
const TELEGRAM_RETRY_BASE_MS = 5 * 60 * 1000;
const TELEGRAM_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const TELEGRAM_SENDING_STALE_MS = 15 * 60 * 1000;
const TELEGRAM_UNCERTAIN_REVIEW_MS = 60 * 60 * 1000;
const TELEGRAM_REVIEW_BATCH_LIMIT = 10;
// Alur publish tidak memakai riset berat, jadi beberapa lead bisa dikirim dalam
// satu tick. Batas kecil menjaga subrequest Cloudflare (riset memakai kuota
// terbesar) tetap di bawah 50.
const PUBLISH_DRAIN_LIMIT = 3;
// Laporan harian Publisher dikirim otomatis ke Telegram tanpa membuka aplikasi.
const DAILY_REPORT_KEY = "telegram_daily_report_at";
const DAILY_REPORT_INTERVAL_MS = 23 * 60 * 60 * 1000;

function retryDelayMs(attempts) {
  const exponent = Math.max(0, Math.min(6, Number(attempts || 1) - 1));
  return Math.min(TELEGRAM_RETRY_MAX_MS, TELEGRAM_RETRY_BASE_MS * 2 ** exponent);
}

/**
 * Menandai baris yang tidak mungkin dikirim lagi tanpa keputusan manusia.
 * `sending` yang tertinggal berarti Worker berhenti setelah klaim; hasilnya
 * tidak pasti, jadi jangan dikirim ulang otomatis (bisa duplikat). Setelah
 * tenggat, pesan masuk `needs_review` agar tidak menggantung selamanya.
 */
export async function reconcileTelegramOutbox(db, now = Date.now()) {
  const nowAt = new Date(now).toISOString();
  const sendingCutoff = new Date(now - TELEGRAM_SENDING_STALE_MS).toISOString();
  const uncertainCutoff = new Date(
    now - TELEGRAM_UNCERTAIN_REVIEW_MS,
  ).toISOString();
  await db
    .prepare(
      `UPDATE corporate_telegram_outbox
       SET status = 'uncertain', claimed_at = '', next_attempt_at = '',
           review_reason = 'uncertain',
           last_error = CASE WHEN last_error = '' THEN ? ELSE last_error END,
           updated_at = ?
       WHERE status = 'sending'
         AND (claimed_at = '' OR claimed_at < ?)`,
    )
    .bind(
      "Pengiriman terputus sebelum hasil diterima; status belum pasti.",
      nowAt,
      sendingCutoff,
    )
    .run();
  await db
    .prepare(
      `UPDATE corporate_telegram_outbox
       SET status = 'needs_review', claimed_at = '', next_attempt_at = '',
           review_reason = 'uncertain',
           last_error = CASE WHEN last_error = ''
             THEN 'Status pengiriman tidak pasti; perlu dicek atau dikirim ulang manual.'
             ELSE last_error END,
           updated_at = ?
       WHERE status = 'uncertain' AND updated_at < ?`,
    )
    .bind(nowAt, uncertainCutoff)
    .run();
  await db
    .prepare(
      `UPDATE corporate_telegram_outbox
       SET status = 'needs_review', claimed_at = '', next_attempt_at = '',
           review_reason = 'failed',
           last_error = CASE WHEN last_error = ''
             THEN 'Batas percobaan habis; perlu dicek atau dikirim ulang manual.'
             ELSE last_error END,
           updated_at = ?
       WHERE status = 'failed' AND attempts >= ?`,
    )
    .bind(nowAt, TELEGRAM_MAX_ATTEMPTS)
    .run();
}

/** Uji koneksi Telegram dari dalam Worker, tanpa mengirim pesan. */
export async function probeTelegram(env = {}) {
  const config = telegramConfig(env, null);
  if (!config.token) {
    return { ok: false, tokenSet: false, error: "TELEGRAM_BOT_TOKEN belum diatur." };
  }
  const started = Date.now();
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${config.token}/getMe`,
      { signal: AbortSignal.timeout(15_000) },
    );
    const body = await response.json().catch(() => null);
    return {
      ok: Boolean(body?.ok),
      tokenSet: true,
      chatIdSet: Boolean(config.chatId),
      status: response.status,
      bot: clean(body?.result?.username),
      error: clean(body?.description),
      ms: Date.now() - started,
    };
  } catch (error) {
    return {
      ok: false,
      tokenSet: true,
      chatIdSet: Boolean(config.chatId),
      error: error instanceof Error ? error.message : "Network error.",
      name: error instanceof Error ? error.name : "",
      ms: Date.now() - started,
    };
  }
}

/** Kirim satu pesan uji ke chat pemilik untuk membuktikan pengiriman bekerja. */
export async function probeTelegramSend(db, env = {}) {
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  let settings = await getSettings(db);
  if (!settings) settings = await ensureCronOwner(db);
  if (!settings) {
    return { ok: false, error: "Pemilik robot belum ditentukan." };
  }
  const config = telegramConfig(env, settings);
  if (!config.configured) {
    return {
      ok: false,
      chatConfigured: false,
      error: "Token bot atau chat ID belum diatur.",
    };
  }
  const result = await sendTelegram(
    env,
    settings,
    "Tes koneksi Robot AI: pesan ini dikirim otomatis tanpa membuka aplikasi.",
    { parseMode: "plain" },
  );
  return { ...result, chatConfigured: true };
}

export async function readTelegramOutboxHealth(db) {
  const rows = await db
    .prepare(
      "SELECT status, review_reason, COUNT(*) AS total FROM corporate_telegram_outbox GROUP BY status, review_reason",
    )
    .all();
  const health = {
    pending: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    uncertain: 0,
    needsReview: 0,
    retryable: 0,
    total: 0,
    attention: 0,
  };
  for (const row of rows.results ?? []) {
    const total = Number(row.total || 0);
    const status = String(row.status || "");
    const reason = String(row.review_reason || "");
    health.total += total;
    if (status === "needs_review") {
      health.needsReview += total;
      if (["failed", "invalid", ""].includes(reason)) health.retryable += total;
    } else if (status === "failed") {
      health.failed += total;
      health.retryable += total;
    } else if (status in health) {
      health[status] += total;
    }
  }
  health.attention =
    health.failed + health.uncertain + health.needsReview + health.sending;
  return health;
}

function telegramOutboxId(leadId, messageType = TELEGRAM_MESSAGE_TYPE) {
  return `${leadId}:${messageType}`;
}

async function enqueueTelegramOutbox(db, leadId, messageType = TELEGRAM_MESSAGE_TYPE) {
  const now = nowIso();
  const id = telegramOutboxId(leadId, messageType);
  await db
    .prepare(
      `INSERT INTO corporate_telegram_outbox
        (id, lead_id, message_type, status, attempts, claimed_at, sent_at,
         telegram_message_id, last_error, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', 0, '', '', '', '', ?, ?)
       ON CONFLICT(lead_id, message_type) DO NOTHING`,
    )
    .bind(id, leadId, messageType, now, now)
    .run();
  let outbox = await db
    .prepare("SELECT * FROM corporate_telegram_outbox WHERE id = ?")
    .bind(id)
    .first();
  // Outbox yang dibatalkan saat cleanup boleh dikirim lagi setelah lead lolos
  // gate. Tanpa ini pesan baru tidak pernah masuk antrean karena id outbox
  // sudah ada dengan status cancelled.
  if (outbox?.status === "cancelled") {
    await db
      .prepare(
        `UPDATE corporate_telegram_outbox
         SET status = 'pending', attempts = 0, claimed_at = '', sent_at = '',
             telegram_message_id = '', last_error = '', next_attempt_at = '',
             last_attempt_at = '', review_reason = '', updated_at = ?
         WHERE id = ? AND status = 'cancelled'`,
      )
      .bind(now, id)
      .run();
    outbox = await db
      .prepare("SELECT * FROM corporate_telegram_outbox WHERE id = ?")
      .bind(id)
      .first();
  }
  return outbox;
}

/** Melengkapi outbox untuk lead lama yang belum punya baris outbox. */
async function seedTelegramOutbox(db) {
  // Pesan baru sudah masuk outbox saat sendPublishTelegram. Penyisipan massal
  // ini hanya untuk lead lama, jadi cukup tiap 30 menit.
  if (!(await maintenanceDue(db, "telegram_seed_at", 30 * 60 * 1000))) {
    return;
  }
  const now = nowIso();
  await db
    .prepare(
      `INSERT OR IGNORE INTO corporate_telegram_outbox
        (id, lead_id, message_type, status, attempts, claimed_at, sent_at,
         telegram_message_id, last_error, created_at, updated_at)
       SELECT l.id || ':' || ?, l.id, ?, 'pending', 0, '', '', '', '', ?, ?
       FROM corporate_robot_jobs j
       JOIN corporate_leads l ON l.id = j.lead_id
       WHERE j.telegram_sent_at = ''
         AND j.stage IN ('publish', 'publish_telegram', 'publish_prospect', 'done')
         AND l.contact_name <> '' AND l.phone <> ''`,
    )
    .bind(TELEGRAM_MESSAGE_TYPE, TELEGRAM_MESSAGE_TYPE, now, now)
    .run();
}

async function enqueueWhatsAppOutreach(db, lead) {
  const phone = validPicPhone(lead?.phone) ? clean(lead.phone) : "";
  const contactName = sanitizePicName(lead?.contactName);
  if (!phone || !contactName || !isPicRole(lead?.contactRole)) return null;
  const now = nowIso();
  const id = `${lead.id}:lead_outreach`;
  await db
    .prepare(
      `INSERT INTO corporate_whatsapp_outbox
        (id, lead_id, status, attempts, claimed_at, sent_at, message_id,
         last_error, created_at, updated_at)
       VALUES (?, ?, 'pending', 0, '', '', '', '', ?, ?)
       ON CONFLICT(lead_id) DO NOTHING`,
    )
    .bind(id, lead.id, now, now)
    .run();
  return id;
}

export async function readWhatsAppOutboxHealth(db) {
  const rows = await db
    .prepare(
      "SELECT status, COUNT(*) AS total FROM corporate_whatsapp_outbox GROUP BY status",
    )
    .all();
  const health = {
    pending: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    uncertain: 0,
    needsReview: 0,
    total: 0,
    attention: 0,
  };
  for (const row of rows.results ?? []) {
    const total = Number(row.total || 0);
    const status = String(row.status || "");
    health.total += total;
    if (status in health) health[status] += total;
  }
  health.attention =
    health.failed + health.uncertain + health.needsReview + health.sending;
  return health;
}

/**
 * Agen Publish WhatsApp. Hanya mengirim template resmi sekali per lead setelah
 * Klarifikasi menghasilkan PIC. Tidak memakai pesan bebas karena Meta
 * mewajibkan template untuk percakapan pertama di luar jendela 24 jam.
 */
async function notifyPendingWhatsApp(db, env, settings, limit = 2) {
  if (!whatsappOutreachConfigured(env)) {
    return { checked: 0, sent: 0, items: [] };
  }
  const rows = await db
    .prepare(
      `SELECT o.id AS outbox_id, o.attempts AS outbox_attempts, l.*
       FROM corporate_whatsapp_outbox o
       JOIN corporate_leads l ON l.id = o.lead_id
       WHERE o.status = 'pending'
       ORDER BY o.created_at ASC
       LIMIT ?`,
    )
    .bind(limit)
    .all();
  const items = [];
  let sent = 0;
  for (const row of rows.results ?? []) {
    const claimedAt = nowIso();
    const claim = await db
      .prepare(
        `UPDATE corporate_whatsapp_outbox
         SET status = 'sending', attempts = attempts + 1,
             claimed_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(claimedAt, claimedAt, row.outbox_id)
      .run();
    if (!claim.meta?.changes) continue;

    const lead = rowToLead(row);
    if (!leadReadyForPublish(lead)) {
      const error = "Nama PIC atau nomor PIC belum lolos gate WhatsApp.";
      await db
        .prepare(
          `UPDATE corporate_whatsapp_outbox
           SET status = 'needs_review', claimed_at = '', last_error = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(error, nowIso(), row.outbox_id)
        .run();
      items.push({ id: row.outbox_id, status: "needs_review", error });
      continue;
    }

    const result = await sendWhatsAppTemplate(env, db, {
      ownerId: settings?.owner_id || "",
      phone: lead.phone,
      parameters: [sanitizePicName(lead.contactName), clean(lead.name)],
    });
    const finishedAt = nowIso();
    const status = result.ok
      ? "sent"
      : result.uncertain
        ? "uncertain"
        : "needs_review";
    await db
      .prepare(
        `UPDATE corporate_whatsapp_outbox
         SET status = ?, claimed_at = '', sent_at = ?, message_id = ?,
             last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        status,
        result.ok ? finishedAt : "",
        result.messageId || "",
        result.ok ? "" : result.error || "WhatsApp gagal.",
        finishedAt,
        row.outbox_id,
      )
      .run();
    if (result.ok) sent += 1;
    items.push({
      id: row.outbox_id,
      status,
      error: result.ok ? "" : result.error || "WhatsApp gagal.",
    });
  }
  return { checked: (rows.results ?? []).length, sent, items };
}

/**
 * Mengirim isi outbox secara idempoten. Klaim dilakukan dengan UPDATE atomik
 * sebelum send, sehingga dua proses tidak dapat mengirim baris yang sama.
 */
async function flushTelegramOutbox(db, env, settings, limit = 2, onlyId = "") {
  const config = telegramConfig(env, settings);
  if (!config.configured) return { checked: 0, sent: 0, items: [] };

  const dueAt = nowIso();
  const where = onlyId
    ? "o.id = ?"
    : "o.status IN ('pending', 'failed') AND (o.next_attempt_at = '' OR o.next_attempt_at <= ?)";
  const bindings = onlyId ? [onlyId] : [dueAt];
  const rows = await db
    .prepare(
      `SELECT o.id AS outbox_id, o.lead_id AS outbox_lead_id,
              o.message_type, o.status AS outbox_status,
              o.attempts AS outbox_attempts, o.sent_at AS outbox_sent_at,
              o.telegram_message_id, o.last_error AS outbox_error, l.*
       FROM corporate_telegram_outbox o
       JOIN corporate_leads l ON l.id = o.lead_id
       WHERE ${where}
       ORDER BY CASE o.status WHEN 'pending' THEN 0 ELSE 1 END,
                o.created_at ASC
       LIMIT ?`,
    )
    .bind(...bindings, limit)
    .all();

  const items = [];
  let sent = 0;
  for (const row of rows.results ?? []) {
    const outbox = {
      id: row.outbox_id,
      leadId: row.outbox_lead_id,
      messageType: row.message_type,
      status: row.outbox_status,
      sentAt: row.outbox_sent_at || "",
      error: row.outbox_error || "",
    };

    if (outbox.status === "sent") {
      items.push({ ...outbox, alreadySent: true });
      continue;
    }

    const claimedAt = nowIso();
    const claim = await db
      .prepare(
        `UPDATE corporate_telegram_outbox
         SET status = 'sending', attempts = attempts + 1,
             claimed_at = ?, last_attempt_at = ?, next_attempt_at = '',
             updated_at = ?
         WHERE id = ? AND status IN ('pending', 'failed')`,
      )
      .bind(claimedAt, claimedAt, claimedAt, outbox.id)
      .run();
    if (!claim.meta?.changes) {
      items.push({
        ...outbox,
        status: "sending",
        error: "Pesan sedang dikirim oleh proses lain.",
      });
      continue;
    }

    const message = buildTelegramMessage(rowToLead(row));
    if (!message) {
      const error =
        "Telegram tidak dikirim: nama PIC atau nomor PIC belum lengkap.";
      await db
        .prepare(
          `UPDATE corporate_telegram_outbox
           SET status = 'needs_review', claimed_at = '', next_attempt_at = '',
               review_reason = 'invalid', last_attempt_at = ?, last_error = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso(), error, nowIso(), outbox.id)
        .run();
      items.push({ ...outbox, status: "needs_review", error });
      continue;
    }

    const result = await sendTelegram(env, settings, message);
    const finishedAt = nowIso();
    if (result.ok) {
      await db
        .prepare(
          `UPDATE corporate_telegram_outbox
           SET status = 'sent', sent_at = ?, telegram_message_id = ?,
               claimed_at = '', next_attempt_at = '', review_reason = '',
               last_error = '', updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          finishedAt,
          result.messageId || "",
          finishedAt,
          outbox.id,
        )
        .run();
      await updateJob(db, outbox.leadId, {
        telegram_sent_at: finishedAt,
      }).catch(() => undefined);
      sent += 1;
      items.push({
        ...outbox,
        status: "sent",
        sentAt: finishedAt,
        alreadySent: false,
        error: "",
      });
      continue;
    }

    // `failed` aman dicoba lagi dengan jeda eksponensial. `uncertain` terjadi
    // saat koneksi putus setelah request dikirim; jangan retry otomatis agar
    // tidak menghasilkan pesan ganda. Rekonsiliasi akan memindahkannya ke
    // needs_review setelah tenggat agar tidak menggantung selamanya.
    const attempts = Number(outbox.attempts || 0) + 1;
    const nextStatus = result.uncertain ? "uncertain" : "failed";
    const nextAttemptAt =
      nextStatus === "failed"
        ? new Date(Date.now() + retryDelayMs(attempts)).toISOString()
        : "";
    await db
      .prepare(
        `UPDATE corporate_telegram_outbox
         SET status = ?, claimed_at = '', next_attempt_at = ?,
             review_reason = '', last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextStatus,
        nextAttemptAt,
        result.error || "Telegram gagal.",
        finishedAt,
        outbox.id,
      )
      .run();
    items.push({
      ...outbox,
      status: nextStatus,
      nextAttemptAt,
      error: result.error || "Telegram gagal.",
    });
  }

  return { checked: (rows.results ?? []).length, sent, items };
}

/** Kunci nomor untuk membandingkan nomor PIC dengan nomor perusahaan. */
function phoneKey(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("62")) digits = `0${digits.slice(2)}`;
  return digits;
}

/**
 * Gate publish untuk Telegram, Prospek, dan audit data lama. Semua wajib:
 * nama PIC nyata, jabatan pengambil keputusan atau pimpinan IT/purchasing/
 * procurement, e-mail, nomor HP PIC terikat bukti satu halaman dan berbeda dari
 * nomor perusahaan, nomor perusahaan, serta koordinat entitas terverifikasi.
 * Status `verified` tetap dicatat sebagai mutu data dan tidak menggantikan
 * syarat-syarat di atas.
 */
export function leadReadyForPublish(lead = {}) {
  const rawRole = clean(lead.contactRole);
  const roleOk = Boolean(sanitizePicRole(rawRole)) && isPicRole(rawRole);
  const picPhoneBound = Boolean(
    validPicPhone(lead.phone) &&
      isMobilePhone(lead.phone) &&
      hasBoundPicPhoneEvidence(lead) &&
      picEvidenceMatchesLead(lead),
  );
  const entityPhoneOk = Boolean(
    clean(lead.entityPhone) && validPicPhone(lead.entityPhone),
  );
  return Boolean(
    sanitizePicName(lead.contactName) &&
      roleOk &&
      picPhoneBound &&
      companyEmailReady(lead) &&
      entityPhoneOk &&
      coordinateReadyForPublish(lead),
  );
}

/**
 * Format tetap tujuh baris. Lead wajib lolos gate publish; kolom opsional yang
 * belum tersedia diisi placeholder agar pesan tetap tujuh baris.
 */
export function buildTelegramMessage(lead) {
  if (!leadReadyForPublish(lead)) return "";
  const coordinate = resolveLeadCoordinates(lead);
  const mapsUrl = coordinate
    ? `https://www.google.com/maps?q=${coordinate.latitude.toFixed(6)},${coordinate.longitude.toFixed(6)}`
    : TELEGRAM_PLACEHOLDER;
  const location =
    clean(lead.coordinateAddress) ||
    coordinate?.coordinateAddress ||
    [clean(lead.area), clean(lead.city)].filter(Boolean).join(", ") ||
    TELEGRAM_PLACEHOLDER;
  const entity = categoryLabel(lead.category);
  // Urutan baris mengikuti bagan Publisher Agent 1: nama entitas, PIC, nomor,
  // e-mail, website, koordinat, lalu status kunjungan. Alamat entitas ikut
  // pada baris koordinat supaya jumlah baris tetap tujuh.
  const coordinateLine =
    location && mapsUrl !== TELEGRAM_PLACEHOLDER
      ? `${mapsUrl} — ${escapeHtml(location)}`
      : mapsUrl;
  const role = clean(lead.contactRole);
  // Nomor PIC adalah seluler yang bisa dihubungi langsung. Nomor entitas
  // (kantor/sekolah/hotel) ikut ditampilkan pada baris yang sama.
  const picKey = phoneKey(lead.phone);
  const entityKey = phoneKey(lead.entityPhone);
  const picBound = Boolean(
    hasBoundPicPhoneEvidence(lead) && picEvidenceMatchesLead(lead),
  );
  const picNumber = picBound ? formatPicPhones(lead.phone, 2) : "";
  const rawEntityNumber = clean(lead.entityPhone);
  // Nomor perusahaan yang sama dengan nomor PIC tidak perlu ditulis dua kali.
  // Data lama kadang menyimpan nomor PIC yang sama dengan akhiran lain;
  // awalan yang sama tetap dianggap duplikat.
  const rawEntityKey = phoneKey(rawEntityNumber);
  const sameEntityNumber = Boolean(
    rawEntityKey &&
      picKey &&
      (rawEntityKey === picKey ||
        rawEntityKey.startsWith(picKey) ||
        picKey.startsWith(rawEntityKey)),
  );
  const entityNumber = rawEntityNumber && !sameEntityNumber ? rawEntityNumber : "";
  const entityLabel = isMobilePhone(entityNumber)
    ? "HP perusahaan"
    : "Telp perusahaan";
  const phoneLabel = [picNumber, entityNumber ? `${entityLabel} ${entityNumber}` : ""]
    .filter(Boolean)
    .join(" / ");
  const emailAddress = clean(lead.email);
  const emailLabel = `${emailAddress}${picEmailReady(lead) ? "" : " (e-mail perusahaan)"}`;
  return [
    `Nama ${entity} : ${escapeHtml(clean(lead.name) || TELEGRAM_PLACEHOLDER)}`,
    `Nama PIC : ${escapeHtml(sanitizePicName(lead.contactName))}${
      role ? ` (${escapeHtml(role)})` : ""
    }`,
    `Nomor PIC : ${escapeHtml(phoneLabel)}`,
    `Alamat E-mail : ${escapeHtml(emailLabel)}`,
    `Alamat Website ${entity} : ${escapeHtml(clean(lead.website) || TELEGRAM_PLACEHOLDER)}`,
    `Titik Koordinat : ${coordinateLine}`,
    `Status : ${TELEGRAM_STATUS_LABEL}`,
  ].join("\n");
}

/**
 * Setelah kontak diperbaiki, pesan lama yang sebelumnya ditolak gate masih
 * berstatus needs_review. Evaluasi ulang hanya baris yang sekarang punya nama
 * PIC dan nomor valid; baris yang masih lemah dibiarkan agar tidak dikirim.
 */
async function requeueCorrectedTelegram(db, limit = TELEGRAM_REVIEW_BATCH_LIMIT) {
  // Pesan `uncertain` dikarantina agar tidak terkirim dua kali saat koneksi
  // putus. Bila satu jam sudah lewat dan pesan tetap tidak terkirim, pesan itu
  // dicoba lagi otomatis supaya robot tidak menunggu klik manual.
  const uncertainCutoff = new Date(
    Date.now() - 60 * 60 * 1000,
  ).toISOString();
  const rows = await db
    .prepare(
      `SELECT o.id AS outbox_id, l.*
       FROM corporate_telegram_outbox o
       JOIN corporate_leads l ON l.id = o.lead_id
       WHERE o.status = 'needs_review'
         AND (o.review_reason IN ('invalid', 'failed')
              OR (o.review_reason = 'uncertain' AND o.updated_at < ?))
       ORDER BY l.updated_at DESC, o.updated_at DESC
       LIMIT 100`,
    )
    .bind(uncertainCutoff)
    .all();
  let requeued = 0;
  for (const row of rows.results ?? []) {
    if (requeued >= limit) break;
    if (!buildTelegramMessage(rowToLead(row))) continue;
    const now = nowIso();
    const reset = await db
      .prepare(
        `UPDATE corporate_telegram_outbox
         SET status = 'pending', attempts = 0, claimed_at = '',
             next_attempt_at = '', last_attempt_at = '', review_reason = '',
             last_error = '', updated_at = ?
         WHERE id = ? AND status = 'needs_review'
           AND (review_reason IN ('invalid', 'failed')
                OR (review_reason = 'uncertain' AND updated_at < ?))`,
      )
      .bind(now, row.outbox_id, uncertainCutoff)
      .run();
    if (reset.meta?.changes) requeued += 1;
  }
  return requeued;
}

/**
 * Menjalankan antrean Publish tanpa riset. Stage publish hanya memeriksa gate,
 * menulis Prospek, dan mengirim Telegram, sehingga tidak perlu menunggu satu
 * tick penuh untuk tiap lead. Job yang gagal gate tetap dikembalikan ke
 * Klarifikasi oleh advanceJob seperti biasa.
 */
async function drainPublishQueue(db, env, settings, ownerId, limit, skipLeadIds = new Set()) {
  const result = {
    checked: 0,
    found: 0,
    published: 0,
    prospectAdded: 0,
    notified: 0,
    jobs: [],
  };
  if (!(limit > 0)) return result;
  const rows = await db
    .prepare(
      `${JOB_SELECT}
       WHERE j.stage IN ('publish', 'publish_telegram', 'publish_prospect')
         AND j.next_run_at <= ?
       ORDER BY j.updated_at ASC
       LIMIT ?`,
    )
    .bind(nowIso(), limit + skipLeadIds.size)
    .all();
  for (const row of rows.results ?? []) {
    if (result.checked >= limit) break;
    if (skipLeadIds.has(clean(row.lead_id))) continue;
    result.checked += 1;
    const job = await advanceJob(db, row, env, settings, ownerId);
    result.found += job.found ? 1 : 0;
    result.published += job.published;
    result.prospectAdded += job.prospectAdded;
    result.notified += job.notified;
    if (job.job) result.jobs.push(job.job);
  }
  return result;
}

/**
 * Pesan Telegram lama yang tertahan karena data lead belum lengkap dikirim
 * kembali ke Klarifikasi untuk riset ulang. Satu lead paling sering sekali per
 * 24 jam supaya robot tidak berputar pada lead yang memang tidak punya data.
 * Baris outbox tanpa lead induk dilewati karena tidak ada yang bisa diriset.
 */
async function repairStuckTelegramLeads(db, limit = 2) {
  const staleCutoff = new Date(
    Date.now() - 24 * 60 * 60 * 1000,
  ).toISOString();
  const rows = await db
    .prepare(
      `SELECT o.lead_id FROM corporate_telegram_outbox o
       JOIN corporate_leads l ON l.id = o.lead_id
       JOIN corporate_robot_jobs j ON j.lead_id = o.lead_id
       WHERE o.status = 'needs_review'
         AND o.review_reason IN ('invalid', 'uncertain')
         AND (o.last_attempt_at = '' OR o.last_attempt_at < ?)
         AND j.stage IN ('done', 'publish', 'publish_telegram', 'publish_prospect', 'paused')
       ORDER BY o.updated_at ASC
       LIMIT ?`,
    )
    .bind(staleCutoff, limit)
    .all();
  let requeued = 0;
  for (const row of rows.results ?? []) {
    const leadId = clean(row.lead_id);
    if (!leadId) continue;
    const now = nowIso();
    const reset = await db
      .prepare(
        `UPDATE corporate_robot_jobs
         SET stage = 'clarification', status = 'needs_validation', attempts = 0,
             next_run_at = ?, updated_at = ?,
             last_error = 'Pesan Telegram lama belum lengkap; data lead diriset ulang.'
         WHERE lead_id = ?`,
      )
      .bind(now, now, leadId)
      .run();
    if (!reset.meta?.changes) continue;
    await db
      .prepare(
        "UPDATE corporate_telegram_outbox SET last_attempt_at = ?, updated_at = ? WHERE lead_id = ?",
      )
      .bind(now, now, leadId)
      .run();
    requeued += 1;
  }
  return { requeued };
}

function wibDateLabel(date) {
  try {
    return new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

/**
 * Laporan harian Tim Publisher. Dikirim sekali per 24 jam ke chat Telegram yang
 * sudah dipakai Kurir Telegram, jadi pemilik tidak perlu membuka aplikasi untuk
 * melihat hasil kerja robot.
 */
export async function maybeSendDailyPublisherReport(db, env, settings, options = {}) {
  const config = telegramConfig(env, settings);
  if (!config.configured) {
    return { sent: false, reason: "Telegram belum dikonfigurasi." };
  }
  const force = Boolean(options?.force);
  if (!force) {
    const last = await readMeta(db, DAILY_REPORT_KEY).catch(() => "");
    if (last) {
      const age = Date.now() - Date.parse(last);
      if (Number.isFinite(age) && age >= 0 && age < DAILY_REPORT_INTERVAL_MS) {
        return { sent: false, reason: "Laporan berikutnya belum jatuh tempo." };
      }
    }
  }
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const [sentDay, sentTotal, publishDay, publishTotal, queues, outboxStates] =
    await Promise.all([
      db
        .prepare(
          "SELECT COUNT(*) AS total FROM corporate_telegram_outbox WHERE status = 'sent' AND sent_at >= ?",
        )
        .bind(cutoff)
        .first(),
      db
        .prepare("SELECT COUNT(*) AS total FROM corporate_telegram_outbox WHERE status = 'sent'")
        .first(),
      db
        .prepare(
          "SELECT COUNT(*) AS total FROM corporate_robot_jobs WHERE published_at <> '' AND published_at >= ?",
        )
        .bind(cutoff)
        .first(),
      db
        .prepare("SELECT COUNT(*) AS total FROM corporate_robot_jobs WHERE stage = 'done'")
        .first(),
      db
        .prepare(
          `SELECT
             SUM(CASE WHEN stage IN ('publish', 'publish_telegram', 'publish_prospect') THEN 1 ELSE 0 END) AS publish,
             SUM(CASE WHEN stage IN ('clarification', 'paused') THEN 1 ELSE 0 END) AS clarification,
             SUM(CASE WHEN stage = 'finding' THEN 1 ELSE 0 END) AS finding
           FROM corporate_robot_jobs`,
        )
        .first(),
      db
        .prepare(
          "SELECT status, COUNT(*) AS total FROM corporate_telegram_outbox GROUP BY status",
        )
        .all(),
    ]);
  let pending = 0;
  let needsReview = 0;
  for (const row of outboxStates.results ?? []) {
    if (row.status === "pending" || row.status === "failed") {
      pending += Number(row.total || 0);
    } else if (row.status === "needs_review") {
      needsReview += Number(row.total || 0);
    }
  }
  let robotProspects = 0;
  if (settings?.owner_id) {
    const state = await db
      .prepare("SELECT payload FROM app_state WHERE user_id = ?")
      .bind(settings.owner_id)
      .first()
      .catch(() => null);
    try {
      const data = JSON.parse(state?.payload || "null");
      const list = Array.isArray(data?.companies) ? data.companies : [];
      robotProspects = list.filter((item) => clean(item?.sourceLeadId)).length;
    } catch {
      robotProspects = 0;
    }
  }
  // Ringkasan LLM (Tim Publish) atas pekerjaan Tim Finding dan Tim Klarifikasi.
  // Opsional: bila kunci LLM tidak diset, laporan tetap dikirim tanpa ringkasan.
  let llmSummary = "";
  if (robotLlmConfigured(env)) {
    let recentNames = "";
    try {
      const recent = await db
        .prepare(
          `SELECT l.name, l.city, j.need_label
           FROM corporate_robot_jobs j
           JOIN corporate_leads l ON l.id = j.lead_id
           WHERE j.published_at <> '' AND j.published_at >= ?
           ORDER BY j.published_at DESC
           LIMIT 8`,
        )
        .bind(cutoff)
        .all();
      recentNames = (recent.results ?? [])
        .map((row) => `${clean(row.name)} (${clean(row.city)})${row.need_label ? ` — ${clean(row.need_label)}` : ""}`)
        .join("; ");
    } catch {
      recentNames = "";
    }
    const llm = await askRobotLLM(env, {
      system:
        "Anda adalah AI Leader atas Tim Finding, Klarifikasi, dan Publish robot ISP ASNET. Buat ringkasan singkat 2-3 kalimat dalam Bahasa Indonesia tentang pekerjaan 24 jam terakhir berdasarkan data yang diberikan. Jangan mengarang data; bila belum ada lead terbit, katakan demikian.",
      user: [
        `Telegram terkirim 24 jam: ${Number(sentDay?.total || 0)}.`,
        `Prospek baru 24 jam: ${Number(publishDay?.total || 0)}.`,
        `Antrean Publish: ${Number(queues?.publish || 0)}; Klarifikasi: ${Number(queues?.clarification || 0)}; Finding: ${Number(queues?.finding || 0)}.`,
        `Pesan menunggu kirim: ${pending}; perlu ditinjau: ${needsReview}.`,
        `Total Prospek robot: ${robotProspects}; total selesai publish: ${Number(publishTotal?.total || 0)}.`,
        `Lead terbit terbaru: ${recentNames || "belum ada"}.`,
      ].join(" "),
      maxTokens: 240,
    });
    if (llm.ok) llmSummary = llm.text;
  }

  const lines = [
    "Laporan Harian Tim Publisher",
    `Tanggal : ${wibDateLabel(new Date())} (WIB)`,
    `Terkirim ke Telegram 24 jam : ${Number(sentDay?.total || 0)}`,
    `Ditulis ke Prospek 24 jam : ${Number(publishDay?.total || 0)}`,
    `Antrean Publish : ${Number(queues?.publish || 0)}`,
    `Klarifikasi & Validasi : ${Number(queues?.clarification || 0)}`,
    `Antrean Finding : ${Number(queues?.finding || 0)}`,
    `Pesan menunggu kirim : ${pending}`,
    `Pesan perlu ditinjau : ${needsReview}`,
    `Total terkirim : ${Number(sentTotal?.total || 0)}`,
    `Total Prospek robot : ${robotProspects}`,
    `Total selesai publish : ${Number(publishTotal?.total || 0)}`,
  ];
  if (llmSummary) {
    lines.push("", `Ringkasan AI Leader: ${llmSummary}`);
  }
  lines.push("Robot berjalan otomatis 24 jam. Laporan berikutnya besok.");
  const sent = await sendTelegram(env, settings, lines.join("\n"), {
    parseMode: "plain",
  });
  if (!sent.ok) {
    return { sent: false, reason: sent.error || "Laporan belum terkirim." };
  }
  await writeMeta(db, DAILY_REPORT_KEY, nowIso()).catch(() => undefined);
  return { sent: true, at: nowIso() };
}

async function notifyPending(db, env, settings, limit = 2) {
  await reconcileTelegramOutbox(db);
  const config = telegramConfig(env, settings);
  if (!config.configured) return { checked: 0, sent: 0 };
  await seedTelegramOutbox(db);
  await requeueCorrectedTelegram(db).catch((error) => {
    console.error(
      "corporate_robot_telegram_requeue_error",
      error instanceof Error ? error.message : "unknown error",
    );
  });
  const result = await flushTelegramOutbox(db, env, settings, limit);
  return { checked: result.checked, sent: result.sent };
}

/**
 * Kirim ulang eksplisit untuk pesan yang sudah berhenti otomatis. Pesan
 * `uncertain` sengaja tidak termasuk: retry otomatis dapat menggandakan pesan
 * yang mungkin sudah diterima Telegram. Setelah dikarantina sebagai
 * `needs_review`, pengguna dapat memilih untuk mencoba lagi lewat aksi ini.
 */
export async function retryStuckTelegram(db, env, ownerId = "", options = {}) {
  const includeUncertain = Boolean(options?.includeUncertain);
  const leadIds = new Set(
    (Array.isArray(options?.leadIds) ? options.leadIds : [])
      .map((id) => clean(String(id || "")))
      .filter(Boolean),
  );
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  let settings = await getSettings(db, ownerId);
  if (!settings) settings = await ensureCronOwner(db);
  if (!telegramConfig(env, settings).configured) {
    return {
      ok: false,
      requeued: 0,
      sent: 0,
      message: "Telegram belum dikonfigurasi.",
      health: await readTelegramOutboxHealth(db),
    };
  }

  const rows = await db
    .prepare(
      `SELECT o.id AS outbox_id, l.*
       FROM corporate_telegram_outbox o
       JOIN corporate_leads l ON l.id = o.lead_id
       WHERE o.status = 'failed'
          OR (o.status = 'needs_review' AND (
            o.review_reason IN ('failed', 'invalid', '')
            OR (? = 1 AND o.review_reason = 'uncertain')
          ))
       ORDER BY l.updated_at DESC, o.created_at ASC
       LIMIT ?`,
    )
    .bind(includeUncertain ? 1 : 0, TELEGRAM_REVIEW_BATCH_LIMIT * 10)
    .all();
  let requeued = 0;
  let sent = 0;
  for (const row of rows.results ?? []) {
    if (requeued >= TELEGRAM_REVIEW_BATCH_LIMIT) break;
    if (leadIds.size > 0 && !leadIds.has(clean(row.id))) continue;
    // Jangan reset baris yang masih tidak lolos gate; biarkan needs_review
    // sampai kontaknya diperbaiki.
    if (!buildTelegramMessage(rowToLead(row))) continue;
    const now = nowIso();
    const reset = await db
      .prepare(
        `UPDATE corporate_telegram_outbox
         SET status = 'pending', attempts = 0, claimed_at = '',
             next_attempt_at = '', last_attempt_at = '', review_reason = '',
             last_error = '', updated_at = ?
         WHERE id = ? AND (status = 'failed'
           OR (status = 'needs_review' AND (
             review_reason IN ('failed', 'invalid', '')
             OR (? = 1 AND review_reason = 'uncertain')
           )))`,
      )
      .bind(now, row.outbox_id, includeUncertain ? 1 : 0)
      .run();
    if (!reset.meta?.changes) continue;
    requeued += 1;
    const flushed = await flushTelegramOutbox(db, env, settings, 1, row.outbox_id);
    if (flushed.items[0]?.status === "sent") sent += 1;
  }

  return {
    ok: true,
    requeued,
    sent,
    message:
      requeued > 0
        ? `${requeued} pesan dicoba ulang; ${sent} terkirim.`
        : "Tidak ada pesan macet yang bisa dikirim ulang.",
    health: await readTelegramOutboxHealth(db),
  };
}

function normalizeCompanyName(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(pt|cv|tbk|persero|ud|pd)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isRobotCompanyRecord(company) {
  return (
    Boolean(clean(company?.sourceLeadId)) ||
    /robot ai|corporate engine/i.test(clean(company?.source))
  );
}

function isRobotProspectCompany(company) {
  return (
    Boolean(clean(company?.sourceLeadId)) ||
    /robot ai|^corporate engine$/i.test(clean(company?.source))
  );
}

// Kolom yang benar-benar dipakai gate audit. Dipakai dua query: job terkirim
// dan padanan murah dari outbox yang stempelnya gagal tersalin.
// Semua kolom yang dibaca rowToLead harus ikut dipilih. Sebelum ini kolom
// e-mail, peran PIC, dan bukti tidak terbaca, sehingga setiap lead yang sudah
// terkirim selalu dianggap gagal gate dan tidak pernah kembali ke Prospek.
const AUDIT_SENT_SELECT = `
  SELECT l.id AS lead_id, l.name, l.city, l.area, l.category, l.email, l.phone,
         l.entity_phone,
         l.website, l.contact_name, l.contact_role, l.contact_url, l.contact_source,
         l.latitude, l.longitude, l.coordinate_address, l.coordinate_source,
         l.validation_status, l.validation_evidence, l.validated_at, l.ai_confidence,
         l.screening_status, l.screening_evidence, l.screening_checked_at,
         l.screening_reviewed_at, l.screening_reviewed_by,
         j.stage AS job_stage, j.attempts AS job_attempts,
         j.last_error AS job_last_error
  FROM corporate_robot_jobs j
  JOIN corporate_leads l ON l.id = j.lead_id`;

async function readProspectCompanies(db, ownerId) {
  const row = await db
    .prepare("SELECT payload FROM app_state WHERE user_id = ?")
    .bind(ownerId)
    .first();
  if (!row?.payload) return null;
  try {
    const data = JSON.parse(row.payload);
    return Array.isArray(data?.companies) ? data.companies : null;
  } catch {
    return null;
  }
}

/** Kunci prospek yang dihapus pengguna: id lead dan nama yang dinormalisasi. */
async function readDeletedProspectKeys(db, ownerId) {
  const keys = { leadIds: new Set(), names: new Set() };
  if (!ownerId) return keys;
  const row = await db
    .prepare("SELECT payload FROM app_state WHERE user_id = ?")
    .bind(ownerId)
    .first();
  if (!row?.payload) return keys;
  try {
    const data = JSON.parse(row.payload);
    const list = Array.isArray(data?.deletedProspects) ? data.deletedProspects : [];
    for (const item of list) {
      const leadId = clean(item?.leadId);
      if (leadId) keys.leadIds.add(leadId);
      const name = normalizeCompanyName(item?.name || "");
      if (name) keys.names.add(name);
    }
  } catch {
    // Abaikan data rusak; blacklist kosong lebih aman daripada memblokir semua.
  }
  return keys;
}

function isDeletedProspect(keys, lead) {
  const leadId = clean(lead?.id || lead?.lead_id);
  if (leadId && keys.leadIds.has(leadId)) return true;
  const name = normalizeCompanyName(lead?.name || "");
  if (name && keys.names.has(name)) return true;
  return false;
}

/**
 * Audit read-only: bandingkan pesan Telegram yang sudah terkirim dengan
 * Prospek yang benar-benar tersimpan. Hasilnya juga dipakai untuk menjelaskan
 * alasan lead yang tidak bisa ditambahkan.
 */
export async function auditTelegramProspects(db, ownerId, preloadedCompanies) {
  if (!ownerId) {
    return {
      telegramSent: 0,
      inProspect: 0,
      queued: 0,
      eligible: 0,
      notEligible: 0,
      eligibleLeadIds: [],
      reasons: [{ name: "", reason: "Pemilik robot belum ditentukan." }],
    };
  }
  // Query lama memakai LEFT JOIN outbox + `OR o.status = 'sent'`. Syarat OR itu
  // memaksa satu pemindaian penuh tabel outbox di setiap audit dan tidak bisa
  // memakai indeks; itulah penyebab utama kuota baca D1 habis. Sekarang jalur
  // utamanya hanya memindai job yang benar-benar terkirim.
  const sent = [
    ...((
      await db
        .prepare(`${AUDIT_SENT_SELECT} WHERE j.telegram_sent_at <> '' ORDER BY l.name ASC`)
        .all()
    ).results ?? []),
  ];
  // Padanan murah: pesan tercatat terkirim di outbox tetapi stempel waktunya
  // gagal tersalin ke job. Query ini memakai indeks status outbox dan hanya
  // menyentuh baris yang stempelnya masih kosong.
  const orphans = (
    await db
      .prepare(
        `SELECT o.lead_id FROM corporate_telegram_outbox o
         JOIN corporate_robot_jobs j ON j.lead_id = o.lead_id
         WHERE o.message_type = ? AND o.status = 'sent' AND j.telegram_sent_at = ''
         LIMIT 50`,
      )
      .bind(TELEGRAM_MESSAGE_TYPE)
      .all()
  ).results ?? [];
  const orphanIds = orphans.map((row) => clean(row.lead_id)).filter(Boolean);
  if (orphanIds.length > 0) {
    const extra = await db
      .prepare(
        `${AUDIT_SENT_SELECT} WHERE j.lead_id IN (${orphanIds.map(() => "?").join(", ")})`,
      )
      .bind(...orphanIds)
      .all();
    sent.push(...(extra.results ?? []));
  }
  const companies =
    preloadedCompanies === undefined
      ? await readProspectCompanies(db, ownerId)
      : preloadedCompanies;
  const deletedKeys = await readDeletedProspectKeys(db, ownerId);
  if (!companies) {
    return {
      telegramSent: sent.length,
      inProspect: 0,
      missingInProspect: sent.length,
      missingInTelegram: 0,
      queued: 0,
      eligible: 0,
      notEligible: sent.length,
      eligibleLeadIds: [],
      reasons: sent.map((row) => ({
        leadId: clean(row.lead_id),
        name: clean(row.name) || "Tanpa nama",
        reason: "Data Prospek pemilik robot tidak tersedia atau tidak dapat dibaca.",
      })),
    };
  }
  const bySource = new Map(
    companies.map((company) => [clean(company.sourceLeadId), company]),
  );
  const byName = new Map(
    companies.map((company) => [normalizeCompanyName(company.name), company]),
  );
  const reasons = [];
  const eligibleLeadIds = [];
  let inProspect = 0;
  let queued = 0;
  for (const row of sent) {
    const leadId = clean(row.lead_id);
    const name = clean(row.name);
    if (isDeletedProspect(deletedKeys, auditRowToLead(row))) continue;
    const matched =
      (leadId && bySource.get(leadId)) ||
      (name && byName.get(normalizeCompanyName(name)));
    if (matched) {
      inProspect += 1;
      continue;
    }
    let reason = "";
    if (!row.job_stage) reason = "Job robot tidak ditemukan.";
    else if (!name) reason = "Nama perusahaan kosong.";
    else if (!sanitizePicName(row.contact_name)) reason = "Nama PIC kosong.";
    else if (!validPicPhone(row.phone)) {
      reason = "Nomor PIC kosong atau tidak valid.";
    } else if (!coordinateReadyForPublish(auditRowToLead(row))) {
      reason = "Koordinat entitas belum tepat atau belum dikonfirmasi.";
    } else if (row.job_stage === "publish_prospect") {
      queued += 1;
      continue;
    } else if (!leadReadyForPublish(auditRowToLead(row))) {
      // Rekonsiliasi hanya boleh mengantrekan ulang lead yang benar-benar lolos
      // gate Publish. Dulu syarat audit lebih longgar daripada gate, sehingga
      // lead ditarik kembali ke publish_prospect setiap tick, gagal gate, lalu
      // dikembalikan ke Klarifikasi tanpa pernah sempat diriset ulang.
      reason =
        "Klarifikasi belum menyatakan PIC, e-mail PIC, bukti nomor PIC, dan koordinat entitas valid.";
    } else if (
      row.job_stage === "paused" &&
      Number(row.job_attempts) >= 3 &&
      /prospek|data akun|terlalu besar|batas jumlah|berubah saat robot/i.test(
        clean(row.job_last_error),
      )
    ) {
      reason = clean(row.job_last_error) || "Robot berhenti setelah 3 percobaan.";
    }
    if (reason) {
      reasons.push({ leadId, name: name || "Tanpa nama", reason });
    } else {
      eligibleLeadIds.push(leadId);
    }
  }
  // Arah sebaliknya: record Prospek hasil robot yang belum punya pesan
  // Telegram. Dihitung dari daftar Prospek yang sudah dimuat, jadi tidak ada
  // pembacaan D1 tambahan. Dipakai untuk memastikan kedua agen Publish
  // menerbitkan himpunan yang sama.
  const sentIds = new Set(sent.map((row) => clean(row.lead_id)).filter(Boolean));
  let missingInTelegram = 0;
  for (const company of companies) {
    const leadId = clean(company?.sourceLeadId);
    if (leadId && !sentIds.has(leadId)) missingInTelegram += 1;
  }
  return {
    telegramSent: sent.length,
    inProspect,
    missingInProspect: Math.max(0, sent.length - inProspect),
    missingInTelegram,
    queued,
    eligible: eligibleLeadIds.length,
    notEligible: reasons.length,
    eligibleLeadIds,
    reasons,
  };
}

/**
 * Audit arah sebaliknya: Prospek robot yang tidak punya catatan Telegram
 * terkirim. Hasilnya membedakan data lama, antrean yang belum selesai, dan
 * Prospek yang ditulis tanpa catatan pengiriman.
 */
export async function auditProspectTelegramHistory(db, ownerId, preloadedCompanies) {
  if (!ownerId) return null;
  const companies =
    preloadedCompanies === undefined
      ? await readProspectCompanies(db, ownerId)
      : preloadedCompanies;
  if (!companies) return null;
  const robotCompanies = companies.filter(isRobotProspectCompany);
  const sourceIds = [
    ...new Set(robotCompanies.map((company) => clean(company.sourceLeadId)).filter(Boolean)),
  ];
  const leadMap = new Map();
  const jobMap = new Map();
  if (sourceIds.length > 0) {
    const placeholders = sourceIds.map(() => "?").join(", ");
    const [leadRows, jobRows] = await Promise.all([
      db
        .prepare(`SELECT id, name FROM corporate_leads WHERE id IN (${placeholders})`)
        .bind(...sourceIds)
        .all(),
      db
        .prepare(
          `SELECT j.lead_id, j.stage, j.status, j.telegram_sent_at, j.published_at,
                  o.status AS outbox_status, o.sent_at AS outbox_sent_at,
                  o.review_reason AS outbox_review_reason,
                  o.last_error AS outbox_last_error
           FROM corporate_robot_jobs j
           LEFT JOIN corporate_telegram_outbox o
             ON o.lead_id = j.lead_id AND o.message_type = ?
           WHERE j.lead_id IN (${placeholders})`,
        )
        .bind(TELEGRAM_MESSAGE_TYPE, ...sourceIds)
        .all(),
    ]);
    for (const row of leadRows.results ?? []) leadMap.set(clean(row.id), row);
    for (const row of jobRows.results ?? []) jobMap.set(clean(row.lead_id), row);
  }

  const categories = {
    "tanpa-source": 0,
    "lead-hilang": 0,
    "job-hilang": 0,
    "antrean-telegram": 0,
    "perlu-ditinjau": 0,
    "tanpa-catatan": 0,
    "belum-terkirim": 0,
  };
  const items = [];
  let withTelegram = 0;
  for (const company of robotCompanies) {
    const sourceLeadId = clean(company.sourceLeadId);
    const lead = sourceLeadId ? leadMap.get(sourceLeadId) : null;
    const job = sourceLeadId ? jobMap.get(sourceLeadId) : null;
    const outboxStatus = clean(job?.outbox_status);
    const outboxReviewReason = clean(job?.outbox_review_reason);
    const hasTelegram = Boolean(clean(job?.telegram_sent_at) || outboxStatus === "sent");
    if (hasTelegram) {
      withTelegram += 1;
      continue;
    }
    let category = "belum-terkirim";
    let reason = "Job robot belum mencapai tahap pengiriman Telegram.";
    if (!sourceLeadId) {
      category = "tanpa-source";
      reason = "Prospek robot tidak menyimpan sourceLeadId, sehingga tidak bisa dicocokkan dengan riwayat Telegram.";
    } else if (!lead) {
      category = "lead-hilang";
      reason = "Lead sumber tidak ditemukan; kemungkinan Prospek lama atau lead sudah dihapus.";
    } else if (!job) {
      category = "job-hilang";
      reason = "Job robot tidak ditemukan; kemungkinan Prospek lama atau dibuat di luar antrean robot.";
    } else if (["pending", "sending", "failed", "uncertain"].includes(outboxStatus)) {
      category = "antrean-telegram";
      reason = `Antrean Telegram masih berstatus ${outboxStatus}; pesan belum tercatat terkirim.`;
    } else if (!outboxStatus) {
      category = "tanpa-catatan";
      reason = "Job robot ada, tetapi tidak ada catatan outbox Telegram.";
    } else if (["done", "publish_prospect", "publish"].includes(clean(job.stage))) {
      if (outboxStatus) {
        category = "perlu-ditinjau";
        reason = `Antrean Telegram berstatus ${outboxStatus}; hasil pengiriman belum dapat dipastikan.`;
      } else {
        category = "tanpa-catatan";
        reason = "Job atau Prospek sudah selesai, tetapi tidak ada catatan Telegram terkirim.";
      }
    }
    categories[category] += 1;
    items.push({
      name: clean(company.name),
      sourceLeadId,
      leadName: clean(lead?.name),
      stage: clean(job?.stage),
      outboxStatus,
      outboxReviewReason,
      outboxError: clean(job?.outbox_last_error),
      category,
      reason,
    });
  }
  return {
    totalProspects: companies.length,
    robotCompanies: robotCompanies.length,
    manualCompanies: companies.length - robotCompanies.length,
    withTelegram,
    withoutTelegram: items.length,
    categories,
    items,
  };
}

/**
 * Kembalikan record Prospek untuk job yang sudah `done`. Record ini pernah
 * ditulis Publish Agent 2, lalu dibuang oleh aturan lama di browser yang
 * menghapus Prospek robot berstatus partial. Fungsi ini tidak menerbitkan
 * lead baru; ia hanya menyusun ulang record dari lead yang sudah terbit dan
 * datanya masih lengkap.
 */
export async function restorePublishedProspects(db, ownerId, limit = 5) {
  if (!ownerId) return { checked: 0, restored: 0, skipped: 0 };
  await ensureRobotSchema(db);
  const size = Math.max(1, Math.min(25, Number(limit) || 5));
  let rows = [];
  try {
    rows =
      (
        await db
          .prepare(
            `${AUDIT_SENT_SELECT}
             WHERE j.stage = 'done'
             ORDER BY COALESCE(j.published_at, '') ASC`,
          )
          .all()
      ).results ?? [];
  } catch (error) {
    return {
      checked: 0,
      restored: 0,
      skipped: 0,
      error: error instanceof Error ? error.message : "unknown error",
    };
  }
  const companies = (await readProspectCompanies(db, ownerId)) ?? [];
  const deletedKeys = await readDeletedProspectKeys(db, ownerId);
  const present = new Set(
    companies.map((company) => clean(company?.sourceLeadId)).filter(Boolean),
  );
  let checked = 0;
  let restored = 0;
  let skipped = 0;
  for (const row of rows) {
    if (restored >= size) break;
    const lead = auditRowToLead(row);
    const leadId = clean(lead.id);
    if (!leadId) continue;
    if (isDeletedProspect(deletedKeys, lead)) continue;
    checked += 1;
    if (present.has(leadId)) continue;
    const result = await enqueuePublish(() =>
      publishLeadToProspect(db, ownerId, lead, { restore: true }),
    );
    if (result.added || result.updated) {
      restored += 1;
      present.add(leadId);
    } else {
      skipped += 1;
    }
  }
  return { checked, restored, skipped, rows: rows.length, error: "" };
}

/** Baris audit memakai alias `lead_id`; rowToLead membaca kolom `id`. */
function auditRowToLead(row) {
  return rowToLead({ ...row, id: row.lead_id || row.id });
}

const PROSPECT_AUDIT_META_KEY = "robot_prospect_audit";

function prospectAuditMetaKey(ownerId) {
  return `${PROSPECT_AUDIT_META_KEY}:${ownerId}`;
}

/**
 * Kedua audit membaca payload Prospek yang sama. Payload dibaca sekali lalu
 * dipakai bersama, jadi satu penyegaran tidak membaca app_state dua kali.
 */
async function auditProspectState(db, ownerId) {
  const companies = await readProspectCompanies(db, ownerId);
  return {
    prospectSync: await auditTelegramProspects(db, ownerId, companies),
    prospectHistory: await auditProspectTelegramHistory(db, ownerId, companies),
  };
}

/** Simpan kedua ringkasan audit agar polling status tidak memindai ulang. */
async function cacheProspectState(db, ownerId, state) {
  if (!ownerId) return;
  const { eligibleLeadIds: _ignored, ...summary } = state.prospectSync || {};
  await writeMeta(
    db,
    prospectAuditMetaKey(ownerId),
    JSON.stringify({
      prospectSync: { ...summary, cachedAt: nowIso() },
      prospectHistory: state.prospectHistory || null,
    }),
  ).catch(() => undefined);
}

async function readCachedProspectState(db, ownerId) {
  if (!ownerId) return null;
  try {
    const raw = await readMeta(db, prospectAuditMetaKey(ownerId));
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Kosongkan ringkasan segera setelah Prospek berubah. Penulisan Prospek jarang,
 * jadi satu penyegaran di sini lebih murah daripada panel yang menampilkan
 * angka lama sampai 30 menit.
 */
async function invalidateProspectState(db, ownerId) {
  if (!ownerId) return;
  await writeMeta(db, prospectAuditMetaKey(ownerId), "").catch(() => undefined);
}

/**
 * Rekonsiliasi cukup sekali tiap 30 menit. Penanda waktunya memakai tabel
 * corporate_meta yang sudah ada, bukan tabel baru.
 */
export async function reconcileDue(db, ownerId, now = new Date()) {
  const key = `robot_reconcile_at:${ownerId}`;
  let last = "";
  try {
    last = await readMeta(db, key);
  } catch {
    // Tanpa tabel meta, rekonsiliasi tetap dijalankan seperti biasa.
    return true;
  }
  const previous = Date.parse(clean(last));
  if (Number.isFinite(previous) && now.getTime() - previous < RECONCILE_MIN_INTERVAL_MS) {
    return false;
  }
  await writeMeta(db, key, now.toISOString()).catch(() => undefined);
  return true;
}

/** Requeue lead terkirim yang memenuhi syarat tetapi belum ada di Prospek. */
export async function reconcileTelegramProspects(db, ownerId, options = {}) {
  if (options.throttle && !(await reconcileDue(db, ownerId))) {
    return { skipped: true, eligibleLeadIds: [], requeued: 0 };
  }
  const state = await auditProspectState(db, ownerId);
  await cacheProspectState(db, ownerId, state);
  const audit = state.prospectSync;
  if (audit.eligibleLeadIds.length === 0) return { ...audit, requeued: 0 };
  const now = nowIso();
  let requeued = 0;
  for (const leadId of audit.eligibleLeadIds) {
    const result = await db
      .prepare(
        `UPDATE corporate_robot_jobs
         SET stage = 'publish_prospect', status = 'ready_to_publish',
             attempts = 0, published_at = '', next_run_at = ?, last_error = '',
             updated_at = ?
         WHERE lead_id = ?`,
      )
      .bind(now, now, leadId)
      .run();
    if (result.meta?.changes) requeued += 1;
  }
  return { ...audit, requeued };
}

/**
 * Menambahkan lead yang sudah dikirim Kurir Telegram ke data Prospek milik
 * pemilik robot. Ini dilakukan server-side agar hasil robot langsung tersedia
 * di aplikasi.
 */
export async function publishLeadToProspect(db, ownerId, lead, options = {}) {
  if (!ownerId) return { added: false, reason: "Pemilik robot belum ditentukan." };
  const deletedKeys = await readDeletedProspectKeys(db, ownerId);
  if (isDeletedProspect(deletedKeys, lead)) {
    return { added: false, reason: "Prospek dihapus oleh pengguna." };
  }
  // `restore` hanya dipakai untuk menyusun ulang record yang sudah pernah
  // diterbitkan Publish Agent 2 lalu hilang. Gate identitas tetap berlaku
  // untuk semua lead baru.
  if (options.restore) {
    if (!sanitizePicName(lead.contactName) || !validPicPhone(lead.phone)) {
      return { added: false, reason: "Nama PIC atau nomor PIC tidak tersedia." };
    }
  } else if (!leadReadyForPublish(lead)) {
    return {
      added: false,
      reason:
        "Klarifikasi belum menyatakan nama PIC, nomor PIC, e-mail PIC, dan koordinat entitas valid.",
    };
  }
  const latitude = Number(lead.latitude);
  const longitude = Number(lead.longitude);
  await ensureRobotSchema(db);
  const row = await db
    .prepare("SELECT payload, revision FROM app_state WHERE user_id = ?")
    .bind(ownerId)
    .first();

  let data;
  let revision = 0;
  if (row) {
    revision = Number(row.revision || 0);
    try {
      data = JSON.parse(row.payload);
    } catch {
      return { added: false, reason: "Data akun tidak dapat dibaca." };
    }
  } else {
    data = {
      companies: [],
      quotes: [],
      locations: ["Jakarta"],
      profile: { username: "", phone: "", email: "" },
    };
  }
  if (!data || !Array.isArray(data.companies)) {
    return { added: false, reason: "Struktur Prospek tidak dikenali." };
  }
  if (data.companies.length > 4900) {
    return { added: false, reason: "Batas jumlah prospek tercapai." };
  }

  const existing =
    data.companies.find((company) => company?.sourceLeadId === lead.id) ||
    data.companies.find(
      (company) =>
        isRobotCompanyRecord(company) &&
        normalizeCompanyName(company?.name) === normalizeCompanyName(lead.name),
    );
  const prior = existing || {};
  const now = nowIso();
  const location =
    [clean(lead.area), clean(lead.city)].filter(Boolean).join(", ") ||
    clean(prior.location) ||
    data.locations?.[0] ||
    "Jakarta";
  // Koreksi manusia atau pusat elemen OSM yang sudah tersimpan tidak boleh
  // ditimpa koordinat lama dari lead robot. Lazuardi sempat kembali ke titik
  // jalan karena publish ulang membawa koordinat Panel AI yang lama.
  const lockPriorCoordinate = Boolean(
    existing &&
      coordinateReadyForPublish(prior) &&
      (/^Dikonfirmasi manual\b/i.test(clean(prior.coordinateSource)) ||
        /^OpenStreetMap (?:node|way|relation)\b/i.test(clean(prior.coordinateSource))),
  );
  const coordinateFields = lockPriorCoordinate
    ? {
        latitude: Number(prior.latitude),
        longitude: Number(prior.longitude),
        coordinateAddress: clean(prior.coordinateAddress),
        coordinateSource: clean(prior.coordinateSource),
      }
    : {
        latitude:
          Number.isFinite(latitude) && latitude !== 0
            ? latitude
            : Number(prior.latitude || 0),
        longitude:
          Number.isFinite(longitude) && longitude !== 0
            ? longitude
            : Number(prior.longitude || 0),
        coordinateAddress:
          clean(lead.coordinateAddress) || clean(prior.coordinateAddress),
        coordinateSource:
          clean(lead.coordinateSource) || clean(prior.coordinateSource),
      };
  const robotFields = {
    name: clean(lead.name),
    location,
    email: clean(lead.email) || clean(prior.email),
    picPhone: [formatPicPhones(lead.phone, 2), clean(lead.entityPhone)]
      .filter(Boolean)
      .filter((value, index, list) => list.indexOf(value) === index)
      .join(" / "),
    website: clean(lead.website) || clean(prior.website),
    contactName: sanitizePicName(lead.contactName),
    contactRole: clean(lead.contactRole) || clean(prior.contactRole),
    contactSource: clean(lead.contactSource) || clean(prior.contactSource),
    ...coordinateFields,
    // Status terbaru dari Klarifikasi selalu menang. Jangan mempertahankan
    // `verified` lama bila riset ulang menyatakan partial, karena itu membuat
    // lead yang sudah tidak valid tetap tampil seolah tervalidasi.
    validationStatus:
      clean(lead.validationStatus) || clean(prior.validationStatus) || "partial",
    validationEvidence:
      Array.isArray(lead.validationEvidence) && lead.validationEvidence.length
        ? lead.validationEvidence
        : Array.isArray(prior.validationEvidence)
          ? prior.validationEvidence
          : [],
    validatedAt: lead.validatedAt || clean(prior.validatedAt) || now,
    aiConfidence: Number(lead.aiConfidence || prior.aiConfidence || 0),
    // Simpan hasil screening bersama record Prospek. Tanpa ini, audit ulang
    // terhadap record hasil Publish selalu gagal gate screening karena
    // statusnya tidak pernah ikut tersimpan, bukan karena lead berisiko.
    screeningStatus: clean(lead.screeningStatus) || clean(prior.screeningStatus),
    screeningEvidence:
      Array.isArray(lead.screeningEvidence) && lead.screeningEvidence.length
        ? lead.screeningEvidence
        : Array.isArray(prior.screeningEvidence)
          ? prior.screeningEvidence
          : [],
    screeningCheckedAt:
      clean(lead.screeningCheckedAt) || clean(prior.screeningCheckedAt),
    screeningReviewedAt:
      clean(lead.screeningReviewedAt) || clean(prior.screeningReviewedAt),
    screeningReviewedBy:
      clean(lead.screeningReviewedBy) || clean(prior.screeningReviewedBy),
    source: "Corporate Engine · Robot AI",
    sourceLeadId: lead.id,
  };

  let companyId = "";
  let added = false;
  if (existing) {
    companyId = existing.id;
    const updated = {
      ...existing,
      ...robotFields,
      id: existing.id,
      createdAt: existing.createdAt || now,
      visitDate: existing.visitDate || "",
      lostReason: existing.lostReason || "",
      lostAt: existing.lostAt || "",
    };
    data.companies = data.companies.map((company) =>
      company.id === existing.id ? updated : company,
    );
  } else {
    const company = {
      id: `co_robot_${crypto.randomUUID()}`,
      ...robotFields,
      visitDate: "",
      createdAt: now,
      lostReason: "",
      lostAt: "",
    };
    companyId = company.id;
    added = true;
    data.companies = [company, ...data.companies];
  }
  if (Array.isArray(data.locations) && !data.locations.includes(location)) {
    data.locations = [...data.locations, location];
  }
  const payload = JSON.stringify(data);
  if (payload.length > MAX_APP_STATE_CHARS) {
    return { added: false, reason: "Data Prospek terlalu besar untuk ditambah otomatis." };
  }
  // Ringkasan audit ikut dikosongkan begitu Prospek bertambah, supaya panel
  // tidak menampilkan angka lama sampai rekonsiliasi berikutnya.
  const finish = async (result) => {
    if (result.added) await invalidateProspectState(db, ownerId);
    return result;
  };
  if (revision === 0) {
    const result = await db
      .prepare(
        "INSERT INTO app_state (user_id, payload, revision, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(user_id) DO NOTHING",
      )
      .bind(ownerId, payload, now)
      .run();
    if (!result.meta?.changes) {
      return { added: false, reason: "Data berubah saat robot menyimpan; tambahkan lewat Visit." };
    }
    return finish({ added, companyId, updated: Boolean(existing), reason: "" });
  }

  const result = await db
    .prepare(
      "UPDATE app_state SET payload = ?, revision = revision + 1, updated_at = ? WHERE user_id = ? AND revision = ?",
    )
    .bind(payload, now, ownerId, revision)
    .run();
  if (!result.meta?.changes) {
    return { added: false, reason: "Data berubah saat robot menyimpan; tambahkan lewat Visit." };
  }
  return finish({ added, companyId, updated: Boolean(existing), reason: "" });
}

// D1 memakai optimistic revision untuk app_state. Saat beberapa lead selesai
// bersamaan, jangan biarkan dua penulisan Prospek saling menimpa; antrekan
// penulisan state di dalam isolate yang sama.
let publishQueue = Promise.resolve();
function enqueuePublish(work) {
  const next = publishQueue.then(work, work);
  publishQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * Agen Publish 2 — Penulis Prospek. Menulis lead yang sudah diterima Kurir
 * Telegram ke Prospek; tidak mengirim Telegram.
 */
async function publishProspectAgent(db, settings, ownerId, lead) {
  if (!settings?.auto_publish || !ownerId) {
    return { added: false, updated: false, reason: "Penulisan Prospek belum diaktifkan." };
  }
  return enqueuePublish(() => publishLeadToProspect(db, ownerId, lead));
}

/**
 * Agen Publish 1 — Kurir Telegram. Semua pengiriman masuk ke outbox dengan
 * kunci unik `lead_id + jenis pesan`; tidak ada jalur kirim langsung.
 */
export async function sendPublishTelegram(db, row, env, settings, lead) {
  const configured = Boolean(telegramConfig(env, settings).configured);
  if (row.telegram_sent_at) {
    return {
      ok: true,
      configured,
      alreadySent: true,
      sentAt: row.telegram_sent_at,
      error: "",
    };
  }
  if (!leadReadyForPublish(lead)) {
    return {
      ok: false,
      configured,
      alreadySent: false,
      sentAt: "",
      error: "Telegram tidak dikirim: nama PIC atau nomor PIC belum lengkap.",
    };
  }

  const leadId = row.lead_id || lead.id;
  const outbox = await enqueueTelegramOutbox(db, leadId);
  if (outbox?.status === "sent") {
    return {
      ok: true,
      configured,
      alreadySent: true,
      sentAt: outbox.sent_at || "",
      error: "",
    };
  }

  const flushed = await flushTelegramOutbox(db, env, settings, 1, outbox.id);
  const item = flushed.items[0];
  if (item?.status === "sent") {
    return {
      ok: true,
      configured,
      alreadySent: Boolean(item.alreadySent),
      sentAt: item.sentAt || "",
      error: "",
    };
  }
  return {
    ok: false,
    configured,
    alreadySent: false,
    sentAt: "",
    pending: item?.status === "sending",
    error: item?.error || "Telegram belum dapat dikirim.",
  };
}

async function advanceJob(db, row, env, settings, ownerId) {
  let lead = rowToLead(row);
  // Prospek yang dihapus pengguna tidak boleh diproses ulang oleh Robot AI.
  const deletedKeys = await readDeletedProspectKeys(db, ownerId);
  if (isDeletedProspect(deletedKeys, lead)) {
    const now = nowIso();
    await updateJob(db, lead.id, {
      stage: "done",
      status: "deleted_by_user",
      last_error: "Dihapus oleh pengguna; tidak akan diproses ulang.",
      next_run_at: "",
      updated_at: now,
    }).catch(() => undefined);
    return {
      found: false,
      published: 0,
      prospectAdded: 0,
      notified: 0,
      job: await readJob(db, lead.id).catch(() => null),
    };
  }
  let stage = row.stage || "finding";
  // Job lama dari sebelum pemisahan stage Publish.
  if (stage === "publish") stage = "publish_telegram";
  let attempts = Number(row.attempts || 0);
  let needScore = Number(row.need_score || 0);
  let needLabel = row.need_label || "";
  let needEvidence = parseEvidence(row.need_evidence);
  let contactStatus = row.contact_status || "pending";
  let contactConfidence = Number(row.contact_confidence || 0);
  let contactEvidence = parseEvidence(row.contact_evidence);
  let published = 0;
  let prospectAdded = 0;
  let notified = 0;
  let found = false;

  // Satu tahap per invokasi. Cloudflare membatasi subrequest per request;
  // Finding + Klarifikasi + Publish sekaligus menghabiskan kuota sehingga
  // panel riset dan screening berikutnya gagal. Tahap berikutnya dijalankan
  // oleh tick/retrigger selanjutnya dengan kuota jaringan baru.
  for (let step = 0; step < 1; step += 1) {
    if (stage === "finding") {
      const assessment = await assessNeed(lead, env, {
        exaSearch: true,
        sitePages: 8,
      });
      needScore = assessment.score;
      needLabel = assessment.label;
      const findingTrace = (assessment.agents || []).flatMap((agent) => [
        `[${agent.name}] ${findingStatusLabel(agent.status)}: ${agent.summary}`,
        ...agent.evidence.map((item) => `[${agent.name}] ${item}`),
      ]);
      needEvidence = findingTrace.slice(0, 12);
      attempts += 1;
      // Skor kebutuhan tidak boleh menghentikan verifikasi identitas dan
      // kontak. Semua lead Corporate Engine tetap masuk ke klarifikasi agar
      // data Prospek hanya berisi informasi yang lengkap dan tervalidasi.
      found = true;
      stage = "clarification";
      await updateJob(db, lead.id, {
        stage,
        status: assessment.qualified ? "qualified" : "needs_validation",
        need_score: needScore,
        need_label: needLabel,
        need_evidence: JSON.stringify(needEvidence),
        attempts,
        last_error: assessment.qualified
          ? ""
          : "Kebutuhan belum terbukti; validasi kontak tetap dilakukan.",
        next_run_at: nowIso(),
      });
      continue;
    }

    if (stage === "clarification") {
      let researched = null;
      try {
        researched = await researchCorporateLead(db, lead.id, env);
      } catch (error) {
        console.error(
          "corporate_robot_research_error",
          error instanceof Error ? error.message : "unknown error",
        );
      }
      if (researched?.lead) lead = researched.lead;
      const validation = researched?.validation || {};
      contactStatus = validation.contactStatus || validation.status || "missing";
      contactConfidence = Number(researched?.lead?.aiConfidence || 0);
      contactEvidence = Array.isArray(validation.evidence)
        ? validation.evidence
        : [];
      const quotaBlocked = Boolean(validation.quotaExhausted);
      if (!quotaBlocked) attempts += 1;

      // Hasil screening tetap dicatat di lead dan di record Prospek, tetapi
      // tidak lagi menahan pengiriman. Pemilik memilih alur tanpa persetujuan.

      // Klarifikasi selesai bila nama PIC, nomor PIC, dan koordinat entitas
      // benar-benar tervalidasi—bukan hanya karena field-nya terisi. Stage
      // berikutnya hanya mengirim Telegram; stage ini tidak menulis Prospek.
      if (leadReadyForPublish(lead)) {
        found = true;
        stage = "publish_telegram";
        await updateJob(db, lead.id, {
          stage,
          status: "ready_to_publish",
          contact_status: contactStatus,
          contact_confidence: contactConfidence,
          contact_evidence: JSON.stringify(contactEvidence),
          attempts,
          last_error: "",
          next_run_at: nowIso(),
        });
        // Tim Publish hanya berisi dua agen. Agen WhatsApp tidak lagi
        // diantrekan otomatis supaya himpunan lead Telegram dan Prospek tetap
        // identik; kode draft WhatsApp tetap tersimpan untuk dipakai manual.
        continue;
      }

      if (quotaBlocked) {
        await updateJob(db, lead.id, {
          stage: "clarification",
          status: "needs_validation",
          contact_status: contactStatus,
          contact_confidence: contactConfidence,
          contact_evidence: JSON.stringify(contactEvidence),
          attempts,
          last_error:
            "Kuota pencarian gratis hari ini habis; lead menunggu kuota dipulihkan.",
          next_run_at: addMinutes(30),
        });
        return {
          found: false,
          published: 0,
          prospectAdded: 0,
          notified,
          job: await readJob(db, lead.id),
        };
      }

      const exhausted = attempts >= 3;
      const nextStage = exhausted ? "paused" : "clarification";
      await updateJob(db, lead.id, {
        stage: nextStage,
        status: exhausted ? "waiting" : "needs_validation",
        contact_status: contactStatus,
        contact_confidence: contactConfidence,
        contact_evidence: JSON.stringify(contactEvidence),
        attempts,
        last_error:
          "Lead belum lolos validasi website, e-mail PIC, nomor PIC, dan koordinat. Sumber publik akan diperiksa lagi.",
        next_run_at: exhausted ? addDays(1) : addMinutes(RESEARCH_RETRY_MINUTES),
      });
      return {
        found: false,
        published: 0,
        prospectAdded: 0,
        notified,
        job: await readJob(db, lead.id),
      };
    }

    if (stage === "publish_telegram") {
      // Gate publish: nama PIC, jabatan, nomor PIC terikat bukti, e-mail,
      // nomor perusahaan, dan koordinat entitas. Status `verified` hanyalah
      // mutu data tambahan.
      if (!leadReadyForPublish(lead)) {
        attempts += 1;
        const exhausted = attempts >= 3;
        const nextStage = exhausted ? "paused" : "clarification";
        await updateJob(db, lead.id, {
          stage: nextStage,
          status: exhausted ? "waiting" : "needs_validation",
          contact_status: contactStatus || "partial",
          contact_confidence: contactConfidence,
          contact_evidence: JSON.stringify(contactEvidence),
          attempts,
          last_error:
            "Nama PIC, jabatan, nomor PIC, e-mail, atau koordinat entitas belum lengkap; lead dikembalikan ke Klarifikasi.",
          next_run_at: exhausted ? addDays(1) : addMinutes(RESEARCH_RETRY_MINUTES),
        });
        return {
          found: false,
          published: 0,
          prospectAdded: 0,
          notified,
          job: await readJob(db, lead.id),
        };
      }
      // Agen Publish 1 — hanya mengirim Telegram. Tidak menulis Prospek.
      const telegram = await sendPublishTelegram(db, row, env, settings, lead);
      if (!telegram.ok) {
        await updateJob(db, lead.id, {
          stage: "publish_telegram",
          status: "ready_to_publish",
          contact_status: contactStatus,
          contact_confidence: contactConfidence,
          contact_evidence: JSON.stringify(contactEvidence),
          attempts,
          last_error:
            telegram.error || "Telegram belum terkirim; akan dicoba lagi.",
          next_run_at: addMinutes(RESEARCH_RETRY_MINUTES),
        });
        return {
          found: false,
          published: 0,
          prospectAdded: 0,
          notified,
          job: await readJob(db, lead.id),
        };
      }
      row = { ...row, telegram_sent_at: telegram.sentAt };
      if (!telegram.alreadySent) notified = 1;

      stage = "publish_prospect";
      await updateJob(db, lead.id, {
        stage,
        status: "ready_to_publish",
        contact_status: contactStatus,
        contact_confidence: contactConfidence,
        contact_evidence: JSON.stringify(contactEvidence),
        attempts,
        last_error: "",
        next_run_at: nowIso(),
      });
      continue;
    }

    if (stage === "publish_prospect") {
      // Gate publish yang sama dengan Kurir Telegram.
      if (!leadReadyForPublish(lead)) {
        attempts += 1;
        const exhausted = attempts >= 3;
        const nextStage = exhausted ? "paused" : "clarification";
        await updateJob(db, lead.id, {
          stage: nextStage,
          status: exhausted ? "waiting" : "needs_validation",
          contact_status: contactStatus || "partial",
          contact_confidence: contactConfidence,
          contact_evidence: JSON.stringify(contactEvidence),
          attempts,
          last_error:
            "Nama PIC, jabatan, nomor PIC, e-mail, atau koordinat entitas belum lengkap; lead dikembalikan ke Klarifikasi.",
          next_run_at: exhausted ? addDays(1) : addMinutes(RESEARCH_RETRY_MINUTES),
        });
        return {
          found: false,
          published: 0,
          prospectAdded: 0,
          notified,
          job: await readJob(db, lead.id),
        };
      }
      // Agen Publish 2 — hanya menulis Prospek. Tidak mengirim Telegram.
      const prospect = await publishProspectAgent(db, settings, ownerId, lead);
      if (!prospect.added && !prospect.updated) {
        attempts += 1;
        const exhausted = attempts >= 3;
        await updateJob(db, lead.id, {
          stage: exhausted ? "paused" : "publish_prospect",
          status: exhausted ? "waiting" : "ready_to_publish",
          contact_status: contactStatus,
          contact_confidence: contactConfidence,
          contact_evidence: JSON.stringify(contactEvidence),
          attempts,
          telegram_sent_at: row.telegram_sent_at || "",
          last_error: prospect.reason || "Prospek gagal ditulis; akan dicoba lagi.",
          next_run_at: exhausted ? addDays(1) : addMinutes(RESEARCH_RETRY_MINUTES),
        });
        return {
          found: false,
          published: 0,
          prospectAdded: 0,
          notified,
          job: await readJob(db, lead.id),
        };
      }
      prospectAdded = 1;

      const now = nowIso();
      attempts += 1;
      published = 1;
      await updateJob(db, lead.id, {
        stage: "done",
        status: "published",
        contact_status: contactStatus,
        contact_confidence: contactConfidence,
        contact_evidence: JSON.stringify(contactEvidence),
        attempts,
        published_at: now,
        telegram_sent_at: row.telegram_sent_at || "",
        last_error: "",
      });
      return {
        found: true,
        published,
        prospectAdded,
        notified,
        job: await readJob(db, lead.id),
      };
    }

    return {
      found,
      published,
      prospectAdded,
      notified,
      job: await readJob(db, lead.id),
    };
  }

  return {
    found,
    published,
    prospectAdded,
    notified,
    job: await readJob(db, lead.id),
  };
}

export async function readStats(db, options = {}) {
  const cached = await readCachedJson(db, STATS_CACHE_KEY, STATS_CACHE_TTL_MS);
  if (cached) return cached;
  // Ringkasan ini dipakai panel dan laporan. Query di bawah memindai seluruh
  // job dan lead, jadi hasilnya disimpan 15 menit dan dipakai bersama isolate.
  // Snapshot AI Leader bersifat baca saja, jadi ia melewati cache bersama.
  const share = options?.share !== false;
  if (share) {
    const shared = await readSharedJson(db, STATS_SHARED_KEY, STATS_SHARED_TTL_MS);
    if (shared) {
      await writeCachedJson(db, STATS_CACHE_KEY, shared);
      return shared;
    }
  }
  const stageRows = await db
    .prepare(
      `SELECT j.stage, COUNT(*) AS total
       FROM corporate_robot_jobs j
       JOIN corporate_leads l ON l.id = j.lead_id
       GROUP BY j.stage`,
    )
    .all();
  const stats = {
    total: 0,
    searches: 0,
    finding: 0,
    clarification: 0,
    publish: 0,
    publishTelegram: 0,
    publishProspect: 0,
    done: 0,
    paused: 0,
    active: 0,
    published: 0,
    notified: 0,
    whatsappSent: 0,
  };
  for (const row of stageRows.results ?? []) {
    const count = Number(row.total || 0);
    stats.total += count;
    if (row.stage === "publish" || row.stage === "publish_telegram") {
      stats.publish += count;
      stats.publishTelegram += count;
    } else if (row.stage === "publish_prospect") {
      stats.publish += count;
      stats.publishProspect += count;
    } else if (row.stage in stats) {
      stats[row.stage] = count;
    }
  }
  stats.active = stats.finding + stats.clarification + stats.publish;
  const extras = await db
    .prepare(
      `SELECT
        SUM(CASE WHEN j.published_at <> '' THEN 1 ELSE 0 END) AS published,
        SUM(CASE WHEN j.telegram_sent_at <> '' THEN 1 ELSE 0 END) AS notified
       FROM corporate_robot_jobs j
       JOIN corporate_leads l ON l.id = j.lead_id`,
    )
    .first();
  stats.published = Number(extras?.published || 0);
  stats.notified = Number(extras?.notified || 0);
  const whatsapp = await db
    .prepare("SELECT COUNT(*) AS total FROM corporate_whatsapp_outbox WHERE status = 'sent'")
    .first()
    .catch(() => null);
  stats.whatsappSent = Number(whatsapp?.total || 0);
  const searches = await db
    .prepare("SELECT COUNT(*) AS total FROM corporate_leads")
    .first();
  stats.searches = Number(searches?.total || 0);
  await writeCachedJson(db, STATS_CACHE_KEY, stats);
  if (share) await writeSharedJson(db, STATS_SHARED_KEY, stats);
  return stats;
}

export async function ensureCronOwner(db) {
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  const anySettings = await db
    .prepare("SELECT * FROM corporate_robot_settings ORDER BY updated_at DESC LIMIT 1")
    .first();
  if (anySettings) {
    if (anySettings.enabled && anySettings.auto_publish) return anySettings;
    return updateRobotSettings(db, anySettings.owner_id, {
      enabled: true,
      autoPublish: true,
    });
  }
  const owner = await db
    .prepare("SELECT user_id FROM app_state ORDER BY updated_at DESC LIMIT 1")
    .first();
  if (!owner?.user_id) return null;
  return updateRobotSettings(db, owner.user_id, { enabled: true, autoPublish: true });
}

export async function markCronTick(db) {
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  await writeMeta(db, "robot_last_cron_tick", nowIso());
}

/** Hitung syarat gate Publish yang belum terpenuhi, tanpa data pribadi. */
function countGateBlockers(rows = []) {
  const blockers = {
    name: 0,
    role: 0,
    phone: 0,
    mobile: 0,
    email: 0,
    companyPhone: 0,
    phoneEvidence: 0,
    coordinate: 0,
    validationStatus: 0,
    screening: 0,
    total: rows.length,
  };
  for (const row of rows) {
    const lead = rowToLead(row);
    if (!sanitizePicName(lead.contactName)) blockers.name += 1;
    if (!isPicRole(lead.contactRole)) blockers.role += 1;
    if (!validPicPhone(lead.phone)) blockers.phone += 1;
    if (!isMobilePhone(lead.phone)) blockers.mobile += 1;
    if (!(picEmailReady(lead) || companyEmailReady(lead))) blockers.email += 1;
    if (!validPicPhone(lead.entityPhone)) blockers.companyPhone += 1;
    if (!hasBoundPicPhoneEvidence(lead) || !picEvidenceMatchesLead(lead)) {
      blockers.phoneEvidence += 1;
    }
    if (!coordinateReadyForPublish(lead)) blockers.coordinate += 1;
    if (clean(lead.validationStatus) !== "verified") {
      blockers.validationStatus += 1;
    }
  }
  return blockers;
}

/**
 * Ringkasan antrean untuk pemeriksaan cepat. Tidak memuat nama, nomor, atau
 * e-mail lead; hanya tahap, status, jumlah, dan teks alasan yang dipakai kode.
 */
async function readRobotDiagnostics(db) {
  const cached = await readCachedJson(db, "robot_diagnostics_cache", 5 * 60 * 1000);
  if (cached) return cached;
  const stages = await db
    .prepare(
      "SELECT stage, status, COUNT(*) AS total FROM corporate_robot_jobs GROUP BY stage, status ORDER BY total DESC",
    )
    .all()
    .catch(() => ({ results: [] }));
  const errors = await db
    .prepare(
      "SELECT last_error, COUNT(*) AS total FROM corporate_robot_jobs WHERE last_error <> '' GROUP BY last_error ORDER BY total DESC LIMIT 8",
    )
    .all()
    .catch(() => ({ results: [] }));
  const screeningError = await db
    .prepare(
      "SELECT screening_evidence FROM corporate_leads WHERE screening_status = 'error' AND screening_checked_at <> '' ORDER BY screening_checked_at DESC LIMIT 1",
    )
    .first()
    .catch(() => null);
  let screeningSample = "";
  try {
    const parsed = JSON.parse(screeningError?.screening_evidence || "[]");
    screeningSample = clean(Array.isArray(parsed) ? parsed[0] : "").slice(0, 240);
  } catch {
    screeningSample = "";
  }
  const outbox = await db
    .prepare(
      "SELECT status, COUNT(*) AS total FROM corporate_telegram_outbox GROUP BY status",
    )
    .all()
    .catch(() => ({ results: [] }));
  // Ringkasan Prospek per pemilik: jumlah record dan berapa yang berasal dari
  // robot. Dipakai untuk memastikan agen Publish 2 menulis ke akun yang benar.
  const states = await db
    .prepare("SELECT user_id, payload FROM app_state LIMIT 5")
    .all()
    .catch(() => ({ results: [] }));
  const appState = (states.results ?? []).map((row) => {
    let companies = 0;
    let robotCompanies = 0;
    try {
      const data = JSON.parse(row.payload);
      const list = Array.isArray(data?.companies) ? data.companies : [];
      companies = list.length;
      robotCompanies = list.filter((item) => clean(item?.sourceLeadId)).length;
    } catch {
      /* payload rusak tidak boleh menggagalkan diagnostik */
    }
    return {
      owner: `${String(row.user_id || "").slice(0, 8)}…`,
      companies,
      robotCompanies,
    };
  });
  const ready = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN validation_status = 'verified' THEN 1 ELSE 0 END) AS verified,
         SUM(CASE WHEN validation_status = 'partial' THEN 1 ELSE 0 END) AS partial,
         SUM(CASE WHEN contact_name <> '' AND phone <> '' AND email <> ''
                   AND latitude <> 0 AND longitude <> 0
                   AND screening_status = 'clear' THEN 1 ELSE 0 END) AS ready
       FROM corporate_leads`,
    )
    .first()
    .catch(() => null);
  // Periksa gate Publish pada lead yang sedang diklarifikasi. Hasilnya hanya
  // jumlah per syarat, tanpa nama, nomor, atau e-mail.
  const gateRows = await db
    .prepare(
      `SELECT l.contact_name, l.contact_role, l.phone, l.email, l.website,
              l.latitude, l.longitude, l.coordinate_source, l.validation_status,
              l.validation_evidence, l.screening_status, l.screening_reviewed_at
       FROM corporate_robot_jobs j
       JOIN corporate_leads l ON l.id = j.lead_id
       WHERE j.stage = 'clarification'
       ORDER BY j.updated_at DESC
       LIMIT 30`,
    )
    .all()
    .catch(() => ({ results: [] }));
  const blockers = countGateBlockers(gateRows.results ?? []);
  // Syarat yang menahan antrean Publish. Angka ini menjelaskan mengapa lead
  // yang tampak "siap" belum terkirim ke Telegram.
  const publishGateRows = await db
    .prepare(
      `SELECT l.contact_name, l.contact_role, l.phone, l.email, l.website,
              l.latitude, l.longitude, l.coordinate_source, l.validation_status,
              l.validation_evidence, l.screening_status, l.screening_reviewed_at
       FROM corporate_robot_jobs j
       JOIN corporate_leads l ON l.id = j.lead_id
       WHERE j.stage IN ('publish', 'publish_telegram', 'publish_prospect')
       ORDER BY j.updated_at ASC
       LIMIT 30`,
    )
    .all()
    .catch(() => ({ results: [] }));
  const publishBlockers = countGateBlockers(publishGateRows.results ?? []);
  const outboxReasons = await db
    .prepare(
      `SELECT status, review_reason, COUNT(*) AS total
       FROM corporate_telegram_outbox
       GROUP BY status, review_reason
       ORDER BY total DESC`,
    )
    .all()
    .catch(() => ({ results: [] }));
  // Pesan yang tertahan di outbox: apa yang kurang pada lead-nya? Angka ini
  // menentukan apakah lead lama harus diriset ulang atau cukup dikirim ulang.
  const stuckRows = await db
    .prepare(
      `SELECT l.contact_name, l.contact_role, l.phone, l.email, l.website,
              l.latitude, l.longitude, l.coordinate_address, l.coordinate_source,
              l.validation_status, l.validation_evidence, l.screening_status,
              l.screening_reviewed_at, l.contact_url, l.contact_source
       FROM corporate_telegram_outbox o
       JOIN corporate_leads l ON l.id = o.lead_id
       WHERE o.status = 'needs_review'
       LIMIT 30`,
    )
    .all()
    .catch((error) => {
      console.error(
        "robot_diagnostics_stuck_error",
        error instanceof Error ? error.message : "unknown error",
      );
      return { results: [] };
    });
  const stuckBlockers = countGateBlockers(stuckRows.results ?? []);
  // Baris outbox tanpa lead induk tidak dapat dikirim dan tidak akan pernah
  // lolos gate. Angka ini memisahkannya dari pesan yang masih bisa diselamatkan.
  const orphanRow = await db
    .prepare(
      `SELECT COUNT(*) AS total FROM corporate_telegram_outbox o
       WHERE o.status = 'needs_review'
         AND NOT EXISTS (SELECT 1 FROM corporate_leads l WHERE l.id = o.lead_id)`,
    )
    .first()
    .catch(() => null);
  const outboxOrphans = Number(orphanRow?.total || 0);
  const outboxErrors = await db
    .prepare(
      `SELECT last_error, COUNT(*) AS total
       FROM corporate_telegram_outbox
       WHERE last_error <> ''
       GROUP BY last_error
       ORDER BY total DESC
       LIMIT 5`,
    )
    .all()
    .catch(() => ({ results: [] }));
  const diagnostics = {
    appState,
    blockers,
    publishBlockers,
    stuckBlockers,
    outboxOrphans,
    outboxReasons: (outboxReasons.results ?? []).map((row) => ({
      status: clean(row.status),
      reason: clean(row.review_reason),
      total: Number(row.total || 0),
    })),
    outboxErrors: (outboxErrors.results ?? []).map((row) => ({
      error: clean(row.last_error).slice(0, 160),
      total: Number(row.total || 0),
    })),
    readyLeads: {
      verified: Number(ready?.verified || 0),
      partial: Number(ready?.partial || 0),
      ready: Number(ready?.ready || 0),
    },
    screeningSample,
    stages: (stages.results ?? []).map((row) => ({
      stage: clean(row.stage),
      status: clean(row.status),
      total: Number(row.total || 0),
    })),
    errors: (errors.results ?? []).map((row) => ({
      error: clean(row.last_error).slice(0, 200),
      total: Number(row.total || 0),
    })),
    outbox: (outbox.results ?? []).map((row) => ({
      status: clean(row.status),
      total: Number(row.total || 0),
    })),
  };
  await writeCachedJson(db, "robot_diagnostics_cache", diagnostics);
  return diagnostics;
}

/** Uji Exa Answer (panel riset) dari dalam Worker. */
export async function probeAnswer(env = {}) {
  const started = Date.now();
  const result = await exaAnswer(env, {
    model: "exa-pro",
    query:
      "Sebutkan nama dan jabatan pimpinan Bank Mandiri di Jakarta beserta sumbernya.",
    systemPrompt: "Jawab singkat dari sumber publik yang dapat dibuka.",
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["personName"],
      properties: { personName: { type: "string" } },
    },
  });
  return {
    keySet: Boolean(clean(env.EXA_API_KEY)),
    ok: Boolean(result.answer),
    sample: clean(result.answer?.personName || "").slice(0, 80),
    error: result.error || "",
    citations: Array.isArray(result.citations) ? result.citations.length : 0,
    ms: Date.now() - started,
  };
}

/** Uji Exa dari dalam Worker untuk memastikan pencarian publik masih hidup. */
export async function probeExa(env = {}) {
  const started = Date.now();
  const result = await exaSearch(
    env,
    "Bank Mandiri kantor pusat Jakarta website resmi",
    { numResults: 3 },
  );
  return {
    keySet: Boolean(clean(env.EXA_API_KEY)),
    enabled: result.enabled !== false,
    results: Array.isArray(result.results) ? result.results.length : 0,
    error: result.error || "",
    ms: Date.now() - started,
  };
}

/** Uji screening dari dalam Worker. Dipakai untuk memeriksa sumber daftar. */
export async function probeScreening(env = {}, options = {}) {
  const started = Date.now();
  const result = await screenLeadSanctions(
    { name: "Banco Nacional de Cuba", contactName: "" },
    options.refresh ? { ...env, SCREENING_REFRESH: "1" } : env,
  );
  return {
    status: result.status,
    evidence: result.evidence,
    lists: result.lists || [],
    names: result.names || 0,
    sources: result.sources || null,
    ms: Date.now() - started,
  };
}

export async function getCronHealth(db, options = {}) {
  if (!db) return { ok: false, lastTick: "", lastRun: "", lastRunStats: null };
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  // `reconcile`: perbaikan langsung dari endpoint diagnosa. Lead yang sudah
  // terkirim Telegram tetapi tidak ada di Prospek masuk kembali ke antrean
  // Publish Agent 2. Tanpa pemicu manual, perbaikan ini menunggu jadwal tick.
  let prospectRepair = null;
  if (options.reconcile) {
    const settings = await db
      .prepare(
        "SELECT owner_id, auto_publish FROM corporate_robot_settings ORDER BY updated_at DESC LIMIT 1",
      )
      .first()
      .catch(() => null);
    const ownerId = clean(settings?.owner_id);
    prospectRepair = ownerId
      ? await reconcileTelegramProspects(db, ownerId).catch((error) => ({
          error: error instanceof Error ? error.message : "unknown error",
        }))
      : { error: "Pemilik robot belum ditentukan." };
    if (ownerId) {
      const restore = await restorePublishedProspects(db, ownerId, 25).catch((error) => ({
        error: error instanceof Error ? error.message : "unknown error",
      }));
      prospectRepair = { ...(prospectRepair || {}), restore };
    }
    if (prospectRepair && "requeued" in prospectRepair) {
      prospectRepair = { ...prospectRepair, autoPublish: Boolean(settings?.auto_publish) };
    }
  }
  const last = await db
    .prepare(
      "SELECT started_at, finished_at, checked, found, published, notified, error FROM corporate_robot_runs ORDER BY started_at DESC LIMIT 1",
    )
    .first();
  return {
    ok: true,
    lastTick: await readMeta(db, "robot_last_cron_tick"),
    lastRun: await readMeta(db, "robot_last_run"),
    dailyReportAt: await readMeta(db, DAILY_REPORT_KEY).catch(() => ""),
    lastRunStats: last
      ? {
          startedAt: last.started_at || "",
          finishedAt: last.finished_at || "",
          checked: Number(last.checked || 0),
          found: Number(last.found || 0),
          published: Number(last.published || 0),
          notified: Number(last.notified || 0),
          error: last.error || "",
        }
      : null,
    screening: await readScreeningStats(db).catch(() => null),
    diagnostics: await readRobotDiagnostics(db).catch(() => null),
    ...(prospectRepair ? { prospectRepair } : {}),
  };
}

/**
 * Backfill dan penyembuhan status screening tanpa mengubah tahap robot.
 * Lead tanpa status, nonaktif, atau error (termasuk sisa kuota 402 dari
 * OpenSanctions) diperiksa ulang dengan daftar sanksi gratis. Hasil review
 * manusia dan status clear tidak disentuh.
 */
export async function backfillCorporateScreening(db, env = {}, limit = 5) {
  if (!screeningConfigured(env)) {
    return {
      skipped: true,
      checked: 0,
      review: 0,
      remaining: 0,
      reason: "Screening dimatikan lewat SCREENING_DISABLED.",
    };
  }
  await ensureCorporateSchema(db);
  const size = Math.max(1, Math.min(25, Number(limit) || 5));
  const rows = await db
    .prepare(
      `SELECT id, name, contact_name
       FROM corporate_leads
       WHERE screening_status IN ('', 'disabled', 'error')
         AND screening_reviewed_at = ''
       ORDER BY RANDOM()
       LIMIT ?`,
    )
    .bind(size)
    .all();
  let checked = 0;
  let review = 0;
  for (const row of rows.results ?? []) {
    try {
      const result = await screenLeadSanctions(
        { id: row.id, name: row.name, contactName: row.contact_name || "" },
        env,
      );
      if (!result || result.status === "disabled") continue;
      const evidence = Array.isArray(result.evidence) ? result.evidence : [];
      await db
        .prepare(
          `UPDATE corporate_leads
           SET screening_status = ?, screening_evidence = ?, screening_checked_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          result.status,
          JSON.stringify(evidence.slice(0, 12)),
          result.checkedAt || nowIso(),
          nowIso(),
          row.id,
        )
        .run();
      checked += 1;
      if (result.status === "review") review += 1;
    } catch (error) {
      console.error(
        "corporate_screening_backfill_error",
        row.id,
        error instanceof Error ? error.message : "unknown error",
      );
    }
  }
  const remainingRow = await db
    .prepare(
      "SELECT COUNT(*) AS total FROM corporate_leads WHERE screening_status IN ('', 'disabled', 'error') AND screening_reviewed_at = ''",
    )
    .first()
    .catch(() => null);
  return {
    skipped: false,
    checked,
    review,
    remaining: Number(remainingRow?.total || 0),
  };
}

async function readScreeningStats(db) {
  const cached = await readCachedJson(
    db,
    SCREENING_STATS_CACHE_KEY,
    SCREENING_STATS_TTL_MS,
  );
  if (cached) return cached;
  const shared = await readSharedJson(
    db,
    SCREENING_STATS_SHARED_KEY,
    SCREENING_STATS_SHARED_TTL_MS,
  );
  if (shared) {
    await writeCachedJson(db, SCREENING_STATS_CACHE_KEY, shared);
    return shared;
  }
  const row = await db
    .prepare(
      `SELECT
         SUM(CASE WHEN screening_status = 'clear' THEN 1 ELSE 0 END) AS clear_total,
         SUM(CASE WHEN screening_status = 'review' THEN 1 ELSE 0 END) AS review_total,
         SUM(CASE WHEN screening_status = 'error' THEN 1 ELSE 0 END) AS error_total,
         SUM(CASE WHEN screening_status = 'disabled' THEN 1 ELSE 0 END) AS disabled_total,
         SUM(CASE WHEN screening_status = 'review' AND screening_reviewed_at = '' THEN 1 ELSE 0 END) AS pending_review,
         SUM(CASE WHEN screening_status = '' THEN 1 ELSE 0 END) AS unchecked_total,
         COUNT(*) AS total
       FROM corporate_leads`,
    )
    .first()
    .catch(() => null);
  const stats = {
    clear: Number(row?.clear_total || 0),
    review: Number(row?.review_total || 0),
    error: Number(row?.error_total || 0),
    disabled: Number(row?.disabled_total || 0),
    pendingReview: Number(row?.pending_review || 0),
    unchecked: Number(row?.unchecked_total || 0),
    total: Number(row?.total || 0),
  };
  await writeCachedJson(db, SCREENING_STATS_CACHE_KEY, stats);
  await writeSharedJson(db, SCREENING_STATS_SHARED_KEY, stats);
  return stats;
}

/**
 * Konfirmasi atau buka kembali flag review sanksi. Konfirmasi tidak
 * mengubah hasil screening; ia hanya mencatat bahwa manusia sudah meninjau
 * bukti dan mengizinkan lead melanjutkan Publish.
 */
export async function reviewCorporateScreening(
  db,
  ownerId,
  leadId,
  reviewed,
) {
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  const row = await db
    .prepare(
      "SELECT id, screening_status FROM corporate_leads WHERE id = ?",
    )
    .bind(leadId)
    .first();
  if (!row) return { ok: false, message: "Lead tidak ditemukan." };
  if (row.screening_status === "clear") {
    return {
      ok: false,
      message: "Lead ini sudah lolos screening sanksi global.",
    };
  }
  // Review, error kuota, layanan nonaktif, dan status yang belum diperiksa
  // sama-sama ditahan gate. Manusia boleh mengonfirmasi tinjauan manual untuk
  // melepas penahanan; hasil screening tetap disimpan apa adanya.
  const now = nowIso();
  if (reviewed) {
    await db
      .prepare(
        `UPDATE corporate_leads
         SET screening_reviewed_at = ?, screening_reviewed_by = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(now, clean(ownerId), now, leadId)
      .run();
    await db
      .prepare(
        `UPDATE corporate_robot_jobs
         SET stage = 'clarification', status = 'needs_validation', attempts = 0,
             last_error = '', next_run_at = ?, updated_at = ?
         WHERE lead_id = ?`,
      )
      .bind(now, now, leadId)
      .run();
    return {
      ok: true,
      reviewed: true,
      reviewedAt: now,
      message:
        row.screening_status === "review"
          ? "Review sanksi global dikonfirmasi. Lead dilanjutkan ke Publish."
          : "Tinjauan manual screening dikonfirmasi. Lead dilanjutkan ke Publish.",
    };
  }
  await db
    .prepare(
      `UPDATE corporate_leads
       SET screening_reviewed_at = '', screening_reviewed_by = '', updated_at = ?
       WHERE id = ?`,
    )
    .bind(now, leadId)
    .run();
  await db
    .prepare(
      `UPDATE corporate_robot_jobs
       SET stage = 'paused', status = 'screening_review',
           last_error = ?, next_run_at = ?, updated_at = ?
       WHERE lead_id = ?`,
    )
    .bind(
      "Tinjauan manual screening dibuka kembali. Konfirmasi diperlukan sebelum Publish.",
      addDays(1),
      now,
      leadId,
    )
    .run();
  return {
    ok: true,
    reviewed: false,
    reviewedAt: "",
    message: "Penahanan screening dipasang kembali.",
  };
}

export async function getRobotStatus(db, env = {}, ownerId = "") {
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  await ensureJobs(db);
  let settings = await getSettings(db, ownerId);
  if (!settings) settings = await ensureCronOwner(db);
  if (settings && (!settings.enabled || !settings.auto_publish)) {
    settings = await updateRobotSettings(db, settings.owner_id, {
      enabled: true,
      autoPublish: true,
    });
  }
  // Rekonsiliasi outbox menulis tiga UPDATE. Panel dipolling berkala, jadi
  // cukup tiap lima menit; tick robot tetap merekonsiliasi setiap kali.
  if (await maintenanceDue(db, "robot_outbox_reconcile_at", 5 * 60 * 1000)) {
    await reconcileTelegramOutbox(db);
  }
  const outbox = await readTelegramOutboxHealth(db);
  const whatsappOutbox = await readWhatsAppOutboxHealth(db).catch(() => null);
  const stats = await readStats(db);
  const screeningStats = await readScreeningStats(db);
  let prospectSync = null;
  let prospectHistory = null;
  const syncOwnerId = ownerId || settings?.owner_id || "";
  try {
    // Status robot dipolling terus-menerus. Pakai ringkasan audit terakhir dan
    // segarkan hanya saat cache kosong (setelah rekonsiliasi atau penulisan
    // Prospek), supaya polling tidak memindai lead dan app_state berulang.
    const cached = await readCachedProspectState(db, syncOwnerId);
    const state = cached || (await auditProspectState(db, syncOwnerId));
    if (!cached) await cacheProspectState(db, syncOwnerId, state);
    prospectSync = state.prospectSync || null;
    prospectHistory = state.prospectHistory || null;
  } catch (error) {
    console.error(
      "corporate_robot_prospect_audit_error",
      error instanceof Error ? error.message : "unknown error",
    );
  }
  // Kirim beberapa nama per tim, bukan satu daftar campuran, agar halaman
  // Robot AI bisa menampilkan pekerjaan Finding, Klarifikasi, dan Publish
  // sesuai urutan timnya tanpa kehilangan salah satu tim. Lead yang sudah
  // selesai tidak lagi "sedang dikerjakan" sehingga tidak masuk daftar ini.
  const teamStages = [
    ["finding"],
    ["clarification", "paused"],
    ["publish", "publish_telegram", "publish_prospect"],
  ];
  // Satu query per stage memakai indeks (stage, need_score, updated_at),
  // lalu digabung dan diurutkan di memori. IN (...) dengan ORDER BY global
  // membuat SQLite memindai seluruh tabel setiap kali panel memuat status.
  const teamRows = await Promise.all(
    teamStages.map(async (stages) => {
      const perStage = await Promise.all(
        stages.map(async (stage) => {
          const result = await db
            .prepare(
              `${JOB_SELECT}
               WHERE j.stage = ?
               ORDER BY j.need_score DESC, j.updated_at DESC
               LIMIT 6`,
            )
            .bind(stage)
            .all();
          return result.results ?? [];
        }),
      );
      return perStage
        .flat()
        .sort(
          (a, b) =>
            Number(b.need_score || 0) - Number(a.need_score || 0) ||
            String(b.job_updated_at || "").localeCompare(String(a.job_updated_at || "")),
        )
        .slice(0, 6)
        .map(rowToJob);
    }),
  );
  const jobs = teamRows.flat();
  // Aktivitas Finding tetap terlihat walau job baru langsung pindah ke
  // Klarifikasi. Ringkasan disimpan oleh pencari entitas baru; hasil terbaru
  // diambil dari job yang paling baru dibuat.
  let findingDiscovery = null;
  const rawDiscovery = await readMeta(db, "finding_discovery_last").catch(() => "");
  if (rawDiscovery) {
    try {
      const parsed = JSON.parse(rawDiscovery);
      if (parsed && typeof parsed === "object") {
        findingDiscovery = {
          at: clean(parsed.at),
          query: clean(parsed.query),
          city: clean(parsed.city),
          category: clean(parsed.category),
          added: Number.isFinite(Number(parsed.added)) ? Number(parsed.added) : null,
          checked: Number.isFinite(Number(parsed.checked)) ? Number(parsed.checked) : null,
          error: clean(parsed.error),
        };
      }
    } catch {
      findingDiscovery = null;
    }
  }
  if (!findingDiscovery) {
    const at = await readMeta(db, "finding_discovery_at").catch(() => "");
    if (at) {
      const cursorRow = await readMeta(db, "finding_discovery_cursor").catch(() => "0");
      const cursor = Math.max(0, Math.floor(Number(cursorRow) || 0));
      const target = findingDiscoveryQuery(Math.max(0, cursor - 1));
      findingDiscovery = {
        at,
        query: target.query,
        city: target.city,
        category: target.category,
        added: null,
        checked: null,
        error: "",
      };
    }
  }
  const recentRows = await db
    .prepare(
      `${JOB_SELECT}
       ORDER BY j.created_at DESC, j.updated_at DESC
       LIMIT 8`,
    )
    .all();
  const findingRecent = (recentRows.results ?? []).map(rowToJob);
  const lastRun = await db
    .prepare(
      "SELECT started_at, finished_at, checked, found, published, notified, error FROM corporate_robot_runs ORDER BY started_at DESC LIMIT 1",
    )
    .first();
  const lastRunAt = lastRun?.finished_at || lastRun?.started_at || "";
  const nextRunAt =
    settings?.enabled && lastRunAt
      ? new Date(Date.parse(lastRunAt) + ROBOT_INTERVAL_MS).toISOString()
      : "";
  const config = telegramConfig(env, settings);
  const exaQuotaAt = await readMeta(db, "exa_quota_at").catch(() => "");
  const exaQuotaBlockedAt = Number.isFinite(Date.parse(exaQuotaAt))
    ? Date.parse(exaQuotaAt)
    : 0;
  const notes = [];
  if (!env.EXA_API_KEY) {
    notes.push(
      "Pencarian lintas web (LinkedIn/direktori publik) belum aktif. Tambahkan EXA_API_KEY untuk memperdalam Finding dan Klarifikasi.",
    );
  }
  if (!config.token) {
    notes.push(
      "Notifikasi Telegram belum aktif. Tambahkan TELEGRAM_BOT_TOKEN sebagai secret Worker.",
    );
  }
  if (!config.chatId) {
    notes.push(
      "Chat ID Telegram belum diatur. Tambahkan TELEGRAM_CHAT_ID atau simpan chat ID lewat panel robot.",
    );
  }
  if (outbox.attention > 0) {
    notes.push(
      `${outbox.failed} pesan gagal, ${outbox.uncertain} tidak pasti, dan ${outbox.needsReview} perlu dicek. Pesan gagal dicoba ulang otomatis; pesan yang macet dapat dikirim ulang dari panel robot.`,
    );
  }
  if (screeningStats.pendingReview > 0) {
    notes.push(
      `${screeningStats.pendingReview} lead menunggu konfirmasi review sanksi sebelum Publish. Buka detail lead di Robot AI untuk mengonfirmasi.`,
    );
  }
  notes.push(
    "Exa dibatasi 40 pencarian per hari dan otomatis berhenti 24 jam setelah kuota habis. Sumber gratis (Serper, Tavily, Firecrawl, OpenStreetMap) dipakai lebih dulu, jadi kredit Exa bertahan lama tanpa membayar.",
  );
  notes.push(
    "Scheduler 24/7 memakai cron Cloudflare setiap menit (Senin–Sabtu); tidak perlu secret tambahan.",
  );
  notes.push(
    "Struktur 9 agen: 3 Finding (Profil Entitas, Sinyal Publik, Pencari Entitas Baru), 4 Klarifikasi & Validasi (Scout, Contact Finder, Verifier, Screening & Gate), 2 Publish (Kurir Telegram, Penulis Prospek). Penilai Kebutuhan, OpenOSINT, dan daftar sanksi dipakai sebagai tool di dalam tim, bukan agen tambahan.",
  );
  notes.push(
    "Klarifikasi memakai Exa Answer, OpenOSINT native untuk DNS/DNS-over-HTTPS dan RDAP domain, serta screening sanksi bawaan Worker: daftar OFAC SDN/ALT dan UN Consolidated diunduh langsung tanpa API key, tanpa kuota, dan tanpa biaya. Finding memakai website publik gratis dan Exa Search. Tidak ada provider WormGPT/FraudGPT/GhostGPT/HackerGPT/Hexstrike.",
  );
  notes.push(
    "Publish hanya dua agen: Publisher Agent 1 mengirim laporan Telegram (tujuh baris, status Need to call) dan Publisher Agent 2 menulis lead yang sama ke Prospek. Keduanya memakai gate yang sama, jadi isi dan jumlah lead yang terbit harus sama.",
  );
  notes.push(
    "Agen WhatsApp tidak termasuk tim Publish lagi dan tidak diantrekan otomatis. Draft percakapan WhatsApp tetap ada di kode, tetapi baru dipakai manual supaya himpunan lead Telegram dan Prospek tidak berbeda.",
  );
  notes.push(
    "Telegram mewajibkan nama PIC pengambil keputusan/pimpinan IT atau purchasing, e-mail valid, nomor HP PIC yang terikat bukti satu halaman, dan nomor perusahaan yang berbeda dari nomor PIC. Bila salah satu tidak ada, lead tidak dikirim ke Telegram dan tidak masuk Prospek. Nomor PIC dan nomor perusahaan ditampilkan terpisah pada baris Nomor PIC. Koordinat selalu diisi dari titik entitas terverifikasi. Pesan tetap tujuh baris.",
    "Penulis Prospek memakai syarat yang sama dengan Kurir Telegram: e-mail, nama PIC, nomor HP PIC, nomor perusahaan, dan koordinat wajib lengkap.",
  );

  // Dua agen Publish harus menerbitkan himpunan yang sama. Angka ini dihitung
  // dari audit yang sudah tersimpan, jadi tidak menambah pembacaan D1.
  const publishParity = prospectSync
    ? {
        telegramSent: Number(prospectSync.telegramSent || 0),
        inProspect: Number(prospectSync.inProspect || 0),
        missingInProspect: Number(prospectSync.missingInProspect || 0),
        missingInTelegram: Number(prospectSync.missingInTelegram || 0),
        inSync:
          Number(prospectSync.missingInProspect || 0) === 0 &&
          Number(prospectSync.missingInTelegram || 0) === 0,
      }
    : null;
  if (publishParity && !publishParity.inSync) {
    notes.push(
      `Pemeriksaan kesamaan Publish: ${publishParity.missingInProspect} lead sudah dikirim ke Telegram tetapi belum ada di Prospek, dan ${publishParity.missingInTelegram} record Prospek belum punya pesan Telegram. Rekonsiliasi mengantrekan ulang yang lolos gate secara otomatis.`,
    );
  }

  return {
    enabled: true,
    autoPublish: true,
    telegramConfigured: config.configured,
    telegramTokenSet: Boolean(config.token),
    telegramChatIdSet: Boolean(config.chatId),
    telegramTarget: config.target,
    whatsappConfigured: whatsappOutreachConfigured(env),
    whatsappOutbox,
    exaConfigured: Boolean(env.EXA_API_KEY),
    // Kunci Exa ada, tetapi kuotanya bisa habis (HTTP 402). Panel mencatat waktu
    // kejadiannya supaya status tidak menulis "aktif" tanpa peringatan.
    exaQuotaBlocked: exaQuotaBlockedAt ? Date.now() - exaQuotaBlockedAt < 24 * 60 * 60 * 1000 : false,
    // Sumber riset gratis yang aktif sekarang, plus pemakaian kuota hari ini.
    freeSources: { ...freeSourcesStatus(env), ...(await getFreeSearchUsage(db)) },
    // Jatah Exa hari ini. Exa dibatasi 40 pencarian/hari dan tidak dipanggil
    // sama sekali selama 24 jam setelah kuota habis, supaya kredit gratis
    // tidak habis dalam satu malam.
    exaBudget: await getExaSearchUsage(db),
    openosintConfigured: openosintConfigured(env),
    screeningConfigured: screeningConfigured(env),
    screeningStats,
    agents: agentStructure(env, config.configured),
    cronConfigured: true,
    lastRunAt,
    nextRunAt,
    lastRun: lastRun
      ? {
          checked: Number(lastRun.checked || 0),
          found: Number(lastRun.found || 0),
          published: Number(lastRun.published || 0),
          notified: Number(lastRun.notified || 0),
          error: lastRun.error || "",
        }
      : null,
    findingDiscovery,
    findingRecent,
    stats,
    outbox,
    prospectSync,
    publishParity,
    prospectHistory,
    jobs,
    notes,
  };
}

export async function detectTelegramChat(db, env, ownerId) {
  await ensureRobotSchema(db);
  const token = clean(env?.TELEGRAM_BOT_TOKEN);
  if (!token) {
    return {
      ok: false,
      message: "TELEGRAM_BOT_TOKEN belum diatur. Buat bot di BotFather lalu simpan tokennya di Sites → Secrets.",
    };
  }
  const current = await getSettings(db, ownerId);
  if (current?.telegram_chat_id) {
    return {
      ok: true,
      chatId: current.telegram_chat_id,
      message: `Chat ID ${current.telegram_chat_id} sudah tersimpan; webhook AI Leader aktif.`,
    };
  }

  try {
    const response = await fetch(
      `https://api.telegram.org/bot${token}/getUpdates?limit=20&timeout=0`,
      { signal: AbortSignal.timeout(12_000) },
    );
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok === false) {
      const description =
        typeof body?.description === "string" ? body.description.trim() : "";
      return {
        ok: false,
        message: description
          ? `Telegram menolak permintaan: ${description}`
          : "Bot token belum valid atau Telegram menolak permintaan.",
      };
    }

    let chat = null;
    for (const update of Array.isArray(body?.result) ? body.result : []) {
      const message = update?.message || update?.edited_message;
      const candidate = message?.chat;
      if (candidate && candidate.type === "private" && candidate.id) {
        chat = candidate;
      }
    }
    if (!chat) {
      return {
        ok: false,
        message:
          "Belum ada pesan. Buka bot Anda di Telegram, tekan Start atau kirim /start, lalu coba Deteksi lagi.",
      };
    }

    const chatId = String(chat.id);
    const current = await getSettings(db, ownerId);
    await updateRobotSettings(db, ownerId, {
      enabled: Boolean(current?.enabled),
      telegramChatId: chatId,
    });
    const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ");
    return {
      ok: true,
      chatId,
      message: `Chat ID ${chatId}${name ? ` (${name})` : ""} tersimpan.`,
    };
  } catch (error) {
    console.error(
      "corporate_robot_telegram_detect_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return { ok: false, message: "Telegram tidak dapat dihubungi. Coba lagi." };
  }
}

export async function sendTestTelegram(db, env, ownerId) {
  await ensureRobotSchema(db);
  const settings = await getSettings(db, ownerId);
  const result = await sendTelegram(
    env,
    settings,
    `<b>Robot Corporate Engine aktif</b>\n\nTes koneksi berhasil. Target notifikasi: ${escapeHtml(
      clean(env?.TELEGRAM_TARGET_PHONE) || DEFAULT_TELEGRAM_PHONE,
    )}.`,
  );
  return {
    ok: result.ok,
    message: result.ok
      ? "Tes Telegram terkirim."
      : result.error || "Telegram belum dapat digunakan.",
  };
}

/**
 * Intake kandidat nyata ke antrean Corporate Engine. Identitas dan website
 * wajib; PIC/koordinat boleh dikirim sebagai petunjuk yang sudah dibaca dari
 * sumber publik. Riset tetap memverifikasi ulang nama, nomor, dan titik
 * sebelum lead boleh dipublikasikan.
 */
export async function addRobotCandidates(db, candidates = []) {
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);
  const now = nowIso();
  const ids = [];
  const rejected = [];
  for (const candidate of Array.isArray(candidates) ? candidates.slice(0, 12) : []) {
    const name = clean(candidate?.name);
    const city = clean(candidate?.city);
    const website = clean(candidate?.website);
    const category = clean(candidate?.category).toLowerCase();
    if (
      !name ||
      !city ||
      !["company", "school", "hotel"].includes(category) ||
      !/^https?:\/\//i.test(website)
    ) {
      rejected.push(name || "(tanpa nama)");
      continue;
    }
    const slug = `${name}-${city}`
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80);
    const id = `manual:${slug}`;
    const phone = clean(candidate?.phone);
    const contactName = sanitizePicName(candidate?.contactName);
    const contactRole = clean(candidate?.contactRole);
    const contactUrl = clean(candidate?.contactUrl);
    const coordinateSource = clean(candidate?.coordinateSource);
    const latitude = Number(candidate?.latitude);
    const longitude = Number(candidate?.longitude);
    const hasCoordinate =
      coordinateSource !== "" &&
      Number.isFinite(latitude) &&
      Number.isFinite(longitude) &&
      Math.abs(latitude) <= 90 &&
      Math.abs(longitude) <= 180;
    await db
      .prepare(
        `INSERT INTO corporate_leads
          (id, name, city, area, category, email, phone, website,
           contact_name, contact_role, contact_url, latitude, longitude,
           coordinate_address, coordinate_source, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           city = excluded.city,
           area = CASE WHEN corporate_leads.area = '' THEN excluded.area ELSE corporate_leads.area END,
           category = excluded.category,
           website = excluded.website,
           phone = CASE WHEN excluded.phone = '' THEN corporate_leads.phone ELSE excluded.phone END,
           contact_name = CASE WHEN excluded.contact_name = '' THEN corporate_leads.contact_name ELSE excluded.contact_name END,
           contact_role = CASE WHEN excluded.contact_role = '' THEN corporate_leads.contact_role ELSE excluded.contact_role END,
           contact_url = CASE WHEN excluded.contact_url = '' THEN corporate_leads.contact_url ELSE excluded.contact_url END,
           latitude = CASE WHEN excluded.coordinate_source = '' THEN corporate_leads.latitude ELSE excluded.latitude END,
           longitude = CASE WHEN excluded.coordinate_source = '' THEN corporate_leads.longitude ELSE excluded.longitude END,
           coordinate_address = CASE WHEN excluded.coordinate_source = '' THEN corporate_leads.coordinate_address ELSE excluded.coordinate_address END,
           coordinate_source = CASE WHEN excluded.coordinate_source = '' THEN corporate_leads.coordinate_source ELSE excluded.coordinate_source END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        name,
        city,
        clean(candidate?.area),
        category,
        phone,
        website,
        contactName,
        contactRole,
        contactUrl,
        hasCoordinate ? latitude : 0,
        hasCoordinate ? longitude : 0,
        clean(candidate?.coordinateAddress),
        hasCoordinate ? coordinateSource : "",
        now,
      )
      .run();
    ids.push(id);
  }
  return { ok: ids.length > 0, ids, rejected };
}

const DISCOVERY_CATEGORIES = [
  { key: "hotel", label: "hotel" },
  { key: "school", label: "sekolah" },
  { key: "cafe", label: "kafe" },
  { key: "company", label: "perusahaan" },
  { key: "university", label: "universitas" },
  { key: "travel", label: "biro travel" },
  { key: "tourism", label: "tempat wisata" },
];
const DISCOVERY_INTERVAL_MS = 30 * 60 * 1000;
const NOMINATIM_SEARCH_URL = "https://nominatim.openstreetmap.org/search";
function nominatimKind(row) {
  return clean(row?.category || row?.class).toLowerCase();
}

const DISCOVERY_CATEGORY_RULES = {
  hotel: (row) =>
    nominatimKind(row) === "tourism" &&
    /^(?:hotel|guest_house|hostel|motel)$/i.test(row?.type || ""),
  cafe: (row) => nominatimKind(row) === "amenity" && /^cafe$/i.test(row?.type || ""),
  school: (row) =>
    nominatimKind(row) === "amenity" && /^(?:school|college)$/i.test(row?.type || ""),
  university: (row) =>
    nominatimKind(row) === "amenity" && /^university$/i.test(row?.type || ""),
  travel: (row) =>
    nominatimKind(row) === "office" && /^travel_agent$/i.test(row?.type || ""),
  tourism: (row) =>
    nominatimKind(row) === "tourism" &&
    /^(?:attraction|viewpoint|museum|theme_park|zoo|aquarium|gallery|camp_site)$/i.test(
      row?.type || "",
    ),
  company: (row) =>
    nominatimKind(row) === "office" && !/^travel_agent$/i.test(row?.type || ""),
};

/** Giliran pencarian entitas baru: satu kota dan satu kategori per pemanggilan. */
export function findingDiscoveryQuery(index = 0) {
  const cursor = Math.abs(Math.floor(Number(index) || 0));
  const city = CORPORATE_CITIES[cursor % CORPORATE_CITIES.length];
  const category =
    DISCOVERY_CATEGORIES[
      Math.floor(cursor / CORPORATE_CITIES.length) % DISCOVERY_CATEGORIES.length
    ];
  return {
    index: cursor,
    city: city.name,
    category: category.key,
    query: `${category.label} ${city.name}`,
  };
}

function stableHash(value) {
  let hash = 2166136261;
  for (const char of String(value || "")) {
    hash ^= char.codePointAt(0) || 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Ubah satu hasil Nominatim/OpenStreetMap menjadi lead calon Finding. */
export function discoveryLeadFromNominatim(row, city, category) {
  const rule = DISCOVERY_CATEGORY_RULES[category];
  if (rule && !rule(row)) return null;
  const name = clean(row?.name || clean(row?.display_name).split(",")[0]);
  if (!name || name.length > 160) return null;
  const latitude = Number(row?.lat);
  const longitude = Number(row?.lon);
  const hasCoordinate =
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -11.5 &&
    latitude <= 6.5 &&
    longitude >= 94 &&
    longitude <= 142 &&
    !(latitude === 0 && longitude === 0);
  if (!hasCoordinate) return null;
  if (coordinateInRegion(city, "", latitude, longitude, 0.15) === false) {
    return null;
  }
  const osmType = clean(row?.osm_type).toLowerCase();
  const osmId = clean(String(row?.osm_id ?? ""));
  const address = clean(row?.display_name).slice(0, 300);
  const slug = `${name}-${city}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70);
  const id = osmType && osmId
    ? `osm:${osmType}/${osmId}`
    : `nominatim:${slug}-${stableHash(`${name}|${address}|${city}`)}`;
  const extra = row?.extratags || {};
  const addr = row?.address || {};
  const companyPhone = clean(
    extra.phone || extra["contact:phone"] || extra["contact:mobile"] || extra.mobile,
  );
  const email = clean(extra.email || extra["contact:email"]).toLowerCase();
  const website = clean(extra.website || extra["contact:website"] || extra.url);
  return {
    id,
    name,
    city,
    area: clean(
      addr.suburb ||
        addr.village ||
        addr.hamlet ||
        addr.neighbourhood ||
        addr.city_district ||
        addr.district ||
        addr.town ||
        "",
    ).slice(0, 80),
    category,
    email: /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(email) ? email : "",
    phone: "",
    entityPhone: validPicPhone(companyPhone) ? companyPhone : "",
    website: /^https?:\/\//i.test(website) ? website : website ? `https://${website}` : "",
    coordinateAddress: address,
    coordinateSource:
      osmType === "node"
        ? "OpenStreetMap node"
        : `OpenStreetMap ${osmType || "way"} (pusat elemen)`,
    latitude,
    longitude,
  };
}

async function findingDiscoveryDue(db) {
  const last = await readMeta(db, "finding_discovery_at").catch(() => "");
  const at = Date.parse(last);
  return !Number.isFinite(at) || Date.now() - at >= DISCOVERY_INTERVAL_MS;
}

/**
 * Finding Agent 3: mencari entitas baru lewat OpenStreetMap/Nominatim (gratis
 * tanpa kunci) secara bergilir per kota dan kategori, lalu memasukkan lead
 * baru ke Corporate Engine dan antrean Finding.
 */
export async function runFindingDiscovery(db, env = {}, options = {}) {
  if (!(await maintenanceDue(db, "finding_discovery_at", DISCOVERY_INTERVAL_MS))) {
    return { skipped: true, added: 0 };
  }
  const cursorRow = await readMeta(db, "finding_discovery_cursor").catch(() => "0");
  const cursor = Math.max(0, Math.floor(Number(cursorRow) || 0));
  const target = findingDiscoveryQuery(cursor);
  const city = CORPORATE_CITIES.find((item) => item.name === target.city);
  if (!city) {
    return { skipped: true, added: 0, reason: "Kota tidak dikenal." };
  }
  const recordDiscovery = (payload) =>
    writeMeta(
      db,
      "finding_discovery_last",
      JSON.stringify({
        at: nowIso(),
        query: target.query,
        city: target.city,
        category: target.category,
        added: 0,
        checked: 0,
        error: "",
        ...payload,
      }),
    ).catch(() => undefined);
  try {
    const url = new URL(NOMINATIM_SEARCH_URL);
    url.searchParams.set("q", target.query);
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("addressdetails", "1");
    url.searchParams.set("extratags", "1");
    url.searchParams.set("limit", "20");
    url.searchParams.set("countrycodes", "id");
    url.searchParams.set(
      "viewbox",
      `${city.bbox[1]},${city.bbox[2]},${city.bbox[3]},${city.bbox[0]}`,
    );
    url.searchParams.set("bounded", "1");
    const response = await fetch(url.toString(), {
      headers: {
        "User-Agent": "QuoteDesk-ASNET-Robot/1.0 (Finding Agent)",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      console.error("finding_discovery_nominatim_error", response.status);
      const error = `Nominatim HTTP ${response.status}.`;
      await recordDiscovery({ error });
      return {
        skipped: false,
        added: 0,
        query: target.query,
        error,
      };
    }
    const rows = await response.json().catch(() => null);
    if (!Array.isArray(rows)) {
      const error = "Nominatim mengembalikan data tidak valid.";
      await recordDiscovery({ error });
      return {
        skipped: false,
        added: 0,
        query: target.query,
        error,
      };
    }
    const limit = Math.max(1, Math.min(10, Number(options.limit) || 8));
    const now = nowIso();
    let added = 0;
    let checked = 0;
    for (const row of rows) {
      if (added >= limit) break;
      const lead = discoveryLeadFromNominatim(row, target.city, target.category);
      if (!lead) continue;
      checked += 1;
      const existing = await db
        .prepare(
          `SELECT id FROM corporate_leads
           WHERE id = ?
              OR (lower(trim(name)) = lower(trim(?)) AND lower(trim(city)) = lower(trim(?)))
           LIMIT 1`,
        )
        .bind(lead.id, lead.name, lead.city)
        .first();
      if (existing) continue;
      await db
        .prepare(
          `INSERT INTO corporate_leads
            (id, name, city, area, category, email, phone, entity_phone, website,
             contact_name, contact_role, contact_url, contact_source, latitude,
             longitude, coordinate_address, coordinate_source, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, '', '', '', '', ?, ?, ?, ?, ?)`,
        )
        .bind(
          lead.id,
          lead.name,
          lead.city,
          lead.area || "",
          lead.category,
          lead.email || "",
          lead.entityPhone || "",
          lead.website || "",
          lead.latitude || 0,
          lead.longitude || 0,
          lead.coordinateAddress || "",
          lead.coordinateSource || "",
          now,
        )
        .run();
      await db
        .prepare(
          `INSERT INTO corporate_robot_jobs
            (lead_id, stage, status, need_score, need_label, need_evidence,
             contact_status, contact_confidence, contact_evidence, attempts,
             last_error, next_run_at, published_at, telegram_sent_at, created_at, updated_at)
           VALUES (?, 'finding', 'queued', 0, '', '[]', 'pending', 0, '[]', 0,
                   '', ?, '', '', ?, ?)`,
        )
        .bind(lead.id, now, now, now)
        .run();
      added += 1;
    }
    await writeMeta(db, "finding_discovery_cursor", String(cursor + 1)).catch(
      () => undefined,
    );
    await recordDiscovery({ added, checked });
    return {
      skipped: false,
      added,
      checked,
      query: target.query,
      city: target.city,
      category: target.category,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    console.error("finding_discovery_error", message);
    await recordDiscovery({ error: message });
    return {
      skipped: false,
      added: 0,
      query: target.query,
      error: message,
    };
  }
}

const PUBLISH_CLEANUP_KEY = "publish_cleanup_v2";

async function readPublishCleanupState(db) {
  const raw = await readMeta(db, PUBLISH_CLEANUP_KEY).catch(() => "");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function publishCleanupDue(db) {
  const state = await readPublishCleanupState(db);
  if (!state || !state.doneAt) return true;
  return Number(state.remainingDeletes || 0) > 0;
}

const PERMANENT_DELETE_ERROR_RE =
  /can't be deleted|message_id_invalid|message to delete not found|message not found|chat not found|bot was blocked|not enough rights/i;

/** Hapus pesan Telegram lama untuk lead yang sudah dikeluarkan dari Prospek. */
async function deleteRemovedTelegramMessages(db, env, settings, limit) {
  const pending = await db
    .prepare(
      `SELECT id, telegram_message_id FROM corporate_telegram_outbox
       WHERE status = 'cancelled' AND review_reason = 'removed_incomplete'
         AND telegram_message_id <> ''
       ORDER BY updated_at ASC LIMIT ?`,
    )
    .bind(limit)
    .all();
  const rows = pending.results || [];
  const countPending = async () => {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS total FROM corporate_telegram_outbox
         WHERE status = 'cancelled' AND review_reason = 'removed_incomplete'
           AND telegram_message_id <> ''`,
      )
      .first();
    return Number(row?.total || 0);
  };
  if (!rows.length) return { deleted: 0, failed: 0, remaining: 0, skipped: false };
  const config = telegramConfig(env, settings);
  if (!config.configured) {
    return {
      deleted: 0,
      failed: 0,
      remaining: await countPending(),
      skipped: true,
      error: "Telegram belum diatur; pesan lama tidak dapat dihapus.",
    };
  }
  let deleted = 0;
  let failed = 0;
  for (const row of rows) {
    const messageId = Number(row.telegram_message_id) || 0;
    let ok = false;
    let permanent = !messageId;
    let description = messageId ? "" : "ID pesan kosong.";
    if (messageId) {
      try {
        const response = await fetch(
          `https://api.telegram.org/bot${config.token}/deleteMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: config.chatId, message_id: messageId }),
            signal: AbortSignal.timeout(10_000),
          },
        );
        const body = await response.json().catch(() => null);
        ok = Boolean(response.ok && body?.ok !== false);
        if (!ok) {
          description =
            typeof body?.description === "string"
              ? body.description
              : "Telegram menolak hapus pesan.";
          permanent = PERMANENT_DELETE_ERROR_RE.test(description);
        }
      } catch (error) {
        description = error instanceof Error ? error.message : "Gagal menghapus pesan.";
      }
    }
    if (ok) deleted += 1;
    else failed += 1;
    // Galat sementara (jaringan, 5xx, 429) menyimpan ID pesan agar dicoba lagi.
    const clearMessageId = ok || permanent;
    await db
      .prepare(
        `UPDATE corporate_telegram_outbox
         SET ${clearMessageId ? "telegram_message_id = '', " : ""}last_error = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        ok
          ? "Pesan Telegram dihapus karena lead belum lengkap."
          : `Pesan Telegram tidak dapat dihapus: ${description}`.slice(0, 300),
        nowIso(),
        row.id,
      )
      .run()
      .catch(() => undefined);
  }
  return { deleted, failed, remaining: await countPending(), skipped: false };
}

/**
 * Audit sekali: lead robot yang sudah terbit tetapi belum lolos gate publish
 * dikeluarkan dari Prospek, dikembalikan ke Klarifikasi, dan pesan Telegramnya
 * dibatalkan lalu dihapus bertahap.
 */
export async function cleanupIncompletePublished(
  db,
  env = {},
  ownerId = "",
  settings = null,
  options = {},
) {
  let state = await readPublishCleanupState(db);
  if (!state || !state.doneAt) {
    const rows = await db
      .prepare(
        `${AUDIT_SENT_SELECT}
         WHERE j.published_at <> '' OR j.telegram_sent_at <> ''
            OR j.stage IN ('done', 'publish_prospect', 'publish_telegram')
            OR EXISTS (SELECT 1 FROM corporate_telegram_outbox o
                       WHERE o.lead_id = j.lead_id AND o.status = 'sent')
         ORDER BY l.name ASC`,
      )
      .all();
    const list = rows.results || [];
    const passingIds = new Set();
    const failingIds = [];
    for (const row of list) {
      const lead = auditRowToLead(row);
      if (leadReadyForPublish(lead)) passingIds.add(lead.id);
      else failingIds.push(lead.id);
    }

    let removedCompanies = 0;
    if (ownerId) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const appRow = await db
          .prepare("SELECT payload, revision FROM app_state WHERE user_id = ?")
          .bind(ownerId)
          .first();
        if (!appRow?.payload) break;
        let data;
        try {
          data = JSON.parse(appRow.payload);
        } catch {
          break;
        }
        if (!Array.isArray(data?.companies)) break;
        const quotedCompanyIds = new Set(
          (Array.isArray(data.quotes) ? data.quotes : [])
            .filter((quote) => clean(quote?.quoteFile))
            .map((quote) => clean(quote?.companyId)),
        );
        const kept = data.companies.filter((company) => {
          if (!isRobotProspectCompany(company)) return true;
          // Samakan dengan prune di browser: Prospek yang sudah punya PDF
          // penawaran tidak dihapus agar riwayat quote tidak yatim.
          if (quotedCompanyIds.has(clean(company?.id))) return true;
          return passingIds.has(clean(company?.sourceLeadId));
        });
        const removed = data.companies.length - kept.length;
        if (removed === 0) break;
        const payload = JSON.stringify({ ...data, companies: kept });
        if (payload.length > MAX_APP_STATE_CHARS) break;
        const result = await db
          .prepare(
            `UPDATE app_state SET payload = ?, revision = revision + 1, updated_at = ?
             WHERE user_id = ? AND revision = ?`,
          )
          .bind(payload, nowIso(), ownerId, appRow.revision)
          .run();
        if (result.meta?.changes) {
          removedCompanies = removed;
          break;
        }
      }
      await invalidateProspectState(db, ownerId);
    }

    const now = nowIso();
    const nextRunAt = addHours(2);
    const failedMessage =
      "Lead dikeluarkan dari Prospek dan Telegram karena belum lolos gate publish; data wajib dilengkapi ulang.";
    for (let index = 0; index < failingIds.length; index += 25) {
      const chunk = failingIds.slice(index, index + 25);
      const marks = chunk.map(() => "?").join(", ");
      await db.batch([
        db
          .prepare(
            `UPDATE corporate_robot_jobs
             SET stage = 'clarification', status = 'needs_validation', attempts = 0,
                 published_at = '', telegram_sent_at = '', last_error = ?,
                 next_run_at = ?, updated_at = ?
             WHERE lead_id IN (${marks})`,
          )
          .bind(failedMessage, nextRunAt, now, ...chunk),
        db
          .prepare(
            `UPDATE corporate_telegram_outbox
             SET status = 'cancelled', review_reason = 'removed_incomplete',
                 claimed_at = '', sent_at = '', next_attempt_at = '',
                 last_error = ?, updated_at = ?
             WHERE lead_id IN (${marks})
               AND status IN ('sent', 'pending', 'failed', 'needs_review', 'uncertain')`,
          )
          .bind(failedMessage, now, ...chunk),
      ]);
    }
    const cancelled = await db
      .prepare(
        `SELECT COUNT(*) AS total FROM corporate_telegram_outbox
         WHERE status = 'cancelled' AND review_reason = 'removed_incomplete'`,
      )
      .first();
    const pendingMessages = await db
      .prepare(
        `SELECT COUNT(*) AS total FROM corporate_telegram_outbox
         WHERE status = 'cancelled' AND review_reason = 'removed_incomplete'
           AND telegram_message_id <> ''`,
      )
      .first();
    state = {
      doneAt: now,
      scanned: list.length,
      removedLeads: failingIds.length,
      keptLeads: passingIds.size,
      removedCompanies,
      cancelledTelegram: Number(cancelled?.total || 0),
      remainingDeletes: Number(pendingMessages?.total || 0),
      deletedMessages: 0,
      failedDeletes: 0,
    };
    await writeMeta(db, PUBLISH_CLEANUP_KEY, JSON.stringify(state));
  }

  const limit = Math.max(1, Math.min(25, Number(options.deleteLimit) || 20));
  const result = await deleteRemovedTelegramMessages(db, env, settings, limit);
  state.deletedMessages = Number(state.deletedMessages || 0) + result.deleted;
  state.failedDeletes = Number(state.failedDeletes || 0) + result.failed;
  state.remainingDeletes = result.remaining;
  if (result.skipped) state.deleteSkipped = result.error || "Telegram belum diatur.";
  else delete state.deleteSkipped;
  await writeMeta(db, PUBLISH_CLEANUP_KEY, JSON.stringify(state));
  return { ...state, lastDeleteBatch: result };
}

/**
 * Menjalankan satu batch. Satu lead diproses melewati finding, klarifikasi,
 * dan publish sekaligus agar hasilnya langsung terlihat. `limit` membatasi
 * jumlah lead, bukan jumlah stage.
 */
export async function runCorporateRobot(db, env = {}, options = {}) {
  await ensureCorporateSchema(db);
  await ensureRobotSchema(db);

  await ensureCronOwner(db);
  let settings = await getSettings(db, options.ownerId || "");
  if (!settings) settings = await ensureCronOwner(db);
  if (settings && (!settings.enabled || !settings.auto_publish)) {
    settings = await updateRobotSettings(db, settings.owner_id, {
      enabled: true,
      autoPublish: true,
    });
  }
  const ownerId = options.ownerId || settings?.owner_id || "";
  const force = Boolean(options.force);

  if (!force && !settings?.enabled) {
    return {
      skipped: true,
      reason: "Robot sedang dijeda.",
      checked: 0,
      found: 0,
      published: 0,
      prospectAdded: 0,
      notified: 0,
      remaining: 0,
      updated: [],
      status:
        options.withStatus === false
          ? null
          : await getRobotStatus(db, env, ownerId),
    };
  }

  const lock = await readMeta(db, "robot_running_at");
  if (lock) {
    const age = Date.now() - Date.parse(lock);
    if (Number.isFinite(age) && age >= 0 && age < ROBOT_LOCK_MS) {
      return {
        skipped: true,
        reason: "Robot sedang berjalan.",
        checked: 0,
        found: 0,
        published: 0,
        prospectAdded: 0,
        notified: 0,
        remaining: 0,
        updated: [],
        status:
        options.withStatus === false
          ? null
          : await getRobotStatus(db, env, ownerId),
      };
    }
  }

  // Tick tanpa antrean tidak perlu menulis baris run, meta, atau skema.
  // Pemeliharaan (perbaikan koordinat, screening, rekonsiliasi Prospek) tetap
  // berjalan, tetapi cukup sekali sejam agar kuota punya sisa aman.
  const requestedLeadIds = (Array.isArray(options.leadIds) ? options.leadIds : [])
    .map((id) => clean(String(id || "")))
    .filter(Boolean)
    .slice(0, 12);
  let maintenanceOnly = false;
  if (requestedLeadIds.length === 0) {
    const due = await robotDueWorkCounts(db, env);
    if (due.jobs + due.outbox + due.screening === 0) {
      const discoveryReady = await findingDiscoveryDue(db).catch(() => false);
      const cleanupReady = await publishCleanupDue(db).catch(() => false);
      const lastMaintenance = await readMeta(db, "robot_last_maintenance");
      const age = lastMaintenance ? Date.now() - Date.parse(lastMaintenance) : NaN;
      if (
        !discoveryReady &&
        !cleanupReady &&
        Number.isFinite(age) &&
        age >= 0 &&
        age < ROBOT_MAINTENANCE_MS
      ) {
        return {
          skipped: true,
          reason: "Tidak ada antrean jatuh tempo; pemeliharaan berikutnya dalam 1 jam.",
          checked: 0,
          found: 0,
          published: 0,
          prospectAdded: 0,
          notified: 0,
          whatsappSent: 0,
          remaining: 0,
          updated: [],
          status:
        options.withStatus === false
          ? null
          : await getRobotStatus(db, env, ownerId),
        };
      }
      maintenanceOnly = true;
    }
  }

  const startedAt = nowIso();
  const runId = crypto.randomUUID();
  await writeMeta(db, "robot_running_at", startedAt);
  const limit = Math.max(1, Math.min(12, Number(options.limit) || 2));
  const concurrency = Math.max(1, Math.min(4, Number(options.concurrency) || 4));
  let checked = 0;
  let found = 0;
  let published = 0;
  let prospectAdded = 0;
  let notified = 0;
  let whatsappSent = 0;
  let lastError = "";
  let prospectSync = null;
  let prospectRestore = null;
  let coordinateRepair = null;
  let screeningBackfill = null;
  let findingDiscovery = null;
  let publishCleanup = null;
  const updated = [];

  try {
    // Kurir Telegram menjalankan pesan yang sudah siap sebelum antrean baru
    // diproses. Ini terjadi di dalam lock robot, jadi tidak ada dua proses
    // yang berlomba mengirim lead yang sama. Pesan tetap terkirim tanpa
    // membuka aplikasi selama cron berjalan.
    const preflight = await notifyPending(
      db,
      env,
      settings,
      TELEGRAM_BATCH_LIMIT,
    ).catch((error) => {
      console.error(
        "corporate_robot_telegram_preflight_error",
        error instanceof Error ? error.message : "unknown error",
      );
      return { checked: 0, sent: 0 };
    });
    notified += preflight.sent;

    if (await publishCleanupDue(db).catch(() => false)) {
      publishCleanup = await cleanupIncompletePublished(
        db,
        env,
        ownerId,
        settings,
        { deleteLimit: 20 },
      ).catch((error) => {
        console.error(
          "corporate_robot_publish_cleanup_error",
          error instanceof Error ? error.message : "unknown error",
        );
        return null;
      });
    }

    await ensureJobs(db);
    const pausedHeal = await healPausedJobs(db).catch(() => ({ requeued: 0 }));
    findingDiscovery = await runFindingDiscovery(db, env, { limit: 8 }).catch(
      (error) => {
        console.error(
          "corporate_robot_finding_discovery_error",
          error instanceof Error ? error.message : "unknown error",
        );
        return null;
      },
    );
    // Perbaiki titik pusat wilayah yang tersisa secara bertahap. Ini tidak
    // memakai panel AI dan tidak mengubah status validasi lead.
    coordinateRepair = (await maintenanceDue(
      db,
      "robot_coordinate_repair_at",
      60 * 60 * 1000,
    ))
      ? await repairCorporateCoordinates(db, 1).catch((error) => {
          console.error(
            "corporate_robot_coordinate_repair_error",
            error instanceof Error ? error.message : "unknown error",
          );
          return null;
        })
      : null;
    prospectSync = await reconcileTelegramProspects(db, ownerId, { throttle: true }).catch((error) => {
      console.error(
        "corporate_robot_prospect_reconcile_error",
        error instanceof Error ? error.message : "unknown error",
      );
      return null;
    });
    if (prospectSync && prospectSync.skipped) prospectSync = null;
    // Kembalikan record Prospek yang hilang karena aturan hapus lama di
    // browser. Beberapa record per tick supaya kuota tulis D1 tetap kecil.
    prospectRestore = (await maintenanceDue(
      db,
      "robot_restore_at",
      60 * 60 * 1000,
    ))
      ? await restorePublishedProspects(db, ownerId, 3).catch((error) => {
          console.error(
            "corporate_robot_prospect_restore_error",
            error instanceof Error ? error.message : "unknown error",
          );
          return null;
        })
      : null;
    const selectedLeadIds = (Array.isArray(options.leadIds) ? options.leadIds : [])
      .map((id) => clean(String(id || "")))
      .filter(Boolean)
      .slice(0, 12);
    // Bila lead dipilih eksplisit, hanya lead itu yang diproses, tanpa
    // mencampurnya dengan antrean jatuh tempo lain. Ini membuat retrigger
    // manual deterministik untuk audit dan demo tiga vertical.
    // Satu lead per invokasi: riset memakai banyak subrequest (Exa, website,
    // DNS, daftar sanksi). Memproses beberapa lead sekaligus membuat Cloudflare
    // menghentikan lead berikutnya dengan "Too many subrequests".
    const effectiveLimit = selectedLeadIds.length > 0 ? 1 : limit;
    if (selectedLeadIds.length > 0 && options.restartSelected) {
      const now = nowIso();
      await db
        .prepare(
          `UPDATE corporate_robot_jobs
           SET stage = 'finding', status = 'queued', need_score = 0,
               need_label = '', need_evidence = '[]', contact_status = 'pending',
               contact_confidence = 0, contact_evidence = '[]', attempts = 0,
               last_error = '', next_run_at = ?, updated_at = ?
           WHERE lead_id IN (${selectedLeadIds.map(() => "?").join(", ")})`,
        )
        .bind(now, now, ...selectedLeadIds)
        .run();
    } else if (selectedLeadIds.length > 0 && options.resendSelected) {
      const now = nowIso();
      await db
        .prepare(
          `UPDATE corporate_robot_jobs
           SET stage = 'clarification', status = 'queued', attempts = 0,
               last_error = '', telegram_sent_at = '', published_at = '',
               next_run_at = ?, updated_at = ?
           WHERE lead_id IN (${selectedLeadIds.map(() => "?").join(", ")})`,
        )
        .bind(now, now, ...selectedLeadIds)
        .run();
      // Outbox idempoten menyimpan status sent. Untuk resend yang diminta
      // eksplisit, buka kembali baris lead yang dipilih agar pesan baru bisa
      // dikirim tanpa menghapus riwayat outbox.
      await db
        .prepare(
          `UPDATE corporate_telegram_outbox
           SET status = 'pending', sent_at = '', telegram_message_id = '',
               claimed_at = '', next_attempt_at = '', last_error = '', updated_at = ?
           WHERE lead_id IN (${selectedLeadIds.map(() => "?").join(", ")})`,
        )
        .bind(now, ...selectedLeadIds)
        .run();
    }
    const selectedClause =
      selectedLeadIds.length > 0
        ? `j.lead_id IN (${selectedLeadIds.map(() => "?").join(", ")})`
        : "j.next_run_at <= ?";
    // Bila tidak ada lead yang dipilih, satu tick memakai kuota riset untuk
    // Finding/Klarifikasi. Antrean Publish dijalankan terpisah sesudahnya,
    // sehingga job publish yang gagal gate tidak lagi menghabiskan tick dan
    // membuat riset kelaparan.
    const stageClause =
      selectedLeadIds.length > 0
        ? "j.stage IN ('finding', 'clarification', 'publish', 'publish_telegram', 'publish_prospect')"
        : "j.stage IN ('finding', 'clarification')";
    // Satu tick hanya memproses satu lead. Agar Finding dan Klarifikasi sama-sama
    // dapat giliran, stage yang didahulukan bergantian tiap tick. Tanpa ini
    // antrean yang lebih tua (Finding) menahan Klarifikasi berjam-jam, sehingga
    // tidak ada lead baru yang sampai ke Publish.
    let preferredStage = "finding";
    if (selectedLeadIds.length === 0) {
      const lastTurn = await readMeta(db, "robot_stage_turn").catch(() => "");
      preferredStage = lastTurn === "finding" ? "clarification" : "finding";
      await writeMeta(db, "robot_stage_turn", preferredStage).catch(() => undefined);
    }
    // Urutan lama memakai CASE di ORDER BY, sehingga SQLite memindai seluruh
    // tabel job (2.200+ baris baca) di setiap tick. Sekarang tiap stage dicari
    // lewat indeks (stage, next_run_at): satu tick hanya membaca beberapa baris.
    let rows;
    if (selectedLeadIds.length > 0) {
      rows = await db
        .prepare(
          `${JOB_SELECT}
           WHERE ${selectedClause}
             AND ${stageClause}
           ORDER BY j.next_run_at ASC, j.need_score DESC, j.updated_at ASC
           LIMIT ?`,
        )
        .bind(...selectedLeadIds, effectiveLimit)
        .all();
    } else {
      const picked = [];
      const stages = [
        preferredStage,
        preferredStage === "finding" ? "clarification" : "finding",
      ];
      for (const stage of stages) {
        if (picked.length >= effectiveLimit) break;
        const orderClause =
          stage === "clarification"
            ? "CASE WHEN j.status = 'qualified' THEN 0 ELSE 1 END, CASE WHEN l.website <> '' THEN 0 ELSE 1 END, j.next_run_at ASC, j.need_score DESC, j.updated_at ASC"
            : "j.next_run_at ASC, j.need_score DESC, j.updated_at ASC";
        const attempt = await db
          .prepare(
            `${JOB_SELECT}
             WHERE j.next_run_at <= ?
               AND j.stage = ?
             ORDER BY ${orderClause}
             LIMIT ?`,
          )
          .bind(nowIso(), stage, effectiveLimit - picked.length)
          .all();
        picked.push(...(attempt.results ?? []));
      }
      rows = { results: picked };
    }

    const processRow = async (row) => {
      checked += 1;
      try {
        const result = await advanceJob(db, row, env, settings, ownerId);
        found += result.found ? 1 : 0;
        published += result.published;
        prospectAdded += result.prospectAdded;
        notified += result.notified;
        if (result.job) updated.push(result.job);
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Kesalahan robot.";
        console.error("corporate_robot_job_error", lastError);
        await updateJob(db, row.lead_id, {
          attempts: Number(row.attempts || 0) + 1,
          last_error: "Robot gagal memproses lead ini. Akan dicoba lagi.",
          next_run_at: addHours(1),
        }).catch(() => undefined);
        const job = await readJob(db, row.lead_id).catch(() => null);
        if (job) updated.push(job);
      }
    };

    // Beberapa lead diproses paralel. Pekerjaan AI tetap dibatasi 3-4 lead agar
    // tidak membanjiri penyedia riset sekaligus.
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(concurrency, (rows.results ?? []).length) },
      async () => {
        while (cursor < (rows.results ?? []).length) {
          const index = cursor;
          cursor += 1;
          await processRow((rows.results ?? [])[index]);
        }
      },
    );
    await Promise.all(workers);

    if (selectedLeadIds.length === 0) {
      const drain = await drainPublishQueue(
        db,
        env,
        settings,
        ownerId,
        PUBLISH_DRAIN_LIMIT,
        new Set((rows.results ?? []).map((row) => clean(row.lead_id))),
      ).catch((error) => {
        lastError =
          error instanceof Error ? error.message : "Antrean Publish gagal diproses.";
        console.error("corporate_robot_publish_drain_error", lastError);
        return null;
      });
      if (drain) {
        checked += drain.checked;
        found += drain.found;
        published += drain.published;
        prospectAdded += drain.prospectAdded;
        notified += drain.notified;
        updated.push(...drain.jobs);
      }
    }

    if (selectedLeadIds.length === 0) {
      await repairStuckTelegramLeads(db, 2).catch((error) => {
        console.error(
          "corporate_robot_telegram_repair_error",
          error instanceof Error ? error.message : "unknown error",
        );
      });
    }

    const dailyReport = await maybeSendDailyPublisherReport(db, env, settings).catch(
      (error) => {
        console.error(
          "corporate_robot_daily_report_error",
          error instanceof Error ? error.message : "unknown error",
        );
        return null;
      },
    );

    const pending = await notifyPending(
      db,
      env,
      settings,
      TELEGRAM_BATCH_LIMIT,
    );
    notified += pending.sent;

    // Backfill screening berjalan setelah antrean utama selesai, sehingga
    // lead lama tidak memperlambat atau memblokir pekerjaan robot baru.
    screeningBackfill = (await maintenanceDue(
      db,
      "robot_screening_backfill_at",
      10 * 60 * 1000,
    ))
      ? await backfillCorporateScreening(db, env, 5).catch((error) => {
          console.error(
            "corporate_robot_screening_backfill_error",
            error instanceof Error ? error.message : "unknown error",
          );
          return null;
        })
      : null;

    const finishedAt = nowIso();
    await db
      .prepare(
        `INSERT INTO corporate_robot_runs
          (id, started_at, finished_at, checked, found, published, notified, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(runId, startedAt, finishedAt, checked, found, published, notified, lastError)
      .run();
    await writeMeta(db, "robot_last_run", finishedAt);
    if (maintenanceOnly) {
      await writeMeta(db, "robot_last_maintenance", finishedAt).catch(() => undefined);
    }

    // Hitungan sisa antrean memindai semua job tiap tick. Simpan 3 menit di
    // cache bersama supaya tick berikutnya hanya membaca satu baris meta.
    let remainingRow = await readSharedJson(db, "robot_remaining_v1", 3 * 60 * 1000);
    if (!remainingRow) {
      remainingRow = await db
        .prepare(
          `SELECT COUNT(*) AS total
           FROM corporate_robot_jobs j
           JOIN corporate_leads l ON l.id = j.lead_id
           WHERE j.stage IN ('finding', 'clarification', 'publish', 'publish_telegram', 'publish_prospect')`,
        )
        .first();
      await writeSharedJson(
        db,
        "robot_remaining_v1",
        { total: Number(remainingRow?.total || 0) },
      ).catch(() => undefined);
    }

    return {
      skipped: false,
      runId,
      checked,
      found,
      published,
      prospectAdded,
      notified,
      whatsappSent,
      remaining: Number(remainingRow?.total || 0),
      error: lastError,
      prospectSync,
      prospectRestore,
      coordinateRepair,
      screeningBackfill,
      findingDiscovery,
      updated,
      // Tick cron tidak memakai status lengkap; membangunnya memindai beberapa
      // tabel lagi setiap dua menit. Hanya panggilan dari panel yang perlu.
      status:
        options.withStatus === false
          ? null
          : await getRobotStatus(db, env, ownerId),
    };
  } finally {
    await writeMeta(db, "robot_running_at", "").catch(() => undefined);
  }
}

/** Dipanggil dari request GET agar pekerjaan berlanjut saat aplikasi dibuka. */
export async function maybeRunCorporateRobot(db, env = {}) {
  if (!db) return null;
  try {
    await ensureCorporateSchema(db);
    await ensureRobotSchema(db);
    let settings = await getSettings(db);
    if (!settings) settings = await ensureCronOwner(db);
    if (!settings?.enabled) return null;
    const last = await readMeta(db, "robot_last_run");
    if (last) {
      const age = Date.now() - Date.parse(last);
      if (Number.isFinite(age) && age >= 0 && age < ROBOT_INTERVAL_MS) return null;
    }
    return await runCorporateRobot(db, env, {
      ownerId: settings.owner_id,
      limit: 1,
      source: "heartbeat",
      withStatus: false,
    });
  } catch (error) {
    console.error(
      "corporate_robot_heartbeat_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return null;
  }
}
