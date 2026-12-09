// Cloudflare Worker entry: serves the site from /public, the built-in AI at /api/ai,
// and accounts + task sync at /api/auth/* , /api/account/* and /api/data.
import { onRequest } from "./functions/api/ai.js";
import { handleAccount } from "./auth.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/ai") return onRequest({ request, env });
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/api/account/") || url.pathname === "/api/data") {
      try { return await handleAccount(request, env); }
      catch (e) {
        console.log("account error", e && e.stack || e);
        return new Response(JSON.stringify({ error: "Something went wrong on our side. Try again." }), { status: 500, headers: { "content-type": "application/json" } });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
