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
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0, data = "";
    req.on("data", (c) => { size += c.length; if (size > 64 * 1024) { reject(new Error("too large")); req.destroy(); } else data += c; });
    req.on("end", () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error("bad json")); } });
    req.on("error", reject);
  });
}
const validToken = (t) => typeof t === "string" && /^dg_[0-9a-f]{24}$/.test(t);
const validDevice = (d) => typeof d === "string" && d.length >= 8 && d.length <= 100;

// ---------- requireAdmin: x-admin-secret must equal ADMIN_SECRET ----------
function requireAdmin(req, res) {
  const secret = process.env.ADMIN_SECRET || "";
  if (!secret) { send(res, 503, { error: "ADMIN_SECRET is not set on the server." }); return false; }
  const got = Buffer.from(String(req.headers["x-admin-secret"] || "")), want = Buffer.from(secret);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) { send(res, 401, { error: "Wrong admin secret." }); return false; }
  return true;
}

const isAdmin = (req) => {
  const secret = process.env.ADMIN_SECRET || "";
  if (!secret) return false;
  const got = Buffer.from(String(req.headers["x-admin-secret"] || "")), want = Buffer.from(secret);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
};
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

  // ---------- admin login on the dialer's sign-in screen (ADMIN_SECRET) — no token, no device lock ----------
  if (p === "/api/auth/admin" && m === "POST") {
    const body = await readJson(req);
    if (!process.env.ADMIN_SECRET) return send(res, 503, { error: "ADMIN_SECRET is not set on the server (Render → dgcall → Environment)." });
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
    catch (e) { console.error("[api]", e.message); return send(res, e.message === "bad json" || e.message === "too large" ? 400 : 500, { error: e.message === "bad json" ? "Bad request." : "Server error — try again." }); }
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
