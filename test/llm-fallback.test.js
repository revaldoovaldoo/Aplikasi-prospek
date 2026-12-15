import assert from "node:assert/strict";
import test from "node:test";

import { askRobotLLM, robotLlmReady } from "../worker/llm.js";

test("LLM cadangan Workers AI aktif tanpa kunci", () => {
  assert.equal(robotLlmReady({ AI: { run: async () => ({ response: "ok" }) } }), true);
});

test("saat Gemini HTTP 429, jawaban diambil dari Workers AI", async () => {
  const originalFetch = globalThis.fetch;
  let aiCalled = 0;
  globalThis.fetch = (async () => ({
    ok: false,
    status: 429,
    json: async () => ({ error: { message: "quota exceeded" } }),
  }));
  try {
    const result = await askRobotLLM(
      {
        GEMINI_API_KEY: "uji",
        AI: {
          run: async (model, input) => {
            aiCalled += 1;
            assert.ok(model.startsWith("@cf/meta/llama"));
            assert.ok(input.messages.some((item) => item.role === "user"));
            return { response: '{"personName":"Budi Santoso","picPhone":"081234567890"}' };
          },
        },
      },
      { system: "Jawab JSON", user: "Ambil PIC", maxTokens: 100 },
    );
    assert.equal(aiCalled, 1);
    assert.equal(result.ok, true);
    assert.match(result.provider, /Workers AI/);
    assert.match(result.text, /Budi Santoso/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
