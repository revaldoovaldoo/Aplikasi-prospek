import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSanctionsIndex,
  buildScreeningQueries,
  findSanctionsMatches,
  nameScore,
  normalizeName,
  parseNameList,
  parseUnConsolidatedXml,
  resetSanctionsIndexCache,
  screeningConfigured,
  screenLeadSanctions,
} from "../worker/screening.js";

const OFAC_NAMES = [
  "AEROCARIBBEAN AIRLINES",
  "BUDI SANTOSO",
  "PT KARYA ABADI SEJAHTERA",
  "KARYA ABADI",
  ...Array.from({ length: 200 }, (_, index) => `FILLER COMPANY ${index + 1}`),
].join("\n");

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

const UN_NAMES = ["ABU NASHUK", ...Array.from({ length: 200 }, (_, index) => `UN FILLER ${index + 1}`)].join(
  "\n",
);

function sampleIndex() {
  return buildSanctionsIndex([
    ...parseNameList(OFAC_NAMES, {
      list: "OFAC SDN",
      url: "https://www.opensanctions.org/datasets/us_ofac_sdn/",
    }),
    ...parseUnConsolidatedXml(UN_XML),
  ]);
}

function stubSources(t: { after: (fn: () => void) => void }) {
  const originalFetch = globalThis.fetch;
  resetSanctionsIndexCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("us_ofac_sdn/names.txt")) {
      return new Response(OFAC_NAMES, { status: 200 });
    }
    if (url.includes("consolidated.xml")) {
      return new Response(UN_XML, { status: 200 });
    }
    if (url.includes("un_sc_sanctions")) {
      return new Response(UN_NAMES, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetSanctionsIndexCache();
  });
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

test("daftar OFAC dan UN masuk ke satu indeks", () => {
  const index = sampleIndex();
  assert.ok(index.names >= 7);

  const matches = findSanctionsMatches(index, "Budi Santoso");
  assert.equal(matches.length, 1);
  assert.equal(matches[0].caption, "BUDI SANTOSO");
  assert.equal(matches[0].score, 1);
  assert.ok(matches[0].topics.includes("OFAC SDN"));

  const aliases = findSanctionsMatches(index, "Abu Nashuk");
  assert.equal(aliases.length, 1);
  assert.ok(aliases[0].topics.includes("UN Consolidated"));
  assert.match(aliases[0].id, /SDi\.007/);
});

test("nama yang tidak ada di daftar tidak dianggap kandidat", () => {
  const index = sampleIndex();
  assert.deepEqual(findSanctionsMatches(index, "Hotel Nusantara Jaya"), []);
  assert.deepEqual(findSanctionsMatches(index, "Budi"), []);
});

test("screening lead memakai daftar yang diunduh tanpa key", async (t) => {
  stubSources(t);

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

test("cadangan nama PBB dipakai bila XML daftar PBB gagal", async (t) => {
  const originalFetch = globalThis.fetch;
  resetSanctionsIndexCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("us_ofac_sdn/names.txt")) {
      return new Response(OFAC_NAMES, { status: 200 });
    }
    if (url.includes("consolidated.xml")) {
      return new Response("", { status: 503 });
    }
    if (url.includes("un_sc_sanctions")) {
      return new Response(UN_NAMES, { status: 200 });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    resetSanctionsIndexCache();
  });

  const result = await screenLeadSanctions(
    { name: "Hotel Nusantara Jaya", contactName: "Abu Nashuk" },
    {},
  );
  assert.equal(result.status, "review");
  assert.ok(result.lists.includes("UN Consolidated"));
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
