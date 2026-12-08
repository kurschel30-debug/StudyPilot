// Cloudflare Worker entry: serves the site from /public and the built-in AI at /api/ai.
import { onRequest } from "./functions/api/ai.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/ai") return onRequest({ request, env });
    return env.ASSETS.fetch(request);
  },
};
