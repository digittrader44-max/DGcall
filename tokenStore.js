// DG CALL access tokens — PostgreSQL on Render (DATABASE_URL), or a local JSON file when DATABASE_URL is not set (local dev only).
//
// Table dialer_tokens:
//   token TEXT PRIMARY KEY · label TEXT NOT NULL · enabled BOOLEAN NOT NULL DEFAULT TRUE · active_device_id TEXT NULL ·
//   last_active_at BIGINT NULL (ms) · registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
//
// Device lease: a token is locked to one browser (deviceId) while last_active_at is less than LEASE_MS old.
import crypto from "node:crypto";
import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";

export const LEASE_MS = 30 * 60 * 1000;   // 30-minute rolling inactivity lease
export const newToken = () => "dg_" + crypto.randomBytes(12).toString("hex");   // dg_ + 24 hex characters

const leaseActive = (r, now) => !!r.active_device_id && r.last_active_at != null && now - Number(r.last_active_at) < LEASE_MS;
export function publicUser(r, now = Date.now()) {
  return {
    token: r.token,
    label: r.label,
    enabled: !!r.enabled,
    registered_at: r.registered_at instanceof Date ? r.registered_at.toISOString() : r.registered_at,
    locked: leaseActive(r, now),
    last_active_at: r.last_active_at == null ? null : Number(r.last_active_at)
  };
}

// ---------- PostgreSQL ----------
async function pgStore(url) {
  const { default: pg } = await import("pg");
  const host = (() => { try { return new URL(url).hostname; } catch { return ""; } })();
  // Render's internal URL (host without dots) has no SSL; the external URL and other hosted databases need it
  const ssl = /\./.test(host) && host !== "localhost" && host !== "127.0.0.1" && process.env.PGSSLMODE !== "disable" ? { rejectUnauthorized: false } : false;
  const pool = new pg.Pool({ connectionString: url, ssl, max: 5 });
  await pool.query(`CREATE TABLE IF NOT EXISTS dialer_tokens (
    token TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    active_device_id TEXT NULL,
    last_active_at BIGINT NULL,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // each user's dialer data (lead lists, call results, log) — owner = "admin" or the agent's token
  await pool.query(`CREATE TABLE IF NOT EXISTS dialer_data (
    owner TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // errors / crashes reported by the Android app (newest 200 kept)
  await pool.query(`CREATE TABLE IF NOT EXISTS dialer_app_errors (
    id SERIAL PRIMARY KEY,
    at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    info TEXT NOT NULL
  )`);
  const one = async (sql, args) => (await pool.query(sql, args)).rows[0] || null;
  return {
    kind: "postgres",
    async logAppError(info) {
      await pool.query("INSERT INTO dialer_app_errors (info) VALUES ($1)", [info]);
      await pool.query("DELETE FROM dialer_app_errors WHERE id NOT IN (SELECT id FROM dialer_app_errors ORDER BY id DESC LIMIT 200)");
    },
    async getData(owner) { const r = await one("SELECT data, updated_at FROM dialer_data WHERE owner = $1", [owner]); return r ? { data: r.data, updated_at: r.updated_at } : null; },
    async setData(owner, data) {
      await pool.query("INSERT INTO dialer_data (owner, data, updated_at) VALUES ($1, $2, NOW()) ON CONFLICT (owner) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()", [owner, data]);
    },
    async create(label) {
      return one("INSERT INTO dialer_tokens (token, label) VALUES ($1, $2) RETURNING *", [newToken(), label]);
    },
    async list() {
      return (await pool.query("SELECT * FROM dialer_tokens ORDER BY registered_at DESC")).rows;
    },
    async get(token) { return one("SELECT * FROM dialer_tokens WHERE token = $1", [token]); },
    async setEnabled(token, enabled) {
      return one(enabled
        ? "UPDATE dialer_tokens SET enabled = TRUE WHERE token = $1 RETURNING *"
        : "UPDATE dialer_tokens SET enabled = FALSE, active_device_id = NULL, last_active_at = NULL WHERE token = $1 RETURNING *", [token]);
    },
    async unlock(token) {
      return one("UPDATE dialer_tokens SET active_device_id = NULL, last_active_at = NULL WHERE token = $1 RETURNING *", [token]);
    },
    // claim the token for this device in ONE statement (two browsers at the same moment cannot both win)
    async claim(token, deviceId, now) {
      return one(`UPDATE dialer_tokens SET active_device_id = $2, last_active_at = $3
        WHERE token = $1 AND enabled = TRUE
          AND (active_device_id IS NULL OR active_device_id = $2 OR last_active_at IS NULL OR last_active_at < $4)
        RETURNING *`, [token, deviceId, now, now - LEASE_MS]);
    },
    async touch(token, deviceId, now) {
      return one("UPDATE dialer_tokens SET last_active_at = $3 WHERE token = $1 AND enabled = TRUE AND active_device_id = $2 RETURNING *", [token, deviceId, now]);
    }
  };
}

// ---------- local JSON file (only when DATABASE_URL is not set) ----------
async function jsonStore(file) {
  let rows = [];
  try { rows = JSON.parse(await readFile(file, "utf8")); if (!Array.isArray(rows)) rows = []; } catch { rows = []; }
  let chain = Promise.resolve();
  const persist = () => (chain = chain.then(async () => { const tmp = file + ".tmp"; await writeFile(tmp, JSON.stringify(rows, null, 2)); await rename(tmp, file); }).catch((e) => console.error("[tokens] save failed:", e.message)));
  const find = (t) => rows.find((r) => r.token === t) || null;
  const dataFile = file.replace(/tokens\.json$/, "dialer-data.json");
  let blobs = {}; try { blobs = JSON.parse(await readFile(dataFile, "utf8")) || {}; } catch { blobs = {}; }
  let dchain = Promise.resolve();
  const persistData = () => (dchain = dchain.then(async () => { const tmp = dataFile + ".tmp"; await writeFile(tmp, JSON.stringify(blobs)); await rename(tmp, dataFile); }).catch((e) => console.error("[data] save failed:", e.message)));
  const out = (r) => (r ? { ...r } : null);
  return {
    kind: "json",
    async getData(owner) { return blobs[owner] ? { data: blobs[owner].data, updated_at: blobs[owner].updated_at } : null; },
    async setData(owner, data) { blobs[owner] = { data, updated_at: new Date().toISOString() }; await persistData(); },
    async create(label) { const r = { token: newToken(), label, enabled: true, active_device_id: null, last_active_at: null, registered_at: new Date().toISOString() }; rows.push(r); await persist(); return out(r); },
    async list() { return rows.slice().sort((a, b) => String(b.registered_at).localeCompare(String(a.registered_at))).map(out); },
    async get(t) { return out(find(t)); },
    async setEnabled(t, enabled) { const r = find(t); if (!r) return null; r.enabled = !!enabled; if (!enabled) { r.active_device_id = null; r.last_active_at = null; } await persist(); return out(r); },
    async unlock(t) { const r = find(t); if (!r) return null; r.active_device_id = null; r.last_active_at = null; await persist(); return out(r); },
    async claim(t, deviceId, now) {
      const r = find(t); if (!r || !r.enabled) return null;
      if (r.active_device_id && r.active_device_id !== deviceId && r.last_active_at != null && r.last_active_at >= now - LEASE_MS) return null;
      r.active_device_id = deviceId; r.last_active_at = now; await persist(); return out(r);
    },
    async touch(t, deviceId, now) {
      const r = find(t); if (!r || !r.enabled || r.active_device_id !== deviceId) return null;
      r.last_active_at = now; await persist(); return out(r);
    }
  };
}

export async function openTokenStore(root) {
  if (process.env.DATABASE_URL) return pgStore(process.env.DATABASE_URL);
  console.warn("[tokens] DATABASE_URL is not set — using the local file tokens.json (local development only; it is wiped on every Render deploy).");
  return jsonStore(path.join(root, "tokens.json"));
}
