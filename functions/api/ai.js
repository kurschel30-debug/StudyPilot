// StudyPilot built-in AI: forwards study requests to Google Gemini.
// The API key lives in the Cloudflare Pages environment variable GEMINI_API_KEY (Settings > Variables and Secrets) and never reaches the browser.
// Optional: GEMINI_MODEL (default gemini-3.5-flash-lite).

const MAX_BODY = 5_500_000;      // bytes; keeps requests within sane limits
const MAX_TEXT = 160_000;        // characters of notes per request
const MAX_IMAGES = 3;
const RATE = { limit: 20, windowMs: 10 * 60 * 1000 }; // per visitor IP, best effort
const hits = new Map();
const FALLBACK_MODELS = ["gemini-3.1-flash-lite", "gemini-3.6-flash", "gemini-3.8-flash"]; // all on Google's free tier

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE.windowMs);
  if (recent.length >= RATE.limit) { hits.set(ip, recent); return true; }
  recent.push(now); hits.set(ip, recent);
  if (hits.size > 5000) hits.clear(); // keep memory bounded
  return false;
}

// Cloudflare Pages Function: served at /api/ai
export async function onRequest({ request, env }) {
  const key = env.GEMINI_API_KEY;
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";

  if (request.method === "GET") return json({ ready: Boolean(key), provider: "gemini", model });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!key) return json({ error: "Built-in AI isn't set up yet (missing GEMINI_API_KEY)." }, 503);

  // Only accept requests from this site's own pages (blocks other websites from using your quota in browsers).
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(request.url).host) return json({ error: "Forbidden" }, 403);

  if (rateLimited(request.headers.get("cf-connecting-ip") || "unknown")) return json({ error: "Too many requests. Wait a few minutes and try again." }, 429);

  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY) return json({ error: "That request is too large. Try fewer or smaller files." }, 413);

  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const system = String(body.system || "").slice(0, 8000);
  const text = String(body.text || "").slice(0, MAX_TEXT);
  if (!text.trim()) return json({ error: "Empty request." }, 400);
  const images = (Array.isArray(body.images) ? body.images : [])
    .filter((i) => i && /^image\/(png|jpeg|webp|gif)$/.test(i.mimeType) && typeof i.data === "string")
    .slice(0, MAX_IMAGES);

  const payload = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [...images.map((i) => ({ inline_data: { mime_type: i.mimeType, data: i.data } })), { text }] }],
    generationConfig: { maxOutputTokens: 4096 },
  };

  // Try the main model, retry briefly when Google is busy, then fall back to other free models.
  const models = [...new Set([model, ...FALLBACK_MODELS])];
  let res, data = {};
  const tried = [];
  outer: for (const m of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(payload),
        });
      } catch {
        res = null; data = {};
        continue;
      }
      data = await res.json().catch(() => ({}));
      tried.push(`${m}:${res.status}`);
      if (res.ok) break outer;
      const busy = res.status === 503 || res.status === 500;
      if (busy && attempt === 0) { await new Promise((r) => setTimeout(r, 1200)); continue; }
      if (busy || res.status === 404) continue outer;   // try the next model
      break outer;                                       // key/quota/request problems: stop
    }
  }
  if (!res) return json({ error: "Couldn't reach Gemini. Try again in a moment." }, 502);
  if (!res.ok) {
    if (res.status === 429) return json({ error: "The free AI quota is used up for now. Try again later." }, 429);
    if (res.status === 503 || res.status === 500) return json({ error: `Google's free AI servers are very busy right now. Try again in a minute. (Tried ${tried.join(", ")})` }, 503);
    console.log("Gemini error", res.status, data?.error?.message);
    const detail = String(data?.error?.message || "").replace(/AIza[\w-]{20,}|AQ\.[\w.-]{10,}/g, "[key]").slice(0, 300);
    const hint = res.status === 400 || res.status === 401 || res.status === 403
      ? " Check that GEMINI_API_KEY is a valid key from aistudio.google.com/apikey." : "";
    return json({ error: `(Tried ${tried.join(", ")}) Gemini error ${res.status}: ${(detail || "no details").replace(/\.+$/, "")}.${hint}` }, 502);
  }
  const cand = data?.candidates?.[0];
  if (!cand) return json({ error: data?.promptFeedback?.blockReason ? "Gemini declined this request." : "Gemini returned no answer. Try again." }, 502);
  return json({ text: (cand.content?.parts || []).map((p) => p.text || "").join("").trim() });
}
