# StudyPilot

AI-powered student productivity dashboard: planner, tasks & goals, and a Study Studio that turns uploaded notes (PDF, DOCX, TXT, images) into study guides, flashcards, and practice questions.

## Hosting
Works on **Cloudflare Pages** (recommended, free) or Netlify.

### Cloudflare Pages
- Connect this repo; framework preset: None; build command: blank; output directory: `/`.
- `functions/api/ai.js` serves the built-in AI at `/api/ai`.
- Add **`GEMINI_API_KEY`** under Settings → Variables and Secrets (type: Secret), then redeploy.

### Netlify
- `index.html` — the whole front end (no build step).
- `netlify/edge-functions/ai.js` — built-in AI endpoint at `/api/ai`; forwards requests to Google Gemini so visitors never need a key.
- Set the environment variable **`GEMINI_API_KEY`** (Functions scope) in Netlify, then redeploy. Optional: `GEMINI_MODEL` (default `gemini-2.5-flash`).

Never commit API keys to this repo.
