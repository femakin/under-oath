// Tiny Ollama client for the auditor. Runs on the user's own Mac, so the agent's words never leave it.
// Default model: Qwen3 8B (set in .env as OATH_MODEL). Thinking off for speed and shorter output.

const DEFAULT_HOST = "http://localhost:11434";

/**
 * One chat call. Returns { text, prompt_tokens, completion_tokens, model, ms }.
 * format: "json" asks the model to return a single JSON object.
 */
export async function chat({ system, user, model, host, json = false, temperature = 0 }) {
  const url = `${host || process.env.OLLAMA_HOST || DEFAULT_HOST}/api/chat`;
  const t0 = Date.now();
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: model || process.env.OATH_MODEL || "qwen3:8b",
      stream: false,
      think: false,
      format: json ? "json" : undefined,
      options: { temperature, num_ctx: 8192 },
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        { role: "user", content: user },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Ollama said ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  return {
    text: body.message?.content ?? "",
    prompt_tokens: body.prompt_eval_count ?? 0,
    completion_tokens: body.eval_count ?? 0,
    model: body.model,
    ms: Date.now() - t0,
  };
}
