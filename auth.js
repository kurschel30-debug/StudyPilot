// StudyPilot accounts: email/password + optional Google sign-in, sessions, and per-user task sync.
// Storage: Cloudflare D1 database bound as env.DB. Tables are created automatically.
// Optional secrets: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (enables "Continue with Google").
// Optional variable: PBKDF2_ITERATIONS (password hashing strength; stored per user so it can change safely).

const SESSION_COOKIE = "sp_session";
const SESSION_DAYS = 30;
const enc = new TextEncoder();
let schemaReady = false;
const loginHits = new Map(); // best-effort per-IP throttle

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const randomToken = (bytes = 32) => b64(crypto.getRandomValues(new Uint8Array(bytes))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" }[c]));
const sha256 = async (text) => b64(await crypto.subtle.digest("SHA-256", enc.encode(text)));

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass_hash TEXT, salt TEXT, iters INTEGER,
      google_sub TEXT UNIQUE, plan TEXT NOT NULL DEFAULT 'none', created_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS user_data (
      user_id TEXT PRIMARY KEY, tasks TEXT NOT NULL, updated_at INTEGER NOT NULL)`),
  ]);
  // Add username column to databases created before usernames existed
  const cols = await db.prepare("PRAGMA table_info(users)").all();
  if (!cols.results.some((c) => c.name === "username")) {
    await db.prepare("ALTER TABLE users ADD COLUMN username TEXT").run();
  }
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users (username COLLATE NOCASE)").run();
  schemaReady = true;
}

async function hashPassword(password, saltB64, iters) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: fromB64(saltB64), iterations: iters }, key, 256);
  return b64(bits);
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function getCookie(request, name) {
  const m = (request.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}
const cookie = (name, value, maxAge) =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function createSession(db, userId) {
  const token = randomToken();
  const expires = Date.now() + SESSION_DAYS * 86400000;
  await db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").bind(await sha256(token), userId, expires).run();
  // Opportunistic cleanup of expired sessions
  await db.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(Date.now()).run();
  return cookie(SESSION_COOKIE, token, SESSION_DAYS * 86400);
}
async function currentUser(db, request) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  return await db.prepare(
    "SELECT u.id, u.email, u.username, u.plan, u.google_sub FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?"
  ).bind(await sha256(token), Date.now()).first();
}
const publicUser = (u) => ({ id: u.id, email: u.email, username: u.username || null, plan: u.plan, google: Boolean(u.google_sub) });

function sameOrigin(request) {
  const origin = request.headers.get("origin");
  return !origin || new URL(origin).host === new URL(request.url).host;
}
function throttled(ip) {
  const now = Date.now(), win = 10 * 60 * 1000;
  const recent = (loginHits.get(ip) || []).filter((t) => now - t < win);
  recent.push(now); loginHits.set(ip, recent);
  if (loginHits.size > 5000) loginHits.clear();
  return recent.length > 15;
}
const USERNAME_RE = /^[A-Za-z0-9_.]{3,20}$/;
const RESERVED = new Set(["admin", "administrator", "studypilot", "support", "help", "root", "system", "moderator", "staff", "official"]);
function usernameProblem(u) {
  if (!USERNAME_RE.test(u)) return "Usernames are 3–20 characters: letters, numbers, underscores, or periods.";
  if (/^[._]|[._]$|\.\./.test(u)) return "Usernames can't start or end with a period or underscore, or have two periods in a row.";
  if (RESERVED.has(u.toLowerCase())) return "That username is reserved. Try another.";
  return null;
}
async function usernameTaken(db, u, exceptId = "") {
  return Boolean(await db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id != ?").bind(u, exceptId).first());
}
const validEmail = (e) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);

export async function handleAccount(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (!env.DB) return json({ error: "Accounts aren't set up yet (no database connected)." }, 503);
  await ensureSchema(env.DB);
  const db = env.DB;
  const googleOn = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

  if (request.method !== "GET" && !sameOrigin(request)) return json({ error: "Forbidden" }, 403);

  // ---- Who am I ----
  if (path === "/api/auth/me" && request.method === "GET") {
    const user = await currentUser(db, request);
    return json({ user: user ? publicUser(user) : null, googleEnabled: googleOn });
  }

  // ---- Username availability (for the sign-up form) ----
  if (path === "/api/auth/username-available" && request.method === "GET") {
    const u = String(url.searchParams.get("u") || "").trim();
    const problem = usernameProblem(u);
    if (problem) return json({ available: false, reason: problem });
    return json({ available: !(await usernameTaken(db, u)), reason: null });
  }

  // ---- Sign up / sign in ----
  if ((path === "/api/auth/signup" || path === "/api/auth/login") && request.method === "POST") {
    if (throttled(request.headers.get("cf-connecting-ip") || "unknown")) return json({ error: "Too many attempts. Wait a few minutes and try again." }, 429);
    let body; try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (path === "/api/auth/signup") {
      if (!validEmail(email)) return json({ error: "Enter a valid email address." }, 400);
      const username = String(body.username || "").trim();
      const problem = usernameProblem(username);
      if (problem) return json({ error: problem }, 400);
      if (await usernameTaken(db, username)) return json({ error: "That username is taken. Try another." }, 409);
      if (password.length < 8) return json({ error: "Use a password with at least 8 characters." }, 400);
      if (password.length > 200) return json({ error: "That password is too long." }, 400);
      const existing = await db.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return json({ error: "An account with that email already exists. Try signing in." }, 409);
      const iters = Math.min(100000, Math.max(10000, Number(env.PBKDF2_ITERATIONS) || 25000));
      const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
      const id = crypto.randomUUID();
      await db.prepare("INSERT INTO users (id, email, username, pass_hash, salt, iters, plan, created_at) VALUES (?, ?, ?, ?, ?, ?, 'none', ?)")
        .bind(id, email, username, await hashPassword(password, salt, iters), salt, iters, Date.now()).run();
      return json({ user: { id, email, username, plan: "none", google: false } }, 200, { "set-cookie": await createSession(db, id) });
    }
    // Sign in with either email or username
    const ident = String(body.email || "").trim();
    if (!ident) return json({ error: "Enter your email or username." }, 400);
    const user = ident.includes("@")
      ? await db.prepare("SELECT * FROM users WHERE email = ?").bind(ident.toLowerCase()).first()
      : await db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").bind(ident).first();
    if (!user || !user.pass_hash) {
      return json({ error: user ? "This account uses Google sign-in. Use “Continue with Google.”" : "Wrong email, username, or password." }, 401);
    }
    const hash = await hashPassword(password, user.salt, user.iters);
    if (!safeEqual(hash, user.pass_hash)) return json({ error: "Wrong email, username, or password." }, 401);
    return json({ user: publicUser(user) }, 200, { "set-cookie": await createSession(db, user.id) });
  }

  // ---- Sign out ----
  if (path === "/api/auth/logout" && request.method === "POST") {
    const token = getCookie(request, SESSION_COOKIE);
    if (token) await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    return json({ ok: true }, 200, { "set-cookie": cookie(SESSION_COOKIE, "", 0) });
  }

  // ---- Google sign-in ----
  if (path === "/api/auth/google" && request.method === "GET") {
    if (!googleOn) return json({ error: "Google sign-in isn't set up yet." }, 503);
    const state = randomToken(16);
    const params = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${url.origin}/api/auth/google/callback`,
      response_type: "code", scope: "openid email", state, prompt: "select_account",
    });
    return new Response(null, { status: 302, headers: {
      location: `https://accounts.google.com/o/oauth2/v2/auth?${params}`,
      "set-cookie": `sp_oauth_state=${state}; Path=/api/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
    } });
  }
  if (path === "/api/auth/google/callback" && request.method === "GET") {
    const fail = (msg) => Response.redirect(`${url.origin}/?auth_error=${encodeURIComponent(msg)}`, 302);
    if (!googleOn) return fail("Google sign-in isn't set up yet.");
    const state = url.searchParams.get("state"), code = url.searchParams.get("code");
    if (!code || !state || state !== getCookie(request, "sp_oauth_state")) return fail("Google sign-in was cancelled or expired. Try again.");
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${url.origin}/api/auth/google/callback`, grant_type: "authorization_code" }),
    });
    const tok = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tok.access_token) return fail("Google sign-in failed. Try again.");
    const infoRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${tok.access_token}` } });
    const info = await infoRes.json().catch(() => ({}));
    if (!info.sub || !info.email || info.email_verified === false) return fail("Google didn't share a verified email.");
    const email = String(info.email).toLowerCase();
    let user = await db.prepare("SELECT * FROM users WHERE google_sub = ?").bind(info.sub).first();
    if (!user) {
      user = await db.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
      if (user) await db.prepare("UPDATE users SET google_sub = ? WHERE id = ?").bind(info.sub, user.id).run();
      else {
        const id = crypto.randomUUID();
        await db.prepare("INSERT INTO users (id, email, google_sub, plan, created_at) VALUES (?, ?, ?, 'none', ?)").bind(id, email, info.sub, Date.now()).run();
        user = { id };
      }
    }
    const headers = new Headers({ location: `${url.origin}/` });
    headers.append("set-cookie", await createSession(db, user.id));
    headers.append("set-cookie", "sp_oauth_state=; Path=/api/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
    return new Response(null, { status: 302, headers });
  }

  // ---- Everything below needs a signed-in user ----
  const user = await currentUser(db, request);
  if (!user) return json({ error: "Please sign in." }, 401);

  if (path === "/api/account/username" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const username = String(body.username || "").trim();
    const problem = usernameProblem(username);
    if (problem) return json({ error: problem }, 400);
    if (await usernameTaken(db, username, user.id)) return json({ error: "That username is taken. Try another." }, 409);
    try { await db.prepare("UPDATE users SET username = ? WHERE id = ?").bind(username, user.id).run(); }
    catch { return json({ error: "That username is taken. Try another." }, 409); }
    return json({ user: { ...publicUser(user), username } });
  }

  if (path === "/api/account/plan" && request.method === "POST") {
    let body; try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const plan = body.choice === "pro" ? "pro_waitlist" : body.choice === "free" ? "free" : null;
    if (!plan) return json({ error: "Invalid plan." }, 400);
    await db.prepare("UPDATE users SET plan = ? WHERE id = ?").bind(plan, user.id).run();
    return json({ user: { ...publicUser(user), plan } });
  }

  if (path === "/api/data") {
    if (request.method === "GET") {
      const row = await db.prepare("SELECT tasks, updated_at FROM user_data WHERE user_id = ?").bind(user.id).first();
      return json({ tasks: row ? JSON.parse(row.tasks) : null, updatedAt: row ? row.updated_at : 0 });
    }
    if (request.method === "PUT") {
      const text = await request.text();
      if (text.length > 1_000_000) return json({ error: "Too much data." }, 413);
      let body; try { body = JSON.parse(text); } catch { return json({ error: "Invalid request." }, 400); }
      if (!Array.isArray(body.tasks) || body.tasks.length > 5000) return json({ error: "Invalid tasks." }, 400);
      const now = Date.now();
      await db.prepare("INSERT INTO user_data (user_id, tasks, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET tasks = excluded.tasks, updated_at = excluded.updated_at")
        .bind(user.id, JSON.stringify(body.tasks), now).run();
      return json({ ok: true, updatedAt: now });
    }
  }
  return json({ error: "Not found" }, 404);
}
