"use strict";
// Data layer. Same interface, two back ends:
//  - Supabase (PostgREST over fetch) when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are set  -> used on Vercel
//  - A local JSON file (data/dev-db.json) for offline development only.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const LIST_COLS = "id,user_id,model,source,image_name,threshold,object_count,counts,top_confidence,inference_ms,created_at,users(name,email)";
const enc = encodeURIComponent;

function supabase() {
  const url = process.env.SUPABASE_URL.replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  async function rest(table, { method = "GET", query = "", body, one = false } = {}) {
    const res = await fetch(`${url}/rest/v1/${table}${query ? "?" + query : ""}`, {
      method,
      headers: {
        apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json",
        ...(method !== "GET" ? { Prefer: "return=representation" } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = text; } }
    if (!res.ok) {
      const e = new Error((data && data.message) || `Database error (${res.status})`);
      e.status = res.status === 409 ? 409 : 500; e.code = data && data.code; throw e;
    }
    return one ? (Array.isArray(data) ? data[0] || null : data) : data;
  }
  const dateQ = (from, to) =>
    (from ? `&created_at=gte.${enc(from)}` : "") + (to ? `&created_at=lte.${enc(to)}` : "");
  return {
    kind: "supabase",
    users: {
      byEmail: (email) => rest("users", { query: `email=eq.${enc(email)}&select=*&limit=1`, one: true }),
      byId: (id) => rest("users", { query: `id=eq.${enc(id)}&select=*&limit=1`, one: true }),
      list: () => rest("users", { query: "select=id,name,email,role,created_at&order=created_at.asc" }),
      count: async () => (await rest("users", { query: "select=id&limit=1" })).length,
      create: (u) => rest("users", { method: "POST", body: u, one: true }),
      update: (id, patch) => rest("users", { method: "PATCH", query: `id=eq.${enc(id)}`, body: patch, one: true }),
      remove: (id) => rest("users", { method: "DELETE", query: `id=eq.${enc(id)}` })
    },
    detections: {
      insert: (d) => rest("detections", { method: "POST", body: d, one: true }),
      get: (id) => rest("detections", { query: `id=eq.${enc(id)}&select=*,users(name,email)&limit=1`, one: true }),
      list: ({ userId, model, from, to, limit = 500 }) =>
        rest("detections", {
          query: `select=${LIST_COLS}&order=created_at.desc&limit=${limit}` +
            (userId ? `&user_id=eq.${enc(userId)}` : "") + (model ? `&model=eq.${enc(model)}` : "") + dateQ(from, to)
        }),
      remove: (id) => rest("detections", { method: "DELETE", query: `id=eq.${enc(id)}` })
    },
    feedback: {
      insert: (f) => rest("feedback", { method: "POST", body: f, one: true }),
      list: ({ userId, limit = 500 }) =>
        rest("feedback", {
          query: `select=*,users(name,email),detections(model,image_name,created_at)&order=created_at.desc&limit=${limit}` +
            (userId ? `&user_id=eq.${enc(userId)}` : "")
        })
    }
  };
}

function devFile() {
  const file = process.env.DEV_DB_PATH || path.join(__dirname, "..", "data", "dev-db.json");
  const load = () => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { return { users: [], detections: [], feedback: [] }; }
  };
  const save = (db) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(db)); };
  const uname = (db, id) => { const u = db.users.find((x) => x.id === id); return u ? { name: u.name, email: u.email } : null; };
  const inRange = (r, from, to) => (!from || r.created_at >= from) && (!to || r.created_at <= to);
  const conflict = () => { const e = new Error("duplicate key"); e.status = 409; e.code = "23505"; return e; };
  return {
    kind: "dev-file",
    users: {
      byEmail: async (email) => load().users.find((u) => u.email === email) || null,
      byId: async (id) => load().users.find((u) => u.id === id) || null,
      list: async () => load().users.map(({ password_hash, ...u }) => u),
      count: async () => load().users.length,
      create: async (u) => {
        const db = load();
        if (db.users.some((x) => x.email === u.email)) throw conflict();
        const row = { id: crypto.randomUUID(), role: "user", created_at: new Date().toISOString(), ...u };
        db.users.push(row); save(db); return row;
      },
      update: async (id, patch) => {
        const db = load(); const u = db.users.find((x) => x.id === id);
        if (!u) return null; Object.assign(u, patch); save(db); return u;
      },
      remove: async (id) => {
        const db = load();
        db.users = db.users.filter((u) => u.id !== id);
        const gone = new Set(db.detections.filter((d) => d.user_id === id).map((d) => d.id));
        db.detections = db.detections.filter((d) => d.user_id !== id);
        db.feedback = db.feedback.filter((f) => f.user_id !== id && !gone.has(f.detection_id));
        save(db);
      }
    },
    detections: {
      insert: async (d) => {
        const db = load(); const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...d };
        db.detections.push(row); save(db); return row;
      },
      get: async (id) => {
        const db = load(); const d = db.detections.find((x) => x.id === id);
        return d ? { ...d, users: uname(db, d.user_id) } : null;
      },
      list: async ({ userId, model, from, to, limit = 500 }) => {
        const db = load();
        return db.detections
          .filter((d) => (!userId || d.user_id === userId) && (!model || d.model === model) && inRange(d, from, to))
          .sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, limit)
          .map(({ boxes, thumbnail, ...d }) => ({ ...d, users: uname(db, d.user_id) }));
      },
      remove: async (id) => {
        const db = load();
        db.detections = db.detections.filter((d) => d.id !== id);
        db.feedback = db.feedback.filter((f) => f.detection_id !== id);
        save(db);
      }
    },
    feedback: {
      insert: async (f) => {
        const db = load(); const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...f };
        db.feedback.push(row); save(db); return row;
      },
      list: async ({ userId, limit = 500 }) => {
        const db = load();
        return db.feedback.filter((f) => !userId || f.user_id === userId)
          .sort((a, b) => (a.created_at < b.created_at ? 1 : -1)).slice(0, limit)
          .map((f) => {
            const d = db.detections.find((x) => x.id === f.detection_id);
            return { ...f, users: uname(db, f.user_id), detections: d ? { model: d.model, image_name: d.image_name, created_at: d.created_at } : null };
          });
      }
    }
  };
}

let cached;
function getStore() {
  if (cached) return cached;
  if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) cached = supabase();
  else if (process.env.VERCEL) {
    const e = new Error("Database is not configured. Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Vercel > Settings > Environment Variables, then redeploy.");
    e.status = 500; throw e;
  } else cached = devFile();
  return cached;
}

// Lazy proxy so a missing configuration produces a readable API error instead of a crash on import.
module.exports = new Proxy({}, { get: (_, key) => getStore()[key] });
