import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSanctionsIndex,
  buildScreeningQueries,
  findSanctionsMatches,
  nameScore,
  normalizeName,
  parseOfacAltCsv,
  parseOfacSdnCsv,
  parseUnConsolidatedXml,
  resetSanctionsIndexCache,
  screeningConfigured,
  screenLeadSanctions,
} from "../worker/screening.js";

const PADDING = "-0-\n".repeat(300);

const SDN_CSV = [
  '36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
  '123,"BUDI SANTOSO","individual","SDGT",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
  '456,"PT KARYA ABADI SEJAHTERA","entity","SDGT",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
].join("\n") + `\n${PADDING}`;

const ALT_CSV = [
  '123,7,"aka","BUDI S",-0- ',
  '456,9,"aka","KARYA ABADI",-0- ',
].join("\n") + `\n${PADDING}`;

const UN_XML = `<?xml version="1.0" encoding="UTF-8"?>
<CONSOLIDATED_LIST dateGenerated="2026-12-09T00:00:00.000Z">
  <INDIVIDUALS>
    <INDIVIDUAL>
      <FIRST_NAME> GEDO </FIRST_NAME>
      <SECOND_NAME>HAMDAN</SECOND_NAME>
      <THIRD_NAME> AHMED </THIRD_NAME>
      <UN_LIST_TYPE>Sudan</UN_LIST_TYPE>
      <REFERENCE_NUMBER>SDi.007</REFERENCE_NUMBER>
      <INDIVIDUAL_ALIAS>
        <ALIAS_NAME>ABU NASHUK</ALIAS_NAME>
      </INDIVIDUAL_ALIAS>
    </INDIVIDUAL>
  </INDIVIDUALS>
  <ENTITIES>
    <ENTITY>
      <FIRST_NAME>ABDALLAH AZZAM BRIGADES</FIRST_NAME>
      <UN_LIST_TYPE>Al-Qaida</UN_LIST_TYPE>
      <REFERENCE_NUMBER>QDe.144</REFERENCE_NUMBER>
      <ENTITY_ALIAS>
        <ALIAS_NAME>AAB</ALIAS_NAME>
      </ENTITY_ALIAS>
    </ENTITY>
  </ENTITIES>
  ${" ".repeat(1200)}
</CONSOLIDATED_LIST>`;

function sampleIndex() {
  const sdn = parseOfacSdnCsv(SDN_CSV);
  const aliases = parseOfacAltCsv(ALT_CSV, sdn.byId);
  return buildSanctionsIndex([
    ...sdn.entries,
    ...aliases,
    ...parseUnConsolidatedXml(UN_XML),
  ]);
}

test("nama dibandingkan tanpa kata badan hukum dan tanda baca", () => {
  assert.equal(normalizeName("PT. Contoh-Sejahtera, Tbk"), "pt contoh sejahtera tbk");
  assert.equal(nameScore("PT Contoh Sejahtera", "Contoh Sejahtera Tbk"), 1);
  assert.ok(nameScore("Bank Mandiri", "Bank Mandiri Syariah") < 0.88);
  assert.equal(nameScore("", "Budi"), 0);
});

test("screening aktif tanpa API key dan tanpa kuota", () => {
  assert.equal(screeningConfigured({}), true);
  assert.equal(screeningConfigured({ SCREENING_DISABLED: "1" }), false);
});

test("query screening hanya memuat nama perusahaan dan nama PIC", () => {
  const queries = buildScreeningQueries({
    name: "PT Contoh Sejahtera",
    contactName: "Budi Santoso",
    phone: "+62 812 3456 7890",
    email: "budi@example.com",
  });
  assert.deepEqual(queries, {
    company: "PT Contoh Sejahtera",
    person: "Budi Santoso",
  });
  assert.equal(JSON.stringify(queries).includes("budi@example.com"), false);
  assert.equal(JSON.stringify(queries).includes("812"), false);
});

test("OFAC SDN, alias OFAC, dan UN Consolidated masuk ke satu indeks", () => {
  const index = sampleIndex();
  assert.ok(index.names >= 7);
  const matches = findSanctionsMatches(index, "Budi Santoso");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].caption, "BUDI SANTOSO");
  assert.equal(matches[0].score, 1);
  assert.ok(matches[0].topics.includes("OFAC SDN"));
  assert.match(matches[0].url, /sanctionssearch\.ofac\.treas\.gov/);

  const alias = findSanctionsMatches(index, "Abu Nashuk");
  assert.equal(alias.length, 1);
  assert.ok(alias[0].topics.includes("UN Consolidated"));
  assert.match(alias[0].id, /SDi\.007/);
});

test("nama yang tidak ada di daftar tidak dianggap kandidat", () => {
  const index = sampleIndex();
  assert.deepEqual(findSanctionsMatches(index, "Hotel Nusantara Jaya"), []);
  assert.deepEqual(findSanctionsMatches(index, "Budi"), []);
});

test("screening lead memakai daftar yang diunduh tanpa key", async (t) => {
  const originalFetch = globalThis.fetch;
  resetSanctionsIndexCache();
  globalThis.fetch = (async (input) => {
    const url = String(input);
    if (url.includes("sdn.csv")) return new Response(SDN_CSV, { status: 200 });
    if (url.includes("alt.csv")) return new Response(ALT_CSV, { status: 200 });
    if (url.includes("consolidated.xml")) return new Response(UN_XML, { status: 200 });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetSanctionsIndexCache();
  });

  const review = await screenLeadSanctions(
    { name: "Karya Abadi", contactName: "Budi Santoso" },
    {},
  );
  assert.equal(review.status, "review");
  assert.equal(review.configured, true);
  assert.equal(review.matches.length, 2);
  assert.ok(review.evidence.some((line) => /Sanksi global perusahaan/.test(line)));
  assert.ok(review.evidence.some((line) => /Sanksi global PIC/.test(line)));

  const clear = await screenLeadSanctions(
    { name: "Hotel Nusantara Jaya", contactName: "Siti Aminah" },
    {},
  );
  assert.equal(clear.status, "clear");
  assert.match(clear.evidence[0], /tidak ada kecocokan/);
});

test("daftar yang gagal diunduh menjadi error, bukan clear", async (t) => {
  const originalFetch = globalThis.fetch;
  resetSanctionsIndexCache();
  globalThis.fetch = (async () => {
    throw new Error("jaringan mati");
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetSanctionsIndexCache();
  });

  const result = await screenLeadSanctions(
    { name: "PT Contoh Sejahtera", contactName: "Budi" },
    {},
  );
  assert.equal(result.status, "error");
  assert.match(result.evidence[0], /belum dapat diunduh/);
});
