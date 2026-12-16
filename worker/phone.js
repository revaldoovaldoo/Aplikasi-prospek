/**
 * Pemilih nomor PIC dari daftar yang dipisahkan titik koma atau garis miring.
 *
 * Contoh input:
 *   "0812-3456-7890; 021-555-123"
 *   "Telp: 021 555 123 / HP: 0812 3456 7890"
 *
 * Robot dapat memakai dua nomor: nomor kontak perusahaan dan nomor PIC.
 * Nomor yang dipilih harus memiliki 8–16 digit; nomor duplikat dibuang.
 */

function clean(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function stripPhoneLabel(value) {
  return value
    .replace(
      /^(?:(?:nomor\s+)?(?:telp|telepon|phone|hp|handphone|wa|whatsapp|mobile|seluler|pic|contact person|kontak person|narahubung)|perusahaan|company|kantor|office)\s*[:.\-]?\s*/i,
      "",
    )
    .trim();
}

export function splitPicPhones(value) {
  return String(value || "")
    .split(/[;,/\r\n]+/)
    .map((candidate) => stripPhoneLabel(clean(candidate)))
    .filter(Boolean);
}

function digitsOf(value) {
  return String(value || "").replace(/\D/g, "");
}

/** Mengembalikan hingga `limit` nomor valid tanpa duplikat. */
export function selectPicPhones(value, limit = 2) {
  const max = Math.max(1, Math.min(2, Number(limit) || 2));
  const result = [];
  const seen = new Set();
  for (const candidate of splitPicPhones(value)) {
    const digits = digitsOf(candidate);
    if (digits.length < 8 || digits.length > 16 || seen.has(digits)) continue;
    seen.add(digits);
    result.push(candidate);
    if (result.length >= max) break;
  }
  return result;
}

/** Mengembalikan nomor valid pertama, atau string kosong. */
export function selectPicPhone(value) {
  return selectPicPhones(value, 1)[0] || "";
}

/** Menampilkan satu atau dua nomor valid pada satu baris. */
export function formatPicPhones(value, limit = 2) {
  return selectPicPhones(value, limit).join(" / ");
}

/** Nomor seluler Indonesia: 08xx, 628xx, +628xx. */
export function isMobilePhone(value) {
  const digits = digitsOf(value);
  if (digits.length < 9 || digits.length > 16) return false;
  const local = digits.startsWith("62") ? digits.slice(2) : digits.replace(/^0+/, "");
  return /^8\d{7,13}$/.test(local);
}

/** Nomor seluler PIC pertama, atau string kosong. */
export function selectMobilePhone(value) {
  return splitPicPhones(value).find(isMobilePhone) || "";
}

/** Nomor kantor/entitas pertama (bukan seluler), atau string kosong. */
export function selectEntityPhone(value) {
  return (
    splitPicPhones(value).find(
      (candidate) =>
        !isMobilePhone(candidate) &&
        digitsOf(candidate).length >= 8 &&
        digitsOf(candidate).length <= 16,
    ) || ""
  );
}

export function validPicPhone(value) {
  return Boolean(selectPicPhone(value));
}

/**
 * Membersihkan nomor yang tersimpan di database atau Prospek.
 * Memisahkan nomor yang tergabung, membuang potongan rusak, dan membuang
 * duplikat berdasarkan digit yang dinormalkan.
 */
export function parsePhoneNumbers(value, limit = 2) {
  const max = Math.max(1, Math.min(2, Number(limit) || 2));
  const result = [];
  const seen = new Set();
  const add = (raw) => {
    if (result.length >= max) return;
    const text = clean(raw).replace(/^[^\d+]+|[^\d]+$/g, "").trim();
    if (!text || !/^[+]?[\d\s().-]+$/.test(text)) return;
    let digits = digitsOf(text);
    if (digits.startsWith("620")) digits = `62${digits.slice(3)}`;
    const local = digits.startsWith("62") ? `0${digits.slice(2)}` : digits;
    if (local.length < 9 || local.length > 14) return;
    if (!/^0[1-9]\d{7,12}$/.test(local)) return;
    if (seen.has(local)) return;
    seen.add(local);
    result.push(text);
  };
  const raw = clean(value);
  if (!raw) return [];
  // Bentuk utuh seperti "0812 3456 7890" atau "+62 812-3456-7890"
  // dipertahankan sebelum dipecah per spasi.
  let digits = digitsOf(raw);
  if (digits.startsWith("620")) digits = `62${digits.slice(3)}`;
  const wholeLocal = digits.startsWith("62") ? `0${digits.slice(2)}` : digits;
  if (
    /^[+]?[\d\s().-]+$/.test(raw) &&
    wholeLocal.length >= 9 &&
    wholeLocal.length <= 14 &&
    /^0[1-9]\d{7,12}$/.test(wholeLocal)
  ) {
    add(raw);
    if (result.length > 0) return result;
  }
  for (const part of raw.split(/[\s;,/|]+/)) {
    add(part);
    if (result.length >= max) break;
  }
  return result;
}
