# StudyPilot

AI-powered student productivity dashboard: planner, tasks & goals, and a Study Studio that turns uploaded notes (PDF, DOCX, TXT, images) into study guides, flashcards, and practice questions.

## Hosting
Works on **Cloudflare Pages** (recommended, free) or Netlify.

### Cloudflare Workers (current setup)
- `wrangler.jsonc` + `worker.js`: site files in `public/`, AI at `/api/ai`. Deploy command: `npx wrangler deploy`.
- Add **`GEMINI_API_KEY`** in the Worker's Settings → Variables and Secrets (type: Secret).

### Cloudflare Pages (alternative)
- Connect this repo; framework preset: None; build command: blank; output directory: `public`.
- `functions/api/ai.js` serves the built-in AI at `/api/ai`.
- Add **`GEMINI_API_KEY`** under Settings → Variables and Secrets (type: Secret), then redeploy.

### Netlify
- `public/index.html` — the whole front end (no build step).
- `netlify/edge-functions/ai.js` — built-in AI endpoint at `/api/ai`; forwards requests to Google Gemini so visitors never need a key.
- Set the environment variable **`GEMINI_API_KEY`** (Functions scope) in Netlify, then redeploy. Optional: `GEMINI_MODEL` (default `gemini-3.5-flash-lite`).

Never commit API keys to this repo.

## Accounts (sign up / sign in / plans)
- `auth.js`: accounts with a unique username (3–20 letters, numbers, `_` or `.`; sign in with username or email), email + password (salted PBKDF2 hashes), 30-day session cookies, per-user task sync, Pro-waitlist / Free plan choice.
- Needs a Cloudflare **D1** database bound as `DB` in `wrangler.jsonc`. Tables are created automatically.
- Until a database is connected, the site runs without accounts (no sign-in screen).
- Optional Google sign-in: add secrets `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (OAuth client, redirect URI `https://<your-site>/api/auth/google/callback`).
