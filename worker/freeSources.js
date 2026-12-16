/**
 * Sumber riset gratis untuk Tim Klarifikasi.
 *
 * Semua sumber di sini gratis dan tidak memakai kartu kredit. AI tidak
 * mencari sendiri: AI hanya membaca teks yang dikirim sumber di bawah ini,
 * lalu mengisi kolom yang sudah ditentukan (schema panel).
 *
 * Urutan: Serper (Google, 2.500 pencarian sekali daftar) -> Tavily (1.000
 * pencarian/bulan) -> Firecrawl (1.000 kredit/bulan, juga bisa tanpa kunci).
 * Halaman dibaca dengan fetch biasa; Firecrawl dipakai bila fetch biasa gagal.
 * OpenStreetMap (Nominatim) selalu tersedia tanpa kunci dan dipakai untuk
 * nomor perusahaan.
 *
 * Cadangan DuckDuckGo sudah dibuang: server DuckDuckGo selalu menolak
 * permintaan robot (HTTP 202), jadi tidak berguna.
 */

import { askRobotLLM, robotLlmReady } from "./llm.js";
import { isMobilePhone, selectPicPhones } from "./phone.js";

const SERPER_URL = "https://google.serper.dev/search";
const TAVILY_URL = "https://api.tavily.com/search";
const FIRECRAWL_URL = "https://api.firecrawl.dev/v2/scrape";
const FIRECRAWL_SEARCH_URL = "https://api.firecrawl.dev/v2/search";
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const SERPER_MAPS_URL = "https://google.serper.dev/maps";
const USER_AGENT =
  "QuoteDesk-ASNET-Robot/1.0 (+https://ispmanagement.pane-asnet.workers.dev)";

// Cache kecil per isolate: satu tick memakai tiga agen yang sering membuka
// halaman yang sama, jadi pembacaan halaman tidak diulang.
const pageCache = new Map();
const PAGE_CACHE_TTL_MS = 20 * 60 * 1000;
const PAGE_CACHE_MAX = 40;

export function clean(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function secret(env, name) {
  const value = env?.[name];
  return typeof value === "string" ? value.trim() : "";
}

export function freeSourcesStatus(env = {}) {
  return {
    serper: Boolean(secret(env, "SERPER_API_KEY")),
    tavily: Boolean(secret(env, "TAVILY_API_KEY")),
    // Google Maps lewat kunci Serper: sumber nomor kantor dan koordinat.
    maps: Boolean(secret(env, "SERPER_API_KEY")),
    // sini.id (data AHU): nomor kantor, website, e-mail, alamat.
    sini: true,
    // Pembacaan halaman kontak lebih dalam (website -> Firecrawl -> AI).
    deepContact: true,
    // Firecrawl tetap aktif tanpa kunci (mode tanpa kunci dibatasi pemiliknya).
    firecrawl: true,
    firecrawlKeySet: Boolean(secret(env, "FIRECRAWL_API_KEY")),
    osm: true,
  };
}

export function freeSearchConfigured() {
  // Firecrawl bisa dipakai tanpa kunci, jadi pencarian gratis selalu ada.
  return true;
}

function stripHtml(html) {
  return clean(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&#\d+;/g, " "),
  );
}

async function serperSearch(env, query, numResults) {
  const response = await fetch(SERPER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": secret(env, "SERPER_API_KEY"),
    },
    body: JSON.stringify({ q: query, gl: "id", hl: "id", num: numResults }),
    signal: AbortSignal.timeout(12_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    console.error("free_search_serper_error", response.status);
    return { results: [], error: `Serper HTTP ${response.status}.` };
  }
  const results = (data?.organic || [])
    .map((item) => ({
      title: clean(item.title),
      url: clean(item.link),
      snippet: clean(item.snippet),
    }))
    .filter((item) => item.url);
  return { results, error: "" };
}

async function tavilySearch(env, query, numResults) {
  const response = await fetch(TAVILY_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${secret(env, "TAVILY_API_KEY")}`,
    },
    body: JSON.stringify({
      query,
      max_results: numResults,
      search_depth: "basic",
      include_answer: false,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    console.error("free_search_tavily_error", response.status);
    return { results: [], error: `Tavily HTTP ${response.status}.` };
  }
  const results = (data?.results || [])
    .map((item) => ({
      title: clean(item.title),
      url: clean(item.url),
      snippet: clean(item.content).slice(0, 700),
    }))
    .filter((item) => item.url);
  return { results, error: "" };
}

/**
 * Pencarian Firecrawl. Tanpa FIRECRAWL_API_KEY permintaan tetap dikirim;
 * Firecrawl mengizinkannya tanpa kunci dengan batas laju lebih ketat.
 * Potongan hasil Firecrawl sering sudah memuat nomor telepon halaman.
 */
async function firecrawlSearch(env, query, numResults) {
  const key = secret(env, "FIRECRAWL_API_KEY");
  const headers = { "Content-Type": "application/json" };
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetch(FIRECRAWL_SEARCH_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, limit: numResults }),
    signal: AbortSignal.timeout(25_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.success === false) {
    console.error("free_search_firecrawl_error", response.status);
    return { results: [], error: `Firecrawl HTTP ${response.status}.` };
  }
  const rows = data?.data?.web || data?.web || [];
  const results = (Array.isArray(rows) ? rows : [])
    .map((item) => ({
      title: clean(item.title),
      url: clean(item.url),
      snippet: clean(item.description || item.snippet).slice(0, 700),
    }))
    .filter((item) => item.url);
  return { results, error: "" };
}

/** Pencarian web gratis. Serper dulu, lalu Tavily, lalu Firecrawl. */
export async function freeWebSearch(env = {}, query, options = {}) {
  const q = clean(query);
  if (!q) return { provider: "", results: [], error: "Pertanyaan pencarian kosong." };
  const num = Math.max(3, Math.min(10, Number(options.numResults) || 8));
  const errors = [];
  if (secret(env, "SERPER_API_KEY")) {
    try {
      const serper = await serperSearch(env, q, num);
      if (serper.results.length > 0) {
        return { provider: "Serper (Google)", results: serper.results, error: "" };
      }
      if (serper.error) errors.push(serper.error);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "Serper gagal.");
    }
  }
  if (secret(env, "TAVILY_API_KEY")) {
    try {
      const tavily = await tavilySearch(env, q, num);
      if (tavily.results.length > 0) {
        return { provider: "Tavily", results: tavily.results, error: "" };
      }
      if (tavily.error) errors.push(tavily.error);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "Tavily gagal.");
    }
  }
  try {
    const firecrawl = await firecrawlSearch(env, q, num);
    if (firecrawl.results.length > 0) {
      const label = secret(env, "FIRECRAWL_API_KEY")
        ? "Firecrawl"
        : "Firecrawl (tanpa kunci)";
      return { provider: label, results: firecrawl.results, error: "" };
    }
    if (firecrawl.error) errors.push(firecrawl.error);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : "Firecrawl gagal.");
  }
  return {
    provider: "",
    results: [],
    error: errors.join(" ") || "Semua sumber pencarian gagal.",
  };
}

async function firecrawlRead(env, url) {
  const key = secret(env, "FIRECRAWL_API_KEY");
  const headers = { "Content-Type": "application/json" };
  // Firecrawl mengizinkan scrape tanpa kunci dengan batas laju lebih ketat.
  if (key) headers.Authorization = `Bearer ${key}`;
  const response = await fetch(FIRECRAWL_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent: true }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    console.error("free_read_firecrawl_error", response.status);
    return "";
  }
  return clean(data?.data?.markdown || data?.markdown || "").slice(0, 20_000);
}

/** Baca satu halaman: fetch biasa dulu, Firecrawl bila gagal. */
export async function readPageText(env, url, options = {}) {
  const target = clean(url);
  if (!/^https?:\/\//i.test(target)) return { url: target, text: "", provider: "" };
  const cached = pageCache.get(target);
  if (cached && Date.now() - cached.at < PAGE_CACHE_TTL_MS) return cached.page;
  let page = { url: target, text: "", provider: "" };
  const allowFirecrawl = options.allowFirecrawl !== false;
  try {
    const response = await fetch(target, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(Number(options.timeoutMs) || 12_000),
      redirect: "follow",
    });
    if (response.ok) {
      const html = await response.text();
      const text = stripHtml(html).slice(0, 20_000);
      if (text.length >= 120) page = { url: target, text, provider: "Website (fetch)" };
    }
  } catch {
    /* lanjut ke Firecrawl */
  }
  if (!page.text && allowFirecrawl) {
    try {
      const text = await firecrawlRead(env, target);
      if (text) page = { url: target, text, provider: "Firecrawl" };
    } catch (error) {
      console.error(
        "free_read_firecrawl_error",
        error instanceof Error ? error.message : "unknown error",
      );
    }
  }
  if (page.text) {
    if (pageCache.size >= PAGE_CACHE_MAX) pageCache.delete(pageCache.keys().next().value);
    pageCache.set(target, { at: Date.now(), page });
  }
  return page;
}

function nameTokens(name) {
  return clean(name)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 4);
}

/**
 * Nomor kantor, website, dan koordinat entitas dari Google Maps (Serper).
 * Satu panggilan memakai satu jatah Serper. Listing Maps di Indonesia sering
 * memuat nomor seluler pengelola di samping nomor kantor.
 */
export async function googleMapsPlaceLookup(env = {}, lead = {}, options = {}) {
  const key = secret(env, "SERPER_API_KEY");
  const name = clean(lead.name);
  if (!key || !name) return null;
  const where = [lead.area, lead.city].map(clean).filter(Boolean).join(", ");
  const q = [name, where, "Indonesia"].filter(Boolean).join(" ");
  try {
    const response = await fetch(SERPER_MAPS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-API-KEY": key,
      },
      body: JSON.stringify({ q, gl: "id", hl: "id" }),
      signal: AbortSignal.timeout(options.timeoutMs ? options.timeoutMs : 15_000),
    });
    if (!response.ok) {
      console.error("free_maps_error", response.status);
      return null;
    }
    const data = await response.json().catch(() => null);
    const places = Array.isArray(data?.places) ? data.places : [];
    if (places.length === 0) return null;
    const tokens = nameTokens(name);
    const match =
      places.find((place) => {
        const title = clean(place?.title).toLowerCase();
        return tokens.length === 0 || tokens.every((token) => title.includes(token));
      }) ||
      places.find((place) => {
        const title = clean(place?.title).toLowerCase();
        return tokens.some((token) => title.includes(token));
      });
    if (!match) return null;
    return {
      name: clean(match.title),
      phone: clean(match.phoneNumber),
      website: clean(match.website),
      address: clean(match.address),
      latitude: Number(match.latitude) || 0,
      longitude: Number(match.longitude) || 0,
      source: "Google Maps (Serper)",
    };
  } catch (error) {
    console.error(
      "free_maps_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return null;
  }
}

/**
 * Nomor dan website entitas dari OpenStreetMap (Nominatim). Gratis tanpa
 * kunci. Hanya nomor kantor/entitas yang diambil, bukan nomor PIC.
 */
export async function osmPlaceLookup(lead = {}, options = {}) {
  const name = clean(lead.name);
  if (!name) return null;
  const where = [lead.area, lead.city].map(clean).filter(Boolean).join(", ");
  const query = [name, where, "Indonesia"].filter(Boolean).join(", ");
  try {
    const url = `${NOMINATIM_URL}?q=${encodeURIComponent(query)}&format=jsonv2&addressdetails=1&extratags=1&limit=5`;
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs ? options.timeoutMs : 12_000),
    });
    if (!response.ok) {
      console.error("free_osm_error", response.status);
      return null;
    }
    const rows = await response.json().catch(() => null);
    if (!Array.isArray(rows)) return null;
    const tokens = nameTokens(name);
    const match = rows.find((row) => {
      const haystack = clean(row?.name || row?.display_name).toLowerCase();
      return tokens.length === 0 || tokens.some((token) => haystack.includes(token));
    });
    if (!match) return null;
    const extra = match.extratags || {};
    const phone = clean(
      extra.phone || extra["contact:phone"] || extra["contact:mobile"] || "",
    );
    return {
      name: clean(match.name || match.display_name),
      phone,
      website: clean(extra.website || extra["contact:website"] || extra.url || ""),
      address: clean(match.display_name),
      latitude: Number(match.lat),
      longitude: Number(match.lon),
      source: "OpenStreetMap (Nominatim)",
    };
  } catch (error) {
    console.error(
      "free_osm_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return null;
  }
}

// Paling banyak dua halaman kontak tambahan. Ditambah beranda, satu lead
// membaca maksimal 3 halaman, sehingga tick robot tetap cepat dan jumlah
// subrequest Cloudflare tidak melewati batas.
const DEEP_CONTACT_PATHS = ["/kontak", "/contact"];
const DEEP_CONTACT_MAX_PAGES = 3;

/**
 * Pembacaan halaman kontak lebih dalam: website (dari Google Maps) dibaca
 * beranda dan maksimal dua halaman kontak lewat fetch atau Firecrawl, lalu
 * AI hanya membaca teks itu untuk mengambil nama PIC, jabatan, nomor HP, dan
 * e-mail. Semua sitasi halaman dikembalikan agar research bisa mengikat nama
 * dan nomor pada halaman yang sama sebelum lolos gate.
 */
export async function deepContactLookup(env = {}, website = "", options = {}) {
  const base = clean(website).replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) {
    return { answer: null, citations: [], provider: "", error: "Website kosong." };
  }
  if (!robotLlmReady(env)) {
    return {
      answer: null,
      citations: [],
      provider: "",
      error: "LLM belum siap (belum dikonfigurasi atau kuota sementara habis).",
    };
  }
  const maxPages = Math.max(
    2,
    Math.min(DEEP_CONTACT_MAX_PAGES, Number(options.maxPages) || DEEP_CONTACT_MAX_PAGES),
  );
  const targets = [
    { url: base, title: "Beranda", allowFirecrawl: true },
    ...DEEP_CONTACT_PATHS.slice(0, Math.max(0, maxPages - 1)).map((path) => ({
      url: `${base}${path}`,
      title: "Halaman kontak",
      // Halaman tebakan cukup fetch biasa; jangan tunggu Firecrawl bila 404.
      allowFirecrawl: false,
    })),
  ];
  // Semua halaman dibaca bersamaan agar waktu tunggu tidak menumpuk.
  const loaded = await Promise.all(
    targets.map(async (target) => {
      const page = await readPageText(env, target.url, {
        allowFirecrawl: target.allowFirecrawl,
        timeoutMs: 9000,
      }).catch(() => null);
      return { target, page };
    }),
  );
  const citations = [];
  for (const item of loaded) {
    const page = item.page;
    if (!page?.text || page.text.length < 80) continue;
    if (citations.some((entry) => entry.url === page.url)) continue;
    citations.push({
      url: page.url,
      title: item.target.title,
      text: page.text.slice(0, 2600),
      provider: page.provider,
    });
    if (citations.length >= maxPages) break;
  }
  if (citations.length === 0) {
    return {
      answer: null,
      citations: [],
      provider: "",
      error: "Website tidak bisa dibaca.",
    };
  }
  const providers = [...new Set(citations.map((item) => item.provider).filter(Boolean))].join("/");
  const sourceText = citations
    .map(
      (item, index) =>
        `[${index + 1}] ${item.title} ${item.url} (${item.provider})\n${item.text}`,
    )
    .join("\n\n");
  const llm = await askRobotLLM(env, {
    system:
      "Anda asisten data untuk robot prospek ISP ASNET. Anda TIDAK mencari di internet. " +
      "Anda hanya membaca teks halaman yang diberikan, lalu mengisi JSON sesuai schema. " +
      "Jangan mengarang nama, jabatan, nomor, atau e-mail. Bila bukti tidak ada, isi string kosong. " +
      "Jawab HANYA satu objek JSON tanpa penjelasan.",
    user: [
      `Entitas: ${clean(options.name) || "entitas"}${options.city ? `, ${clean(options.city)}` : ""}.`,
      "Tugas: temukan nama PIC (pemilik, pimpinan, direktur, manager, kepala/manager IT, atau kepala/manager purchasing/procurement), " +
        "jabatan, e-mail, nomor HP/WhatsApp PIC, dan nomor perusahaan yang tercantum di halaman. " +
        "Isi picPhone HANYA dengan nomor HP/WhatsApp yang tertulis dekat nama atau jabatan PIC. " +
        "Nomor HP perusahaan, nomor kantor, atau nomor CS diisi ke companyPhone, bukan picPhone. " +
        "Bila nomor PIC tidak ada, kosongkan picPhone. Bila e-mail tidak ada, kosongkan email.",
      'Schema JSON: {"personName":"","role":"","picPhone":"","companyPhone":"","email":"","sourceUrl":""}',
      "Sumber halaman:",
      sourceText.slice(0, 7000),
    ].join("\n"),
    maxTokens: 480,
    temperature: 0,
  });
  if (!llm.ok) {
    return {
      answer: null,
      citations,
      provider: `Halaman kontak (${providers})`,
      error: `AI tidak menjawab (${llm.error || "tanpa jawaban"}).`,
    };
  }
  const answer = parseJsonAnswer(llm.text);
  if (answer && !citations.some((item) => item.url === clean(answer.sourceUrl))) {
    answer.sourceUrl = citations[0]?.url || "";
  }
  return {
    answer,
    citations,
    provider: `Halaman kontak (${providers}) + ${llm.provider}`,
    error: answer ? "" : "AI tidak mengembalikan JSON yang bisa dibaca.",
  };
}

const SINI_WEBSITE_RE =
  /\b(?:https?:\/\/)?(?:www\.)?(?!(?:sini\.id|google|facebook|instagram|linkedin|twitter|youtube|wa\.me|whatsapp)\.)([a-z0-9][a-z0-9-]{1,40}\.(?:co\.id|ac\.id|sch\.id|or\.id|go\.id|com|net|org|id|biz|site))\b/i;
const SINI_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * sini.id memuat data perusahaan AHU: telepon, website, e-mail, alamat.
 * Gratis tanpa kunci API: cari lewat Serper (site:sini.id), lalu baca halaman
 * perusahaannya dengan fetch/Firecrawl. Hanya nomor perusahaan yang diambil,
 * tidak pernah dipakai sebagai nomor PIC.
 */
export async function siniIdLookup(env = {}, lead = {}) {
  const key = secret(env, "SERPER_API_KEY");
  const name = clean(lead.name);
  if (!key || !name) return null;
  try {
    const query = `site:sini.id/perusahaan "${name}" ${clean(lead.city)}`.trim();
    const search = await serperSearch(env, query, 3);
    const hit = (search.results || []).find((item) =>
      /sini\.id\/(?:perusahaan|en\/company|company)\//i.test(item.url),
    );
    if (!hit) return null;
    const page = await readPageText(env, hit.url);
    if (!page.text) return null;
    const tokens = nameTokens(name);
    const haystack = page.text.toLowerCase();
    if (tokens.length > 0 && !tokens.some((token) => haystack.includes(token))) {
      return null;
    }
    const phoneMatches = [...page.text.matchAll(/(?:\+?62|0)[\d\s().-]{7,18}\d/g)].map(
      (match) => match[0],
    );
    const phones = selectPicPhones(phoneMatches.join("; "), 8);
    const phone =
      phones.find((item) => isMobilePhone(item)) ||
      phones.find((item) => !isMobilePhone(item)) ||
      "";
    const emailMatch = page.text.match(SINI_EMAIL_RE);
    const email = emailMatch ? clean(emailMatch[0]).toLowerCase() : "";
    const websiteMatch = page.text.match(SINI_WEBSITE_RE);
    const website = websiteMatch
      ? `https://${websiteMatch[1].replace(/^www\./i, "")}`
      : "";
    return {
      name,
      phone,
      website,
      email: /sini\.id/i.test(email.split("@")[1] || "") ? "" : email,
      address: "",
      source: "sini.id (data AHU)",
    };
  } catch (error) {
    console.error(
      "free_sini_error",
      error instanceof Error ? error.message : "unknown error",
    );
    return null;
  }
}

function schemaHint(schema) {
  if (!schema || typeof schema !== "object") return "";
  try {
    return JSON.stringify(schema).slice(0, 1800);
  } catch {
    return "";
  }
}

function parseJsonAnswer(text) {
  const raw = clean(text);
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Jawaban panel dari sumber gratis. Bentuk hasil sama dengan exaAnswer:
 * { answer, citations, error }. AI hanya mengisi schema dari teks sumber.
 */
export async function freePanelAnswer(env = {}, options = {}) {
  const searchQuery = clean(options.searchQuery) || clean(options.query).slice(0, 160);
  const search = await freeWebSearch(env, searchQuery, {
    numResults: options.numResults || 8,
  });
  if (search.results.length === 0) {
    return {
      answer: null,
      citations: [],
      error: search.error || "Sumber gratis tidak menemukan halaman.",
      provider: search.provider,
    };
  }

  // Baca maksimal dua halaman teratas, ditambah potongan hasil pencarian.
  const citations = [];
  let sourceText = search.results
    .slice(0, 8)
    .map((item, index) => `[${index + 1}] ${item.title} ${item.url} ${item.snippet}`)
    .join("\n");
  for (const result of search.results.slice(0, 4)) {
    if (citations.length >= 2) break;
    const page = await readPageText(env, result.url);
    if (!page.text) continue;
    citations.push({ url: page.url, title: result.title, text: page.text.slice(0, 1400) });
    sourceText += `\n\nHALAMAN ${page.url} (${page.provider}):\n${page.text.slice(0, 2600)}`;
  }
  // Halaman hasil pencarian yang hanya punya potongan tetap disimpan sebagai
  // sitasi bila belum ada dua halaman utuh, supaya bukti tautan tidak hilang.
  for (const result of search.results) {
    if (citations.length >= 3) break;
    if (citations.some((item) => item.url === result.url)) continue;
    citations.push({ url: result.url, title: result.title, text: result.snippet.slice(0, 800) });
  }

  if (!sourceText.trim()) {
    return {
      answer: null,
      citations,
      error: "Sumber gratis tidak mengembalikan teks.",
      provider: search.provider,
    };
  }

  const llm = await askRobotLLM(env, {
    system:
      "Anda adalah asisten data untuk robot prospek ISP ASNET. Anda TIDAK mencari di internet. " +
      "Anda hanya membaca teks sumber yang diberikan, lalu mengisi JSON sesuai schema. " +
      "Jangan mengarang nama, nomor, atau e-mail. Bila bukti tidak ada, isi string kosong atau 0. " +
      "Jawab HANYA satu objek JSON tanpa penjelasan.",
    user: [
      `Tugas: ${clean(options.task) || "Ambil data entitas dan PIC dari sumber di bawah."}`,
      `Schema JSON: ${schemaHint(options.outputSchema)}`,
      `Sumber (${search.provider}):`,
      sourceText.slice(0, 7_000),
    ].join("\n"),
    maxTokens: 500,
    temperature: 0,
  });
  if (!llm.ok) {
    return {
      answer: null,
      citations,
      error: `AI tidak menjawab (${llm.error || "tanpa jawaban"}).`,
      provider: search.provider,
    };
  }
  const answer = parseJsonAnswer(llm.text);
  return {
    answer,
    citations,
    error: answer
      ? ""
      : "AI tidak mengembalikan JSON yang bisa dibaca.",
    provider: `${search.provider} + ${llm.provider}`,
  };
}
