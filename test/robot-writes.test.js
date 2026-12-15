import assert from "node:assert/strict";
import test from "node:test";

import { robotDueWorkCounts } from "../worker/robot.js";

function fakeCountDb({ jobs = 0, outbox = 0, screening = 0, cooldownUntil = "", fail = false } = {}) {
  return {
    prepare(sql) {
      const query = sql.replace(/\s+/g, " ");
      const statement = {
        bind: () => statement,
        run: async () => ({ meta: { changes: 0 } }),
        all: async () => ({ results: [] }),
        first: async () => {
          if (fail) throw new Error("d1 tidak tersedia");
          if (query.includes("FROM corporate_robot_jobs")) return { total: jobs };
          if (query.includes("FROM corporate_telegram_outbox")) return { total: outbox };
          if (query.includes("FROM corporate_leads")) return { total: screening };
          if (query.includes("FROM corporate_meta")) {
            return cooldownUntil
              ? { value: JSON.stringify({ until: cooldownUntil }) }
              : null;
          }
          return null;
        },
      };
      return statement;
    },
  };
}

test("tick robot tanpa antrean melaporkan nol pekerjaan", async () => {
  const due = await robotDueWorkCounts(fakeCountDb(), {});
  assert.deepEqual(due, { jobs: 0, outbox: 0, screening: 0 });
});

// Tick hanya butuh tanda "ada/tiada" agar tidak memindai semua baris. Angka dari
// query dibatasi menjadi 1 bila ada pekerjaan.
test("antrean job dan outbox yang jatuh tempo terdeteksi", async () => {
  const due = await robotDueWorkCounts(fakeCountDb({ jobs: 3, outbox: 2 }), {});
  assert.equal(due.jobs, 1);
  assert.equal(due.outbox, 1);
});

test("screening terdeteksi tanpa API key karena daftar sanksi gratis", async () => {
  const ready = await robotDueWorkCounts(fakeCountDb({ screening: 5 }), {});
  assert.equal(ready.screening, 1);
});

test("gagal membaca antrean membuat robot tetap berjalan", async () => {
  const due = await robotDueWorkCounts(fakeCountDb({ fail: true }), {});
  assert.equal(due.jobs, 1);
});
