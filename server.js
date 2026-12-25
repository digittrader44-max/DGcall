import http from "node:http";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { openTokenStore, publicUser, LEASE_MS } from "./tokenStore.js";

const PORT = process.env.PORT || 3000;
const ROOT = path.dirname(new URL(import.meta.url).pathname);
const FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/admin": ["admin.html", "text/html; charset=utf-8"],
  "/admin.html": ["admin.html", "text/html; charset=utf-8"],
  "/dg-logo.webp": ["dg-logo.webp", "image/webp"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json"]
};

const store = await openTokenStore(ROOT);
console.log(`[tokens] storage: ${store.kind}`);

const send = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };
function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0, data = "";
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("too large")); req.destroy(); } else data += c; });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error("bad json")); } });
    req.on("error", reject);
  });
}
const validToken = (t) => typeof t === "string" && /^dg_[0-9a-f]{24}$/.test(t);
const validDevice = (d) => typeof d === "string" && d.length >= 8 && d.length <= 100;

// ---------- the admin password ----------
// Your admin password is stored here only as a salted scrypt hash (this repository is public — the password itself is never
// in the code). ADMIN_SECRET on Render, if you ever set it, replaces it.
const ADMIN_HASH = "scrypt$499d99bb7dab1ad7eb8c62da9265b2b6$96d4863daf03c344d50caedd18bec0d75bf80070cdea82bc981bf83344c904f4";
const adminOk = new Map();   // sha256(attempt) → true/false, so a heartbeat does not re-run scrypt every 30 s
function adminMatches(attempt) {
  attempt = String(attempt || "");
  if (!attempt) return false;
  const env = process.env.ADMIN_SECRET || "";
  if (env) { const a = Buffer.from(attempt), b = Buffer.from(env); return a.length === b.length && crypto.timingSafeEqual(a, b); }
  const key = crypto.createHash("sha256").update(attempt).digest("hex");
  if (adminOk.has(key)) return adminOk.get(key);
  const [, salt, hash] = ADMIN_HASH.split("$");
  const got = crypto.scryptSync(attempt, Buffer.from(salt, "hex"), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const ok = crypto.timingSafeEqual(got, Buffer.from(hash, "hex"));
  if (adminOk.size > 200) adminOk.clear();
  adminOk.set(key, ok);
  return ok;
}
// ---------- requireAdmin: x-admin-secret must be the admin password ----------
function requireAdmin(req, res) {
  if (!adminMatches(req.headers["x-admin-secret"])) { send(res, 401, { error: "Wrong admin password." }); return false; }
  return true;
}

const isAdmin = (req) => adminMatches(req.headers["x-admin-secret"]);
// ---------- requireDialerSession: the admin (x-admin-secret) — or a Bearer token + x-device-id, enabled, locked to this device ----------
async function requireDialerSession(req, res) {
  if (isAdmin(req)) return { label: "ADMIN", token: null, admin: true };
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim(), deviceId = String(req.headers["x-device-id"] || "");
  if (!validToken(token) || !validDevice(deviceId)) { send(res, 401, { error: "Enter your access token." }); return null; }
  const r = await store.get(token);
  if (!r) { send(res, 401, { error: "This token does not exist." }); return null; }
  if (!r.enabled) { send(res, 403, { error: "This token is currently disabled. Contact the administrator." }); return null; }
  if (r.active_device_id !== deviceId) { send(res, 401, { error: r.active_device_id ? "This token is now active on another device or browser." : "This device was unlocked by the administrator. Enter your token again." }); return null; }
  const t = await store.touch(token, deviceId, Date.now());
  if (!t) { send(res, 401, { error: "Session ended. Enter your token again." }); return null; }
  return t;
}

async function api(req, res, url) {
  const p = url.pathname, m = req.method;

  // ---------- admin ----------
  if (p === "/api/admin/tokens" && m === "GET") {
    if (!requireAdmin(req, res)) return;
    const now = Date.now();
    return send(res, 200, { users: (await store.list()).map((r) => publicUser(r, now)), storage: store.kind });
  }
  if (p === "/api/admin/tokens" && m === "POST") {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    const label = String(body.label || "").trim().slice(0, 80);
    if (!label) return send(res, 400, { error: "Enter the user's name." });
    return send(res, 201, { user: publicUser(await store.create(label)) });
  }
  if (p === "/api/admin/tokens/toggle" && m === "POST") {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    if (!validToken(body.token) || typeof body.enabled !== "boolean") return send(res, 400, { error: "Send { token, enabled }." });
    const r = await store.setEnabled(body.token, body.enabled);
    return r ? send(res, 200, { user: publicUser(r) }) : send(res, 404, { error: "Token not found." });
  }
  if (p === "/api/admin/tokens/unlock" && m === "POST") {
    if (!requireAdmin(req, res)) return;
    const body = await readJson(req);
    if (!validToken(body.token)) return send(res, 400, { error: "Send { token }." });
    const r = await store.unlock(body.token);
    return r ? send(res, 200, { user: publicUser(r) }) : send(res, 404, { error: "Token not found." });
  }

  // ---------- the Android app reports an error / crash it kept (text only, 8 KB max) ----------
  if (p === "/api/app-error" && m === "POST") {
    const body = await readJson(req, 16 * 1024).catch(() => ({}));
    const text = String(body.text || "").slice(0, 8000), ua = String(body.ua || "").slice(0, 300);
    if (!text) return send(res, 400, { error: "No text." });
    console.log(`[APP ERROR] ${ua}\n${text}`);
    try { if (store.logAppError) await store.logAppError(`${ua}\n${text}`); } catch (e) { console.warn("[APP ERROR] not saved:", e.message); }
    return send(res, 200, { ok: true });
  }

  // ---------- admin login on the dialer's sign-in screen (ADMIN_SECRET) — no token, no device lock ----------
  if (p === "/api/auth/admin" && m === "POST") {
    const body = await readJson(req);
    req.headers["x-admin-secret"] = String(body.secret || "");
    if (!isAdmin(req)) return send(res, 401, { error: "Wrong admin password." });
    return send(res, 200, { ok: true, user: { label: "ADMIN", admin: true } });
  }

  // ---------- user login: lock the token to this browser ----------
  if (p === "/api/auth/token" && m === "POST") {
    const body = await readJson(req);
    const token = String(body.token || "").trim(), deviceId = String(body.deviceId || "");
    if (!validDevice(deviceId)) return send(res, 400, { error: "Missing device id — reload the page." });
    if (!validToken(token)) return send(res, 401, { error: "That token is not valid." });
    const r = await store.get(token);
    if (!r) return send(res, 401, { error: "That token is not valid." });
    if (!r.enabled) return send(res, 403, { error: "This token is currently disabled. Contact the administrator." });
    const c = await store.claim(token, deviceId, Date.now());
    if (!c) {
      const again = await store.get(token);
      if (again && !again.enabled) return send(res, 403, { error: "This token is currently disabled. Contact the administrator." });
      return send(res, 409, { error: "This token is already active on another device or browser." });
    }
    return send(res, 200, { ok: true, user: { label: c.label, token: c.token }, leaseMinutes: LEASE_MS / 60000 });
  }

  // ---------- dialer session ----------
  if (p === "/api/dialer/heartbeat" && m === "GET") {
    const r = await requireDialerSession(req, res);
    if (!r) return;
    return send(res, 200, { ok: true, user: { label: r.label, token: r.token, admin: !!r.admin } });
  }
  if (p === "/api/dialer/logout" && m === "POST") {   // LOG OUT: frees this browser's lock so the token can be used elsewhere
    const r = await requireDialerSession(req, res);
    if (!r) return;
    if (r.token) await store.unlock(r.token);
    return send(res, 200, { ok: true });
  }
  // ---------- YOUR DIALER DATA (lead lists, VOICEMAIL / CALLBACK / INTERESTED / NOT INTERESTED results, log) ----------
  // saved on the server per user (the admin, or each agent's token) — kept through log out / log in / refresh / other devices
  if (p === "/api/dialer/data" && m === "GET") {
    const r = await requireDialerSession(req, res);
    if (!r) return;
    const d = await store.getData(r.admin ? "admin" : r.token);
    return send(res, 200, { data: d ? JSON.parse(d.data) : null, updatedAt: d ? d.updated_at : null });
  }
  if (p === "/api/dialer/data" && m === "PUT") {
    const r = await requireDialerSession(req, res);
    if (!r) return;
    const body = await readJson(req, 25 * 1024 * 1024);
    if (!body || typeof body.data !== "object" || !Array.isArray(body.data.lists)) return send(res, 400, { error: "Bad data." });
    await store.setData(r.admin ? "admin" : r.token, JSON.stringify(body.data));
    return send(res, 200, { ok: true });
  }
  // every other /api/dialer/* route needs a live session
  if (p.startsWith("/api/dialer/")) {
    const r = await requireDialerSession(req, res);
    if (!r) return;
    return send(res, 404, { error: "Not found." });
  }
  return send(res, 404, { error: "Not found." });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/health") return send(res, 200, { ok: true });
  if (url.pathname.startsWith("/api/")) {
    try { return await api(req, res, url); }
    catch (e) { console.error("[api]", e.message); return send(res, e.message === "bad json" || e.message === "too large" ? 400 : 500, { error: e.message === "bad json" ? "Bad request." : e.message === "too large" ? "Too much data — delete an old list." : "Server error — try again." }); }
  }
  const f = FILES[url.pathname];
  if (!f) { res.writeHead(404); return res.end("not found"); }
  try {
    const body = await readFile(path.join(ROOT, f[0]));
    res.writeHead(200, { "Content-Type": f[1], "Cache-Control": f[0].endsWith(".html") ? "no-cache" : "public, max-age=86400" });
    res.end(body);
  } catch {
    res.writeHead(500); res.end("error");
  }
});

server.listen(PORT, () => console.log(`DG CALL listening on ${PORT}`));
