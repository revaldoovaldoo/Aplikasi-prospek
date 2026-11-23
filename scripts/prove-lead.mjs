#!/usr/bin/env node
/**
 * Bukti end-to-end satu lead robot sampai masuk Prospek.
 * Jalankan begitu situs hidup lagi (kuota baca D1 direset 1 Desember 2026).
 *
 *   ROBOT_COOKIE='<header Cookie sesi login>' node scripts/prove-lead.mjs
 *   ROBOT_COOKIE='...' node scripts/prove-lead.mjs --restart --retry-telegram
 *
 * Variabel lingkungan:
 *   ROBOT_COOKIE     wajib, salin header Cookie dari DevTools (request /api/corporate/robot)
 *   ROBOT_SITE_URL   default URL preview
 *   ROBOT_LEAD_ID    default osm:node/4248093447
 *   ROBOT_ATTEMPTS   jumlah percobaan robot (default 6)
 *   ROBOT_PAUSE_MS   jeda antar percobaan (default 20000)
 *
 * Flag:
 *   --restart          mulai dari stage finding (riset ulang penuh)
 *   --retry-telegram   kirim ulang outbox setelah lead masuk Prospek
 *
 * Exit: 0 bukti lengkap, 2 situs masih dijeda kuota, 3 sesi kedaluwarsa,
 *       4 belum masuk Prospek setelah semua percobaan.
 */
const site = (
  process.env.ROBOT_SITE_URL ||
  "https://site-112732548e6d4039b0803f571aea6817.freebuff.page"
).replace(/\/+$/, "");
const cookie = (process.env.ROBOT_COOKIE || "").trim();
const leadId = (process.env.ROBOT_LEAD_ID || "osm:node/4248093447").trim();
const attempts = Math.max(1, Number(process.env.ROBOT_ATTEMPTS || 6));
const pauseMs = Math.max(0, Number(process.env.ROBOT_PAUSE_MS || 20000));
const restart = process.argv.includes("--restart");
const retryTelegram = process.argv.includes("--retry-telegram");

if (!cookie) {
  console.error(
    "ROBOT_COOKIE belum diisi. Buka aplikasi, salin header Cookie (DevTools → Network → request /api/corporate/robot), lalu jalankan ulang.",
  );
  process.exit(1);
}

const headers = {
  "content-type": "application/json",
  accept: "application/json",
  origin: site,
  cookie,
};

async function call(path, init = {}) {
  const response = await fetch(`${site}${path}`, { ...init, headers });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { status: response.status, body };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printLead(attempt, result) {
  const updated = Array.isArray(result?.updated) ? result.updated : [];
  const job = updated.find((item) => item?.lead?.id === leadId) || updated[0] || null;
  const lead = job?.lead || {};
  console.log(
    `[${attempt}/${attempts}] stage=${job?.stage || "-"} status=${job?.status || "-"} ` +
      `validasi=${lead.validationStatus || "-"} email=${lead.email || "-"} ` +
      `prospek+${result?.prospectAdded ?? 0} telegram+${result?.notified ?? 0}`,
  );
  if (job?.lastError) console.log(`         catatan: ${job.lastError}`);
  return job;
}

// Lead dilihat dari Prospek, bukan hanya dari job, supaya bukti benar-benar
// berarti "masuk ke daftar Prospek".
async function prospectHoldsLead() {
  const { status, body } = await call("/api/corporate/robot", { method: "GET" });
  if (status !== 200) return { status, inProspect: null, count: null };
  return {
    status,
    inProspect: Number(body?.prospectSync?.inProspect ?? NaN),
    count: Number(body?.stats?.total ?? NaN),
    prospectSync: body?.prospectSync || null,
  };
}

let lastJob = null;
for (let attempt = 1; attempt <= attempts; attempt += 1) {
  const { status, body } = await call("/api/corporate/robot/run", {
    method: "POST",
    body: JSON.stringify({
      leadIds: [leadId],
      ...(restart && attempt === 1 ? { restart: true } : {}),
    }),
  });
  if (status === 429) {
    console.error(
      "Situs masih dijeda platform (kuota hosting habis). Tunggu reset 1 Desember 2026 atau naikkan allowance, lalu jalankan lagi.",
    );
    process.exit(2);
  }
  if (status === 401) {
    console.error("Sesi tidak berlaku (401). Salin ulang ROBOT_COOKIE dari sesi login yang aktif.");
    process.exit(3);
  }
  if (status !== 200) {
    console.error(`Robot gagal (${status}): ${body?.error || JSON.stringify(body)}`);
  } else {
    lastJob = printLead(attempt, body) || lastJob;
  }

  const prospect = await prospectHoldsLead();
  if (prospect.status === 429) {
    console.error("Situs dijeda platform saat membaca status; hentikan percobaan.");
    process.exit(2);
  }
  if (Number.isFinite(prospect.inProspect)) {
    console.log(`         Prospek tercatat: inProspect=${prospect.inProspect} total=${prospect.count}`);
  }
  if (lastJob?.stage === "done" && lastJob?.publishedAt) {
    console.log(`\nLead ${leadId} selesai di Tim Publish: masuk Prospek pada ${lastJob.publishedAt}.`);
    break;
  }
  if (attempt < attempts) await sleep(pauseMs);
}

const final = await prospectHoldsLead();
const reasons = final.prospectSync?.reasons || [];
const target = reasons.find((item) => item?.leadId === leadId);
if (final.status === 200) {
  console.log(
    `\nRingkasan: inProspect=${final.inProspect} total=${final.count}` +
      (target ? `\nAlasan belum masuk: ${target.reason}` : ""),
  );
}

if (retryTelegram && final.status === 200) {
  const { status, body } = await call("/api/corporate/robot/telegram/retry", {
    method: "POST",
    body: JSON.stringify({ includeUncertain: true }),
  });
  console.log(`\nRetry Telegram (${status}): ${JSON.stringify(body)}`);
}

if (lastJob?.stage === "done" && lastJob?.publishedAt) process.exit(0);
if (target) console.log(`\nBelum masuk Prospek: ${target.reason}`);
process.exit(4);
