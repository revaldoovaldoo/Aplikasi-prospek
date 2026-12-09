/**
 * Screening sanksi global untuk Tim Klarifikasi & Validasi.
 *
 * Pengganti OpenSanctions /match yang butuh API key dan kuota berbayar.
 * Tiga daftar resmi diunduh langsung dari sumber pemerintah/PBB. Tidak ada
 * pendaftaran, API key, kuota, atau pembayaran.
 *
 * 1. OFAC SDN          — daftar sanksi utama Amerika Serikat (CSV).
 * 2. OFAC ALT          — alias dan nama lain dari entri SDN (CSV).
 * 3. UN Consolidated   — daftar sanksi Dewan Keamanan PBB (XML).
 *
 * Pencocokan nama dilakukan di dalam Worker, jadi nama perusahaan dan nama
 * PIC tidak dikirim ke pihak ketiga. Daftar disimpan di memori isolate
 * selama 12 jam, sehingga satu tick robot tidak mengunduh berulang.
 *
 * Hasil screening adalah sinyal risiko, bukan bukti bahwa kontak benar.
 * Lead yang cocok tetap ditahan sampai manusia meninjau bukti di Robot AI.
 */

// Treasury menolak koneksi dari Cloudflare (HTTP 525), jadi daftar OFAC
// dibaca dari salinan OpenSanctions yang berada di CDN Cloudflare. Nama dan
// aliasnya sama; satu nama per baris dan ukurannya 1,4 MB.
const OFAC_NAMES_URL =
  "https://data.opensanctions.org/datasets/latest/us_ofac_sdn/names.txt";
const OFAC_DATASET_PAGE = "https://www.opensanctions.org/datasets/us_ofac_sdn/";
const UN_LIST_URL =
  "https://scsanctions.un.org/resources/xml/en/name/consolidated.xml";
// Cadangan bila XML PBB lambat: salinan nama dari CDN yang sama.
const UN_NAMES_URL =
  "https://data.opensanctions.org/datasets/latest/un_sc_sanctions/names.txt";
const UN_LIST_PAGE =
  "https://main.un.org/securitycouncil/en/content/un-sc-consolidated-list";
const USER_AGENT =
  "CorporateEngine/1.0 (sanctions screening; +https://site-112732548e6d4039b0803f571aea6817.freebuff.page)";

const INDEX_TTL_MS = 12 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 12_000;
const DEFAULT_THRESHOLD = 0.88;
const MAX_MATCHES_PER_QUERY = 3;

// Kata badan hukum dan kata sambung dibuang sebelum nama dibandingkan, supaya
// "PT Contoh Sejahtera" dan "Contoh Sejahtera Tbk" dianggap nama yang sama.
const LEGAL_TOKENS = new Set([
  "pt",
  "cv",
  "tbk",
  "persero",
  "ud",
  "pd",
  "ltd",
  "limited",
  "inc",
  "incorporated",
  "llc",
  "co",
  "corp",
  "corporation",
  "plc",
  "gmbh",
  "bv",
  "nv",
  "the",
  "and",
  "of",
]);

function clean(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

/**
 * Screening selalu aktif karena tidak butuh key. `SCREENING_DISABLED=1`
 * hanya untuk mematikan sementara saat pemeliharaan.
 */
export function screeningConfigured(env = {}) {
  return !/^(1|true|yes)$/i.test(clean(env.SCREENING_DISABLED));
}

function threshold(env = {}) {
  const value = Number(env.SCREENING_THRESHOLD);
  return Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : DEFAULT_THRESHOLD;
}

function decodeXml(value) {
  return clean(
    String(value || "")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
      .replace(/&amp;/g, "&"),
  );
}

/** Nama tanpa tanda baca, huruf besar, dan kata badan hukum. */
export function normalizeName(value) {
  return clean(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function nameTokens(value) {
  return normalizeName(value)
    .split(" ")
    .filter((token) => token && !LEGAL_TOKENS.has(token));
}

/**
 * Skor 0..1 dari dua himpunan kata nama. Dice dipakai karena tahan terhadap
 * urutan kata dan nama depan/tengah yang berbeda. Nama yang hanya berbagi
 * sebagian kata tetap di bawah ambang 0.88, jadi tidak menjadi review palsu.
 */
export function nameScore(left, right) {
  const a = Array.isArray(left) ? left : nameTokens(left);
  const b = Array.isArray(right) ? right : nameTokens(right);
  if (!a.length || !b.length) return 0;
  if ([...a].sort().join(" ") === [...b].sort().join(" ")) return 1;
  const setB = new Set(b);
  const setA = new Set(a);
  let shared = 0;
  for (const token of setA) if (setB.has(token)) shared += 1;
  return (2 * shared) / (setA.size + setB.size);
}

function makeEntry({ name, type, list, ref, program, url }) {
  const tokens = nameTokens(name);
  if (!tokens.length) return null;
  return {
    name: clean(name),
    tokens,
    type: clean(type) || "entity",
    list: clean(list),
    ref: clean(ref),
    program: clean(program),
    url: clean(url),
  };
}

/** Daftar nama, satu nama per baris (nama utama dan alias). */
export function parseNameList(text, options = {}) {
  const list = clean(options.list) || "OFAC SDN";
  const url = clean(options.url) || OFAC_DATASET_PAGE;
  const entries = [];
  const seen = new Set();
  for (const line of String(text || "").split(/\r?\n/)) {
    const name = clean(line);
    if (name.length < 3) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = makeEntry({ name, type: "entity", list, ref: "", program: "", url });
    if (entry) entries.push(entry);
  }
  return entries;
}

function xmlTag(block, tag) {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(block);
  return match ? decodeXml(match[1]) : "";
}

/** UN Consolidated List: blok INDIVIDUAL dan ENTITY beserta aliasnya. */
export function parseUnConsolidatedXml(text) {
  const entries = [];
  const source = String(text || "");
  const blocks = source.match(/<(INDIVIDUAL|ENTITY)>[\s\S]*?<\/\1>/g) || [];
  for (const block of blocks) {
    const isIndividual = block.startsWith("<INDIVIDUAL>");
    const name = isIndividual
      ? ["FIRST_NAME", "SECOND_NAME", "THIRD_NAME", "FOURTH_NAME"]
          .map((tag) => xmlTag(block, tag))
          .filter(Boolean)
          .join(" ")
      : xmlTag(block, "FIRST_NAME");
    const ref = xmlTag(block, "REFERENCE_NUMBER");
    const program = xmlTag(block, "UN_LIST_TYPE");
    const base = makeEntry({
      name,
      type: isIndividual ? "individual" : "entity",
      list: "UN Consolidated",
      ref,
      program,
      url: UN_LIST_PAGE,
    });
    if (base) entries.push(base);
    for (const alias of block.matchAll(
      /<ALIAS_NAME>([\s\S]*?)<\/ALIAS_NAME>/g,
    )) {
      const entry = makeEntry({
        name: decodeXml(alias[1]),
        type: isIndividual ? "individual" : "entity",
        list: "UN Consolidated",
        ref,
        program,
        url: UN_LIST_PAGE,
      });
      if (entry) entries.push(entry);
    }
  }
  return entries;
}

/** Indeks kata -> entri supaya pencocokan tidak memindai semua baris. */
export function buildSanctionsIndex(entries = []) {
  const list = [];
  const byKey = new Map();
  const tokenIndex = new Map();
  for (const entry of entries) {
    if (!entry || !Array.isArray(entry.tokens) || entry.tokens.length === 0) {
      continue;
    }
    list.push(entry);
    const key = [...entry.tokens].sort().join(" ");
    const sameName = byKey.get(key);
    if (sameName) sameName.push(entry);
    else byKey.set(key, [entry]);
    for (const token of new Set(entry.tokens)) {
      if (token.length < 3) continue;
      const bucket = tokenIndex.get(token);
      if (bucket) bucket.push(entry);
      else tokenIndex.set(token, [entry]);
    }
  }
  return { entries: list, byKey, tokenIndex, names: list.length };
}

/** Ambil kandidat kuat untuk satu nama. */
export function findSanctionsMatches(index, name, options = {}) {
  const minScore = Number.isFinite(Number(options.threshold))
    ? Number(options.threshold)
    : DEFAULT_THRESHOLD;
  const limit = Math.max(
    1,
    Math.min(10, Number(options.limit) || MAX_MATCHES_PER_QUERY),
  );
  const tokens = nameTokens(name);
  if (!tokens.length) return [];

  const candidates = new Set();
  for (const entry of index.byKey.get([...tokens].sort().join(" ")) || []) {
    candidates.add(entry);
  }
  for (const token of new Set(tokens)) {
    if (token.length < 3) continue;
    for (const entry of index.tokenIndex.get(token) || []) candidates.add(entry);
  }

  const scored = [];
  for (const entry of candidates) {
    const score = nameScore(tokens, entry.tokens);
    if (score >= minScore) scored.push({ entry, score });
  }
  scored.sort((left, right) => right.score - left.score);

  const seen = new Set();
  const matches = [];
  for (const { entry, score } of scored) {
    const identity = `${entry.list}:${entry.ref}:${entry.name}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    matches.push({
      id: `${entry.list}:${entry.ref}`,
      caption: entry.name,
      score: Number(score.toFixed(2)),
      topics: [entry.list, entry.program].filter(Boolean),
      datasets: [entry.list],
      url: entry.url,
      type: entry.type,
    });
    if (matches.length >= limit) break;
  }
  return matches;
}

const R2_OFAC_KEY = "screening/ofac-names.txt";
const R2_UN_KEY = "screening/un-consolidated.xml";

/** Salinan daftar di R2 supaya tick robot tidak memakai subrequest. */
async function readStoredList(env, key) {
  if (!env?.FILES?.get) return "";
  try {
    const object = await env.FILES.get(key);
    if (!object) return "";
    const text = await object.text();
    return text && text.length > 1000 ? text : "";
  } catch {
    return "";
  }
}

async function storeList(env, key, text) {
  if (!env?.FILES?.put || !text) return;
  try {
    await env.FILES.put(key, text);
  } catch {
    /* penyimpanan salinan opsional; unduhan langsung tetap dipakai */
  }
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: {
      Accept: "text/csv, application/xml, text/xml, */*",
      "User-Agent": USER_AGENT,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (!text || text.length < 1000) throw new Error("respons daftar kosong");
  return text;
}

async function loadSanctionsIndex(env = {}) {
  const refresh = clean(env.SCREENING_REFRESH) === "1";
  let ofacText = refresh ? "" : await readStoredList(env, R2_OFAC_KEY);
  let unText = refresh ? "" : await readStoredList(env, R2_UN_KEY);
  const source = {
    ofac: ofacText ? "r2" : "none",
    un: unText ? "r2" : "none",
  };

  const entries = [];
  const lists = [];
  const failures = [];

  if (!ofacText || !unText) {
    const [ofacFetch, unFetch] = await Promise.allSettled([
      ofacText ? Promise.resolve("") : fetchText(OFAC_NAMES_URL),
      unText ? Promise.resolve("") : fetchText(UN_LIST_URL),
    ]);
    if (!ofacText && ofacFetch.status === "fulfilled" && ofacFetch.value) {
      ofacText = ofacFetch.value;
      source.ofac = "fetch";
      await storeList(env, R2_OFAC_KEY, ofacText);
    }
    if (!unText && unFetch.status === "fulfilled" && unFetch.value) {
      unText = unFetch.value;
      source.un = "fetch";
      await storeList(env, R2_UN_KEY, unText);
    }
    if (!ofacText && ofacFetch.status === "rejected") {
      failures.push(`OFAC SDN (${ofacFetch.reason?.message || "gagal"})`);
    }
    if (!unText && unFetch.status === "rejected") {
      failures.push(`UN Consolidated (${unFetch.reason?.message || "gagal"})`);
    }
  }

  if (ofacText) {
    entries.push(
      ...parseNameList(ofacText, {
        list: "OFAC SDN",
        url: OFAC_DATASET_PAGE,
      }),
    );
    lists.push("OFAC SDN");
  }
  if (unText) {
    if (/<CONSOLIDATED_LIST/i.test(unText)) {
      entries.push(...parseUnConsolidatedXml(unText));
    } else {
      entries.push(
        ...parseNameList(unText, {
          list: "UN Consolidated",
          url: UN_LIST_PAGE,
        }),
      );
    }
    lists.push("UN Consolidated");
  } else {
    // Cadangan: daftar nama PBB dari CDN yang sama, lebih kecil dan cepat.
    const backup = await fetchText(UN_NAMES_URL).catch(() => "");
    if (backup) {
      entries.push(
        ...parseNameList(backup, {
          list: "UN Consolidated",
          url: UN_LIST_PAGE,
        }),
      );
      lists.push("UN Consolidated");
    }
  }

  if (lists.length === 0) {
    throw new Error(failures.join("; ") || "semua daftar sanksi gagal diunduh");
  }
  const index = buildSanctionsIndex(entries);
  if (index.names === 0) throw new Error("daftar sanksi tidak berisi nama");
  return {
    ...index,
    lists,
    failures,
    source,
    builtAt: new Date().toISOString(),
  };
}

let indexCache = { at: 0, promise: null };

async function getSanctionsIndex(env = {}) {
  if (indexCache.promise && Date.now() - indexCache.at < INDEX_TTL_MS) {
    return indexCache.promise;
  }
  indexCache = { at: Date.now(), promise: loadSanctionsIndex(env) };
  try {
    return await indexCache.promise;
  } catch (error) {
    indexCache = { at: 0, promise: null };
    throw error;
  }
}

export function resetSanctionsIndexCache() {
  indexCache = { at: 0, promise: null };
}

export function buildScreeningQueries(lead = {}) {
  return {
    company: clean(lead.name),
    person: clean(lead.contactName),
  };
}

function evidenceLine(label, match) {
  const topics = Array.isArray(match.topics) ? match.topics : [];
  const topicText = topics.length ? ` [${topics.join(", ")}]` : "";
  const score = Number(match.score).toFixed(2);
  return `Sanksi global ${label}: ${match.caption} — skor ${score}${topicText} — ${match.url}`;
}

/**
 * Jalankan screening untuk satu lead. Bentuk hasil sama dengan modul lama
 * supaya gate Publish, panel Robot AI, dan riwayat lead tidak perlu diubah.
 */
export async function screenLeadSanctions(lead = {}, env = {}) {
  const checkedAt = new Date().toISOString();
  if (!screeningConfigured(env)) {
    return {
      configured: false,
      status: "disabled",
      matches: [],
      evidence: [],
      checkedAt,
      error: "",
    };
  }

  const queries = buildScreeningQueries(lead);
  if (!queries.company && !queries.person) {
    return {
      configured: true,
      status: "clear",
      matches: [],
      evidence: ["Sanksi global: nama perusahaan/PIC belum tersedia untuk diperiksa."],
      checkedAt,
      error: "",
    };
  }

  let index;
  try {
    index = await getSanctionsIndex(env);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "kesalahan tidak diketahui";
    return {
      configured: true,
      status: "error",
      matches: [],
      evidence: [
        `Sanksi global: daftar sanksi belum dapat diunduh (${message}). Lead ditahan sampai pemeriksaan berhasil atau ditinjau manual.`,
      ],
      checkedAt,
      error: message,
    };
  }

  const matches = [];
  if (queries.company) {
    for (const match of findSanctionsMatches(index, queries.company, {
      threshold: threshold(env),
    })) {
      matches.push({ query: "company", ...match });
    }
  }
  if (queries.person) {
    for (const match of findSanctionsMatches(index, queries.person, {
      threshold: threshold(env),
    })) {
      matches.push({ query: "person", ...match });
    }
  }

  const evidence = [];
  for (const match of matches.slice(0, MAX_MATCHES_PER_QUERY)) {
    evidence.push(
      evidenceLine(match.query === "company" ? "perusahaan" : "PIC", match),
    );
  }
  if (index.failures.length > 0) {
    evidence.push(
      `Sanksi global: daftar ${index.failures.join("; ")} tidak tersedia; pemeriksaan memakai daftar yang berhasil diunduh.`,
    );
  }
  if (matches.length === 0) {
    evidence.push(
      `Sanksi global: tidak ada kecocokan pada ${index.names.toLocaleString("id-ID")} nama di daftar ${index.lists.join(", ")} (diperiksa ${new Date(checkedAt).toLocaleDateString("id-ID")}).`,
    );
  }

  return {
    configured: true,
    status: matches.length > 0 ? "review" : "clear",
    matches,
    evidence: evidence.slice(0, 6),
    checkedAt,
    error: "",
    lists: index.lists,
    names: index.names,
    sources: index.source,
  };
}
