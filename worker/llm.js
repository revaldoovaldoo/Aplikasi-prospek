/**
 * LLM generik untuk tim Robot AI.
 *
 * Urutan provider: Gemini (Google AI Studio, gratis) lalu Groq (gratis).
 * Tidak ada kunci yang wajib; bila tidak ada, semua pemanggilan mengembalikan
 * { ok: false, configured: false } dan logika deterministik tetap dipakai.
 * Pola multi-agen (triage → riset → verifikasi → sintesis) mengikuti
 * shubhamsaboo/awesome-llm-apps, tetapi diterapkan sebagai langkah tambahan
 * di atas mesin deterministik yang sudah ada, bukan penggantinya.
 */

// Model pengganti harus ada dan cepat. gemini-3.8-flash butuh ~13 detik untuk
// jawaban pendek, terlalu lambat untuk tick cron; model lite ~0,7 detik.
const GEMINI_MODEL_FALLBACK = "gemini-3.1-flash-lite";

function clean(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

export function robotLlmConfigured(env = {}) {
  return Boolean(
    clean(env?.GEMINI_API_KEY) ||
      clean(env?.GROQ_API_KEY) ||
      (env?.AI && typeof env.AI.run === "function"),
  );
}

// Jeda singkat setelah HTTP 429 (kuota habis) agar robot tidak mengulang
// panggilan yang pasti gagal dan tidak membuang subrequest/waktu tick.
const LLM_COOLDOWN_MS = 15 * 60 * 1000;
let geminiCooldownUntil = 0;
let groqCooldownUntil = 0;
let workersAiCooldownUntil = 0;

/** True bila ada provider LLM yang terkonfigurasi dan tidak sedang dijeda. */
export function robotLlmReady(env = {}) {
  const gemini = clean(env?.GEMINI_API_KEY) && Date.now() >= geminiCooldownUntil;
  const groq = clean(env?.GROQ_API_KEY) && Date.now() >= groqCooldownUntil;
  const workersAi =
    env?.AI &&
    typeof env.AI.run === "function" &&
    Date.now() >= workersAiCooldownUntil;
  return Boolean(gemini || groq || workersAi);
}

export async function askRobotLLM(env = {}, options = {}) {
  const system = clean(options.system);
  const user = clean(options.user);
  const maxTokens = Math.max(80, Math.min(800, Number(options.maxTokens) || 320));
  const temperature = Number.isFinite(Number(options.temperature))
    ? Number(options.temperature)
    : 0.2;
  const prompt = [system, user].filter(Boolean).join("\n\n");

  const gemini = clean(env?.GEMINI_API_KEY);
  if (gemini && Date.now() >= geminiCooldownUntil) {
    // Model lama bisa dihentikan Google (HTTP 404). Bila itu terjadi, coba model
    // pengganti yang saat ini dipakai Google, supaya agen AI tetap menjawab.
    const configured = clean(env?.GEMINI_MODEL);
    const models = [...new Set([configured, GEMINI_MODEL_FALLBACK].filter(Boolean))];
    for (const model of models) {
      try {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${gemini}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              // Matikan mode berpikir agar jawaban singkat datang cepat; tick cron
              // hanya punya waktu terbatas dan LLM ini hanya menambah catatan.
              generationConfig: {
                temperature,
                maxOutputTokens: maxTokens,
                thinkingConfig: { thinkingBudget: 0 },
              },
            }),
            signal: AbortSignal.timeout(12_000),
          },
        );
        const data = await response.json().catch(() => null);
        const text = clean(
          data?.candidates?.[0]?.content?.parts
            ?.map((part) => part?.text || "")
            .join(" "),
        );
        if (response.ok && text) {
          return {
            ok: true,
            configured: true,
            text: text.slice(0, 2000),
            provider: `Gemini ${model}`,
            error: "",
          };
        }
        console.error(
          "robot_llm_gemini_error",
          response.status,
          clean(data?.error?.message) || "jawaban kosong",
        );
        if (response.status === 429) geminiCooldownUntil = Date.now() + LLM_COOLDOWN_MS;
        if (response.status !== 404) break;
      } catch (error) {
        console.error(
          "robot_llm_gemini_error",
          error instanceof Error ? error.message : "unknown error",
        );
        break;
      }
    }
  }

  const groq = clean(env?.GROQ_API_KEY);
  if (groq && Date.now() >= groqCooldownUntil) {
    const model = clean(env?.GROQ_MODEL) || "llama-3.3-70b-versatile";
    try {
      const response = await fetch(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${groq}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            temperature,
            max_tokens: maxTokens,
          }),
          signal: AbortSignal.timeout(20_000),
        },
      );
      const data = await response.json().catch(() => null);
      const text = clean(data?.choices?.[0]?.message?.content);
      if (response.ok && text) {
        return {
          ok: true,
          configured: true,
          text: text.slice(0, 2000),
          provider: `Groq ${model}`,
          error: "",
        };
      }
      console.error(
        "robot_llm_groq_error",
        response.status,
        clean(data?.error?.message) || "jawaban kosong",
      );
      if (response.status === 429) groqCooldownUntil = Date.now() + LLM_COOLDOWN_MS;
    } catch (error) {
      console.error(
        "robot_llm_groq_error",
        error instanceof Error ? error.message : "unknown error",
      );
    }
  }

  // Cadangan gratis bawaan Cloudflare: Workers AI (10.000 neuron/hari, tanpa
  // kunci). Aktif lewat binding AI saat kuota Gemini habis atau GROQ kosong.
  const ai = env?.AI;
  if (ai && typeof ai.run === "function" && Date.now() >= workersAiCooldownUntil) {
    const configuredModel = clean(env?.WORKERS_AI_MODEL);
    const models = [
      ...new Set(
        [
          configuredModel,
          "@cf/meta/llama-3.1-8b-instruct-fast",
          "@cf/meta/llama-3.1-8b-instruct",
          "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        ].filter(Boolean),
      ),
    ];
    for (const model of models) {
      try {
        const data = await ai.run(model, {
          messages: [
            system ? { role: "system", content: system } : null,
            { role: "user", content: user },
          ].filter(Boolean),
          max_tokens: maxTokens,
          temperature,
        });
        const text = clean(
          data?.response ||
            data?.choices?.[0]?.message?.content ||
            data?.result?.response,
        );
        if (text) {
          return {
            ok: true,
            configured: true,
            text: text.slice(0, 2000),
            provider: `Cloudflare Workers AI ${model}`,
            error: "",
          };
        }
        console.error("robot_llm_workers_ai_empty", model);
      } catch (error) {
        const message = error instanceof Error ? error.message : "unknown error";
        console.error("robot_llm_workers_ai_error", model, message);
        if (/3036|429|quota|limit|capacity|neurons/i.test(message)) {
          workersAiCooldownUntil = Date.now() + LLM_COOLDOWN_MS;
          break;
        }
      }
    }
  }

  if (!robotLlmConfigured(env)) {
    return {
      ok: false,
      configured: false,
      text: "",
      provider: "",
      error:
        "LLM belum dikonfigurasi (GEMINI_API_KEY/GROQ_API_KEY/binding AI).",
    };
  }
  if (!robotLlmReady(env)) {
    return {
      ok: false,
      configured: true,
      text: "",
      provider: "",
      error: "Kuota LLM sementara habis (HTTP 429). Dicoba lagi nanti.",
    };
  }
  return {
    ok: false,
    configured: true,
    text: "",
    provider: "",
    error: "LLM tidak mengembalikan jawaban.",
  };
}
