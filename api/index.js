"use strict";
// One serverless function that serves every /api/* route (keeps Vercel's function count at 1).
// The same handler is used by local.cjs for local development.
const { send, readJson, httpError } = require("../lib/http");
const auth = require("../lib/auth");
const store = require("../lib/store");
const models = require("../models.json");

const MODEL_IDS = models.map((m) => m.id);
const ALL_LABELS = [...new Set(models.flatMap((m) => m.labels))];
const FEEDBACK_TYPES = ["incorrect_label", "false_detection", "missed_object"];
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const UUID_RE = /^[0-9a-f-]{36}$/i;

// --- tiny in-memory login throttle (best effort; resets when the serverless instance restarts) ---
const attempts = new Map();
function throttle(key) {
  const now = Date.now(); const rec = (attempts.get(key) || []).filter((t) => now - t < 10 * 60 * 1000);
  if (rec.length >= 10) throw httpError(429, "Too many sign-in attempts. Wait a few minutes and try again.");
  rec.push(now); attempts.set(key, rec);
}

// ---------- validation ----------
function cleanName(v) {
  const s = String(v || "").trim();
  if (s.length < 2 || s.length > 60) throw httpError(400, "Name must be 2 to 60 characters.");
  return s;
}
function cleanEmail(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!EMAIL_RE.test(s)) throw httpError(400, "Enter a valid email address.");
  return s;
}
function cleanPassword(v) {
  const s = String(v || "");
  if (s.length < 8 || s.length > 100) throw httpError(400, "Password must be 8 to 100 characters.");
  return s;
}
const num = (v, min, max, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw httpError(400, `${name} must be a number from ${min} to ${max}.`);
  return n;
};

function cleanDetection(b) {
  const model = models.find((m) => m.id === b.model);
  if (!model) throw httpError(400, `model must be one of: ${MODEL_IDS.join(", ")}.`);
  const source = b.source === "camera" ? "camera" : b.source === "upload" ? "upload" : null;
  if (!source) throw httpError(400, "source must be 'upload' or 'camera'.");
  if (!b.counts || typeof b.counts !== "object" || Array.isArray(b.counts)) throw httpError(400, "counts must be an object.");
  const counts = {};
  for (const [label, n] of Object.entries(b.counts)) {
    if (!model.labels.includes(label)) throw httpError(400, `Class '${label}' does not belong to model '${model.id}'.`);
    counts[label] = Math.round(num(n, 0, 10000, "count"));
  }
  const boxes = Array.isArray(b.boxes) ? b.boxes.slice(0, 300).map((x) => {
    if (!model.labels.includes(x.label)) throw httpError(400, "A box has an unknown class label.");
    return { label: x.label, score: +num(x.score, 0, 1, "score").toFixed(4),
      left: Math.round(num(x.left, -1, 100000, "left")), top: Math.round(num(x.top, -1, 100000, "top")),
      right: Math.round(num(x.right, -1, 100000, "right")), bottom: Math.round(num(x.bottom, -1, 100000, "bottom")) };
  }) : [];
  const objectCount = Math.round(num(b.object_count, 0, 10000, "object_count"));
  if (objectCount !== Object.values(counts).reduce((a, c) => a + c, 0)) throw httpError(400, "object_count does not match counts.");
  let thumbnail = null;
  if (b.thumbnail) {
    if (typeof b.thumbnail !== "string" || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(b.thumbnail) || b.thumbnail.length > 450000)
      throw httpError(400, "thumbnail must be a JPEG data URL under 450 KB.");
    thumbnail = b.thumbnail;
  }
  return {
    model: model.id, source, image_name: String(b.image_name || "").slice(0, 200) || null,
    threshold: +num(b.threshold, 0, 1, "threshold").toFixed(4), object_count: objectCount, counts,
    top_confidence: b.top_confidence == null ? null : +num(b.top_confidence, 0, 1, "top_confidence").toFixed(4),
    inference_ms: b.inference_ms == null ? null : +num(b.inference_ms, 0, 600000, "inference_ms").toFixed(1),
    boxes, thumbnail
  };
}

// Filters that run in the database (user, model, dates) and in code (class, text search).
function parseFilters(user, q) {
  const f = { limit: 1000 };
  const wantsAll = q.scope === "all" && user.role === "admin";
  f.userId = wantsAll ? null : user.id;
  if (q.model) { if (!MODEL_IDS.includes(q.model)) throw httpError(400, "Unknown model filter."); f.model = q.model; }
  const d = (v, end) => {
    if (!v) return null;
    const t = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + (end ? "T23:59:59.999Z" : "T00:00:00.000Z")) : new Date(v);
    if (isNaN(t)) throw httpError(400, "Invalid date filter.");
    return t.toISOString();
  };
  f.from = d(q.from, false); f.to = d(q.to, true);
  if (q.days) { const n = Math.round(num(q.days, 1, 3650, "days")); f.from = new Date(Date.now() - n * 86400000).toISOString(); }
  f.cls = q.class || null; f.text = (q.q || "").trim().toLowerCase();
  if (f.cls && !ALL_LABELS.includes(f.cls)) throw httpError(400, "Unknown class filter.");
  return f;
}
async function filteredDetections(user, q) {
  const f = parseFilters(user, q);
  let rows = await store.detections.list(f);
  if (f.cls) rows = rows.filter((r) => (r.counts || {})[f.cls] > 0);
  if (f.text) rows = rows.filter((r) => [r.image_name, r.model, r.id, r.users && r.users.name, r.users && r.users.email, Object.keys(r.counts || {}).join(" ")]
    .some((s) => String(s || "").toLowerCase().includes(f.text)));
  return { rows, filters: f };
}

function csvCell(v) {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // block spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function computeStats(rows, cls) {
  const byModel = {}, byClass = {}, bySource = {}, byDay = {};
  let objects = 0, confSum = 0, confN = 0, msSum = 0, msN = 0, zero = 0;
  for (const r of rows) {
    const m = (byModel[r.model] ||= { runs: 0, objects: 0, ms_sum: 0, ms_n: 0 });
    m.runs++; m.objects += r.object_count;
    if (r.inference_ms != null) { m.ms_sum += +r.inference_ms; m.ms_n++; msSum += +r.inference_ms; msN++; }
    for (const [label, n] of Object.entries(r.counts || {})) if (!cls || label === cls) byClass[label] = (byClass[label] || 0) + n;
    bySource[r.source] = (bySource[r.source] || 0) + 1;
    const day = String(r.created_at).slice(0, 10);
    const d = (byDay[day] ||= { day, runs: 0, objects: 0 }); d.runs++; d.objects += r.object_count;
    objects += cls ? ((r.counts || {})[cls] || 0) : r.object_count;
    if (r.object_count === 0) zero++;
    if (r.top_confidence != null && r.object_count > 0) { confSum += +r.top_confidence; confN++; }
  }
  for (const m of Object.values(byModel)) { m.avg_ms = m.ms_n ? +(m.ms_sum / m.ms_n).toFixed(1) : null; delete m.ms_sum; delete m.ms_n; }
  return {
    total_runs: rows.length, total_objects: objects, zero_object_runs: zero,
    avg_confidence: confN ? +(confSum / confN).toFixed(4) : null,
    avg_inference_ms: msN ? +(msSum / msN).toFixed(1) : null,
    by_model: byModel, by_class: byClass, by_source: bySource,
    by_day: Object.values(byDay).sort((a, b) => (a.day < b.day ? -1 : 1)),
    confidence_trend: rows.filter((r) => r.top_confidence != null).slice(0, 20).reverse()
      .map((r) => ({ at: r.created_at, model: r.model, confidence: +r.top_confidence })),
    records: rows.slice(0, 200).map((r) => ({ id: r.id, created_at: r.created_at, model: r.model, image_name: r.image_name,
      object_count: cls ? ((r.counts || {})[cls] || 0) : r.object_count, counts: r.counts,
      top_confidence: r.top_confidence, source: r.source }))
  };
}

// ---------- route table ----------
const routes = [];
const route = (method, pattern, opts, fn) => routes.push({ method, re: new RegExp("^" + pattern.replace(/:id/g, "([^/]+)") + "$"), opts, fn });

route("GET", "/health", {}, async ({ res }) => send(res, 200, { ok: true, time: new Date().toISOString() }));
route("GET", "/models", {}, async ({ res }) => send(res, 200, models));

// --- authentication ---
route("POST", "/auth/register", {}, async ({ req, res }) => {
  const b = await readJson(req);
  const name = cleanName(b.name), email = cleanEmail(b.email), password = cleanPassword(b.password);
  if (await store.users.byEmail(email)) throw httpError(409, "An account with this email already exists.");
  const first = (await store.users.count()) === 0;
  const adminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const role = first || (adminEmail && email === adminEmail) ? "admin" : "user";
  let user;
  try { user = await store.users.create({ name, email, password_hash: await auth.hashPassword(password), role }); }
  catch (e) { if (e.status === 409) throw httpError(409, "An account with this email already exists."); throw e; }
  send(res, 201, { user: auth.publicUser(user) }, { "Set-Cookie": auth.sessionCookie(req, auth.signToken({ sub: user.id })) });
});

route("POST", "/auth/login", {}, async ({ req, res }) => {
  const b = await readJson(req);
  const email = String(b.email || "").trim().toLowerCase();
  throttle(`${req.headers["x-forwarded-for"] || req.socket.remoteAddress}|${email}`);
  const user = email ? await store.users.byEmail(email) : null;
  const ok = user ? await auth.verifyPassword(String(b.password || ""), user.password_hash) : (await auth.hashPassword("x"), false);
  if (!ok) throw httpError(401, "Invalid email or password.");
  send(res, 200, { user: auth.publicUser(user) }, { "Set-Cookie": auth.sessionCookie(req, auth.signToken({ sub: user.id })) });
});

route("POST", "/auth/logout", {}, async ({ req, res }) => send(res, 200, { ok: true }, { "Set-Cookie": auth.clearCookie(req) }));
route("GET", "/auth/me", { auth: true }, async ({ res, user }) => send(res, 200, { user }));

// --- user management (administrator only) ---
route("GET", "/users", { auth: true, admin: true }, async ({ res }) => send(res, 200, await store.users.list()));

route("POST", "/users", { auth: true, admin: true }, async ({ req, res }) => {
  const b = await readJson(req);
  const email = cleanEmail(b.email);
  if (await store.users.byEmail(email)) throw httpError(409, "An account with this email already exists.");
  const role = b.role === "admin" ? "admin" : "user";
  const u = await store.users.create({ name: cleanName(b.name), email, password_hash: await auth.hashPassword(cleanPassword(b.password)), role });
  send(res, 201, auth.publicUser(u));
});

route("PATCH", "/users/:id", { auth: true, admin: true }, async ({ req, res, params, user }) => {
  if (!UUID_RE.test(params[0])) throw httpError(400, "Invalid user id.");
  const b = await readJson(req); const patch = {};
  if (b.role !== undefined) {
    if (!["user", "admin"].includes(b.role)) throw httpError(400, "role must be 'user' or 'admin'.");
    if (params[0] === user.id && b.role !== "admin") throw httpError(400, "You cannot remove your own administrator role.");
    patch.role = b.role;
  }
  if (b.name !== undefined) patch.name = cleanName(b.name);
  if (b.password) patch.password_hash = await auth.hashPassword(cleanPassword(b.password));
  if (!Object.keys(patch).length) throw httpError(400, "Nothing to update.");
  const u = await store.users.update(params[0], patch);
  if (!u) throw httpError(404, "User not found.");
  send(res, 200, auth.publicUser(u));
});

route("DELETE", "/users/:id", { auth: true, admin: true }, async ({ res, params, user }) => {
  if (!UUID_RE.test(params[0])) throw httpError(400, "Invalid user id.");
  if (params[0] === user.id) throw httpError(400, "You cannot delete your own account.");
  if (!(await store.users.byId(params[0]))) throw httpError(404, "User not found.");
  await store.users.remove(params[0]);
  send(res, 200, { ok: true });
});

// --- detections ---
route("POST", "/detections", { auth: true }, async ({ req, res, user }) => {
  const row = cleanDetection(await readJson(req));
  const saved = await store.detections.insert({ ...row, user_id: user.id });
  const { thumbnail, boxes, ...light } = saved;
  send(res, 201, light);
});

route("GET", "/detections", { auth: true }, async ({ res, user, query }) => {
  const { rows } = await filteredDetections(user, query);
  send(res, 200, rows);
});

route("GET", "/detections/:id", { auth: true }, async ({ res, params, user }) => {
  if (!UUID_RE.test(params[0])) throw httpError(400, "Invalid record id.");
  const d = await store.detections.get(params[0]);
  if (!d || (d.user_id !== user.id && user.role !== "admin")) throw httpError(404, "Detection record not found.");
  send(res, 200, d);
});

route("DELETE", "/detections/:id", { auth: true }, async ({ res, params, user }) => {
  if (!UUID_RE.test(params[0])) throw httpError(400, "Invalid record id.");
  const d = await store.detections.get(params[0]);
  if (!d || (d.user_id !== user.id && user.role !== "admin")) throw httpError(404, "Detection record not found.");
  await store.detections.remove(params[0]);
  send(res, 200, { ok: true });
});

route("GET", "/stats", { auth: true }, async ({ res, user, query }) => {
  const { rows, filters } = await filteredDetections(user, query);
  send(res, 200, computeStats(rows, filters.cls));
});

route("GET", "/reports/detections.csv", { auth: true }, async ({ res, user, query }) => {
  const { rows } = await filteredDetections(user, query);
  const head = ["id", "created_at_utc", "user", "model", "source", "image", "threshold_pct", "objects", "classes", "top_confidence_pct", "inference_ms"];
  const lines = [head.join(",")];
  for (const r of rows) {
    lines.push([r.id, r.created_at, r.users ? r.users.email : "", r.model, r.source, r.image_name, Math.round(r.threshold * 100), r.object_count,
      Object.entries(r.counts || {}).map(([k, v]) => `${k}:${v}`).join(" "),
      r.top_confidence == null ? "" : (r.top_confidence * 100).toFixed(1), r.inference_ms ?? ""].map(csvCell).join(","));
  }
  send(res, 200, lines.join("\r\n") + "\r\n", {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="petdetect-report-${new Date().toISOString().slice(0, 10)}.csv"`
  });
});

// --- feedback on incorrect detections ---
route("POST", "/feedback", { auth: true }, async ({ req, res, user }) => {
  const b = await readJson(req);
  if (!FEEDBACK_TYPES.includes(b.type)) throw httpError(400, `type must be one of: ${FEEDBACK_TYPES.join(", ")}.`);
  if (!UUID_RE.test(String(b.detection_id || ""))) throw httpError(400, "detection_id is required.");
  const d = await store.detections.get(b.detection_id);
  if (!d || (d.user_id !== user.id && user.role !== "admin")) throw httpError(404, "Detection record not found.");
  const comment = String(b.comment || "").trim().slice(0, 500);
  const saved = await store.feedback.insert({ detection_id: d.id, user_id: user.id, type: b.type, comment: comment || null });
  send(res, 201, saved);
});

route("GET", "/feedback", { auth: true }, async ({ res, user, query }) => {
  const all = query.scope === "all" && user.role === "admin";
  send(res, 200, await store.feedback.list({ userId: all ? null : user.id }));
});

// ---------- entry point ----------
module.exports = async function handler(req, res) {
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
    let matched = null, params = [];
    let pathKnown = false;
    for (const r of routes) {
      const m = r.re.exec(path);
      if (!m) continue;
      pathKnown = true;
      if (r.method === req.method) { matched = r; params = m.slice(1); break; }
    }
    if (!matched) {
      if (pathKnown) return send(res, 405, { error: "Method not allowed." });
      return send(res, 404, { error: "Not found." });
    }
    let user = null;
    if (matched.opts.auth) {
      user = await auth.currentUser(req, store);
      if (!user) return send(res, 401, { error: "Please sign in to continue." });
      if (matched.opts.admin && user.role !== "admin") return send(res, 403, { error: "Access denied. This action is reserved for administrators." });
    }
    await matched.fn({ req, res, url, params, query: Object.fromEntries(url.searchParams), user });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    send(res, status, { error: status >= 500 && !e.status ? "Unexpected server error." : e.message });
  }
};
