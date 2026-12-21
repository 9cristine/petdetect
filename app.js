"use strict";
const $ = (id) => document.getElementById(id);
const VIEWS = {
  dashboard: ["Dashboard", "Overview of your three detection models and saved detection statistics"],
  detect: ["Detection Studio", "Run a model on photos (single or batch) or on your live camera"],
  history: ["History & Reports", "Search, filter, reopen and export saved detection records"],
  analytics: ["Detection Analytics", "Charts and summaries calculated from saved runs"],
  feedback: ["Feedback", "Reports of incorrect labels, false detections and missed objects"],
  performance: ["Model Performance", "Test-set metrics, runtime settings and measured inference time"],
  models: ["Model Information", "Purpose, classes, architecture and limitations of each model"],
  users: ["User Management", "Create accounts, change roles and remove accounts (administrators only)"]
};
const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_BYTES = 10 * 1024 * 1024;
const PALETTE = ["#ec4899", "#35dca1", "#6cc5ff", "#ffb323", "#a78bfa", "#ff8e79", "#84cc16", "#f472b6", "#22d3ee", "#fb923c", "#c084fc", "#4ade80", "#f87171", "#38bdf8"];

const state = { user: null, models: [], items: [], busy: false, uid: 0, cam: null, camBusy: false, last: null, charts: {}, view: "dashboard" };

// ---------- helpers ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  const add = (c) => { if (c == null || c === false) return; if (Array.isArray(c)) c.forEach(add); else el.append(c.nodeType ? c : document.createTextNode(String(c))); };
  kids.forEach(add);
  return el;
}
async function api(path, { method = "GET", body } = {}) {
  const res = await fetch("/api" + path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  if (res.status === 401) { location.replace("/login.html"); throw new Error("Please sign in to continue."); }
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) { const e = new Error((data && data.error) || `Request failed (${res.status}).`); e.status = res.status; throw e; }
  return data;
}
function toast(msg, error = false) {
  const t = $("toast"); t.textContent = msg; t.className = error ? "error" : ""; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.hidden = true), error ? 6000 : 3200);
}
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString() : "–");
const pct = (x, d = 1) => (x == null ? "–" : (Number(x) * 100).toFixed(d) + "%");
const ms = (x) => (x == null ? "–" : Math.round(Number(x)) + " ms");
const countsText = (c) => Object.entries(c || {}).filter(([, n]) => n > 0).map(([k, n]) => `${k} ×${n}`).join(", ") || "–";
const modelById = (id) => state.models.find((m) => m.id === id);
const selModel = () => modelById($("modelSelect").value);
const threshold = () => Number($("threshold").value);
const color = (model, label) => PALETTE[Math.max(0, model.labels.indexOf(label)) % PALETTE.length];
const srcDims = (s) => [s.naturalWidth || s.videoWidth || s.width, s.naturalHeight || s.videoHeight || s.height];
function countBy(boxes) { const c = {}; for (const b of boxes) c[b.label] = (c[b.label] || 0) + 1; return c; }
function emptyRow(cols, text) { return h("tr", { class: "empty-row" }, h("td", { colspan: cols, text })); }
function setAdminControls() {
  const admin = state.user.role === "admin";
  document.querySelectorAll("[data-admin-only]").forEach((el) => (el.hidden = !admin));
}

// ---------- drawing ----------
function paintBoxes(ctx, boxes, model, sx, sy, cw, ch) {
  const font = Math.max(13, Math.round(Math.max(cw, ch) / 38));
  ctx.font = "bold " + font + "px sans-serif"; ctx.lineWidth = Math.max(2, font / 6); ctx.textBaseline = "alphabetic";
  for (const b of boxes) {
    const ink = color(model, b.label), x = b.left * sx, y = b.top * sy;
    const text = `${b.label} ${Math.round(b.score * 100)}%`;
    ctx.strokeStyle = ink; ctx.strokeRect(x, y, (b.right - b.left) * sx, (b.bottom - b.top) * sy);
    const tw = ctx.measureText(text).width + 10;
    const tx = Math.max(0, Math.min(x, cw - tw)), ty = Math.max(0, y - font - 7);
    ctx.fillStyle = ink; ctx.fillRect(tx, ty, tw, font + 6);
    ctx.fillStyle = "#0b1020"; ctx.fillText(text, tx + 5, ty + font);
  }
}
function drawResult(canvas, source, boxes, model, maxDim = 1600) {
  const [w, h2] = srcDims(source), r = Math.min(1, maxDim / Math.max(w, h2));
  canvas.width = Math.max(1, Math.round(w * r)); canvas.height = Math.max(1, Math.round(h2 * r));
  const ctx = canvas.getContext("2d");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  paintBoxes(ctx, boxes, model, canvas.width / w, canvas.height / h2, canvas.width, canvas.height);
}
function thumbnail(source, boxes, model) {
  const c = document.createElement("canvas"); drawResult(c, source, boxes, model, 480);
  return c.toDataURL("image/jpeg", 0.72);
}
const boxPayload = (boxes) => boxes.map((b) => ({ label: b.label, score: b.score, left: b.left, top: b.top, right: b.right, bottom: b.bottom }));

// ---------- navigation ----------
function go(view) {
  if (!VIEWS[view]) view = "dashboard";
  if (view !== "detect") stopCamera();
  state.view = view; history.replaceState(null, "", "#" + view);
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  document.querySelectorAll(".view").forEach((s) => s.classList.toggle("active", s.id === "view-" + view));
  $("pageTitle").textContent = VIEWS[view][0]; $("pageSubtitle").textContent = VIEWS[view][1];
  const loaders = { dashboard: loadDashboard, history: loadHistory, analytics: loadAnalytics, feedback: loadFeedback, performance: loadPerformance, models: renderModelInfo, users: loadUsers };
  if (loaders[view]) Promise.resolve().then(() => loaders[view]()).catch((e) => toast(e.message, true));
}

// ---------- detection studio: photos ----------
function setStatus(text) { $("status").textContent = text; }
function lockDetect() {
  $("detectBtn").disabled = state.busy || !state.items.length;
  $("clearBtn").disabled = state.busy || !state.items.length;
  $("imageUpload").disabled = state.busy; $("modelSelect").disabled = state.busy && true;
}

async function addFiles(files) {
  const errors = [];
  for (const file of files) {
    if (!ALLOWED_TYPES.includes(file.type)) { errors.push(`${file.name}: unsupported file type. Choose a JPG, PNG or WebP image.`); continue; }
    if (file.size > MAX_BYTES) { errors.push(`${file.name}: larger than 10 MB. Choose a smaller image.`); continue; }
    const img = new Image(), url = URL.createObjectURL(file);
    try { img.src = url; await img.decode(); }
    catch { errors.push(`${file.name}: could not be opened as an image. The file may be damaged.`); URL.revokeObjectURL(url); continue; }
    URL.revokeObjectURL(url);
    const item = { id: ++state.uid, name: file.name, img, result: null, boxes: [], savedId: null, savedThreshold: null, error: null };
    item.ui = buildCard(item); state.items.push(item); $("resultsGrid").append(item.ui.root); updateCard(item);
  }
  const box = $("uploadErrors"); box.replaceChildren();
  if (errors.length) box.append(h("div", { class: "alert error", role: "alert" }, h("strong", { text: "Some files were not added:" }), h("ul", { style: "margin:6px 0 0 18px" }, errors.map((e) => h("li", { text: e })))));
  $("imageUpload").value = "";
  setStatus(state.items.length ? `${state.items.length} image(s) ready. Select Run detection.` : "No valid image selected. Choose a JPG, PNG or WebP file.");
  lockDetect();
}

function buildCard(item) {
  const ui = {
    badge: h("span", { class: "badge zero", text: "Not run" }),
    canvas: h("canvas", { "aria-label": "Photo with detection boxes" }),
    counts: h("div", { class: "class-counts" }), meta: h("div", { class: "result-meta" }), notice: h("div"),
    save: h("button", { class: "btn-secondary btn-small", type: "button", disabled: true, text: "Save to history", onclick: () => saveItem(item).catch((e) => toast(e.message, true)) }),
    download: h("button", { class: "btn-secondary btn-small", type: "button", disabled: true, text: "Download annotated image", onclick: () => downloadItem(item) }),
    report: h("button", { class: "btn-secondary btn-small", type: "button", disabled: true, text: "Report incorrect detection", onclick: () => reportItem(item) }),
    remove: h("button", { class: "btn-secondary btn-small", type: "button", text: "Remove", onclick: () => removeItem(item) })
  };
  ui.root = h("article", { class: "result-card" },
    h("div", { class: "result-head" }, h("h4", { text: item.name }), ui.badge),
    ui.canvas, ui.counts, ui.meta, ui.notice, h("div", { class: "result-actions" }, ui.save, ui.download, ui.report, ui.remove));
  return ui;
}

function updateCard(item) {
  const ui = item.ui; ui.notice.replaceChildren(); ui.counts.replaceChildren(); ui.meta.replaceChildren();
  if (item.error) {
    drawResult(ui.canvas, item.img, [], state.models[0]);
    ui.badge.className = "badge zero"; ui.badge.textContent = "Failed";
    ui.notice.append(h("div", { class: "alert error", role: "alert" }, "Processing failed: " + item.error + " Select Run detection to try again."));
    ui.save.disabled = ui.download.disabled = ui.report.disabled = true; return;
  }
  if (!item.result) {
    drawResult(ui.canvas, item.img, [], state.models[0]);
    ui.badge.className = "badge zero"; ui.badge.textContent = "Not run";
    ui.meta.append(h("span", { text: `${item.img.naturalWidth}×${item.img.naturalHeight}px · waiting for Run detection` }));
    ui.save.disabled = ui.download.disabled = ui.report.disabled = true; return;
  }
  const r = item.result, model = r.model, thr = threshold();
  item.boxes = Detector.decode(r.raw, model, r.frame, thr / 100);
  drawResult(ui.canvas, item.img, item.boxes, model);
  const n = item.boxes.length, counts = countBy(item.boxes);
  ui.root.classList.toggle("zero", n === 0);
  ui.badge.className = "badge" + (n ? "" : " zero"); ui.badge.textContent = n === 1 ? "1 object" : `${n} objects`;
  for (const [label, c] of Object.entries(counts)) ui.counts.append(h("span", { class: "chip" }, h("span", { class: "dot", style: `background:${color(model, label)}` }), `${label} ×${c}`));
  if (n === 0) ui.notice.append(h("div", { class: "alert warn" }, `No ${model.id} detected at the ${thr}% threshold. Nothing scored high enough. Lower the slider or try another photo.`));
  ui.meta.append(
    h("span", {}, "Model: ", h("strong", { text: model.title })),
    h("span", {}, "Threshold: ", h("strong", { text: thr + "%" })),
    h("span", {}, "Inference: ", h("strong", { text: ms(r.ms) })),
    h("span", {}, "Top score: ", h("strong", { text: n ? pct(item.boxes[0].score) : "–" })));
  const saved = item.savedId && item.savedThreshold === thr;
  ui.save.disabled = !!saved; ui.save.textContent = saved ? "Saved ✓" : item.savedId ? `Save again at ${thr}%` : "Save to history";
  ui.download.disabled = false; ui.report.disabled = false;
}

async function runAll() {
  const model = selModel();
  if (!model || state.busy || !state.items.length) return;
  state.busy = true; lockDetect();
  try {
    let i = 0, saved = 0, failed = 0;
    for (const item of state.items) {
      i++; setStatus(`Running ${model.title} on image ${i} of ${state.items.length}…`);
      try {
        item.error = null; item.savedId = null; item.savedThreshold = null;
        const out = await Detector.infer(item.img, model);
        item.result = { ...out, model };
        updateCard(item);
        if ($("autoSave").checked) { await saveItem(item, true); saved++; }
      } catch (e) { failed++; item.result = null; item.error = e.message; updateCard(item); }
    }
    const found = state.items.reduce((a, x) => a + (x.result ? x.boxes.length : 0), 0);
    setStatus(failed ? `Finished with ${failed} failed image(s). ${found} object(s) found in the rest.` :
      found ? `Detection complete: ${found} object(s) in ${state.items.length} image(s)${saved ? `, ${saved} saved to history` : ""}.` : "Detection complete. No objects met the threshold.");
  } finally { state.busy = false; lockDetect(); }
}

async function saveItem(item, quiet = false) {
  if (!item.result) throw new Error("Run detection first.");
  const thr = threshold(), model = item.result.model, boxes = item.boxes;
  const saved = await api("/detections", { method: "POST", body: {
    model: model.id, source: "upload", image_name: item.name, threshold: thr / 100, object_count: boxes.length,
    counts: countBy(boxes), top_confidence: boxes[0] ? boxes[0].score : null, inference_ms: item.result.ms,
    boxes: boxPayload(boxes), thumbnail: thumbnail(item.img, boxes, model) } });
  item.savedId = saved.id; item.savedThreshold = thr; updateCard(item);
  if (!quiet) toast("Saved to history.");
  return saved;
}

function downloadItem(item) {
  item.ui.canvas.toBlob((blob) => {
    if (!blob) return toast("Could not create the image file.", true);
    const a = h("a", { href: URL.createObjectURL(blob), download: item.name.replace(/\.[^.]+$/, "") + `_${item.result.model.id}_detected.png` });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }, "image/png");
}
async function reportItem(item) {
  try {
    if (!item.savedId) await saveItem(item, true);
    openFeedback(item.savedId, `${item.name} · ${item.result.model.title}`);
  } catch (e) { toast(e.message, true); }
}
function removeItem(item) {
  state.items = state.items.filter((x) => x !== item); item.ui.root.remove(); lockDetect();
  if (!state.items.length) setStatus("Choose one or more photos to begin.");
}

function resetResults(message) {
  for (const it of state.items) { it.result = null; it.error = null; it.savedId = null; it.savedThreshold = null; updateCard(it); }
  if (state.items.length) setStatus(message);
}

// ---------- detection studio: live camera ----------
function camMessage(text) { const box = $("camError"); box.replaceChildren(); if (text) box.append(h("div", { class: "alert error", role: "alert" }, text)); }
async function startCamera() {
  camMessage("");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return camMessage("This browser cannot use the camera. Use a current Chrome, Edge, Firefox or Safari and open the site over HTTPS.");
  $("camBtn").disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 960 } }, audio: false });
    const video = $("camVideo"); video.srcObject = stream; await video.play();
    state.cam = stream; $("camIdle").hidden = true; video.hidden = false; $("camOverlay").hidden = false;
    $("camBtn").textContent = "Stop camera"; $("snapBtn").disabled = false;
    camLoop();
  } catch (e) {
    const msg = { NotAllowedError: "Camera access was denied. Allow the camera for this site in your browser's address bar, then press Start camera again.",
      NotFoundError: "No camera was found on this device. Connect a camera or use the photo upload instead.",
      NotReadableError: "The camera is being used by another application. Close it and try again.",
      OverconstrainedError: "The camera does not support the requested settings." }[e.name] || "Could not start the camera: " + e.message;
    camMessage(msg); stopCamera();
  } finally { $("camBtn").disabled = false; }
}
function stopCamera() {
  if (state.cam) state.cam.getTracks().forEach((t) => t.stop());
  state.cam = null; state.last = null;
  const v = $("camVideo"); if (v) { v.srcObject = null; v.hidden = true; }
  const o = $("camOverlay"); if (o) { o.hidden = true; o.getContext("2d").clearRect(0, 0, o.width, o.height); }
  if ($("camIdle")) $("camIdle").hidden = false;
  if ($("camBtn")) $("camBtn").textContent = "Start camera";
  if ($("snapBtn")) $("snapBtn").disabled = true;
  if ($("liveStats")) $("liveStats").replaceChildren();
}
async function camLoop() {
  if (!state.cam) return;
  const video = $("camVideo"), overlay = $("camOverlay");
  if (!state.camBusy && video.readyState >= 2 && video.videoWidth) {
    state.camBusy = true;
    try {
      const model = selModel(), out = await Detector.infer(video, model);
      if (!state.cam) return;
      const boxes = Detector.decode(out.raw, model, out.frame, threshold() / 100);
      overlay.width = video.videoWidth; overlay.height = video.videoHeight;
      const ctx = overlay.getContext("2d"); ctx.clearRect(0, 0, overlay.width, overlay.height);
      paintBoxes(ctx, boxes, model, 1, 1, overlay.width, overlay.height);
      state.last = { model, boxes, ms: out.ms };
      $("liveStats").replaceChildren(
        h("span", {}, "Model: ", h("strong", { text: model.title })),
        h("span", {}, "Objects: ", h("strong", { text: String(boxes.length) })),
        h("span", { text: countsText(countBy(boxes)) }),
        h("span", {}, "Inference: ", h("strong", { text: ms(out.ms) })),
        boxes.length ? null : h("span", { class: "muted", text: `No ${model.id} above ${threshold()}%` }));
    } catch (e) { camMessage("Live detection stopped: " + e.message); stopCamera(); return; }
    finally { state.camBusy = false; }
  }
  if (state.cam) requestAnimationFrame(camLoop);
}
async function snapshot() {
  const s = state.last; if (!s) return toast("Wait for the first live detection, then try again.", true);
  try {
    const video = $("camVideo"), boxes = s.boxes;
    const saved = await api("/detections", { method: "POST", body: {
      model: s.model.id, source: "camera", image_name: "camera-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-"), threshold: threshold() / 100,
      object_count: boxes.length, counts: countBy(boxes), top_confidence: boxes[0] ? boxes[0].score : null, inference_ms: s.ms,
      boxes: boxPayload(boxes), thumbnail: thumbnail(video, boxes, s.model) } });
    toast("Snapshot saved to history."); return saved;
  } catch (e) { toast(e.message, true); }
}

// ---------- history ----------
function histQuery(forCsv) {
  const p = new URLSearchParams();
  const set = (k, v) => v && p.set(k, v);
  set("q", $("hQ").value.trim()); set("model", $("hModel").value); set("class", $("hClass").value);
  set("from", $("hFrom").value); set("to", $("hTo").value);
  if (state.user.role === "admin" && $("hScope").value === "all") p.set("scope", "all");
  return p.toString();
}
async function loadHistory() {
  const qs = histQuery();
  $("hCsv").href = "/api/reports/detections.csv" + (qs ? "?" + qs : "");
  const all = state.user.role === "admin" && $("hScope").value === "all";
  document.querySelector('[data-col="user"]').hidden = !all;
  const rows = await api("/detections" + (qs ? "?" + qs : ""));
  $("hSummary").textContent = `${rows.length} record(s)` + (rows.length >= 1000 ? " (showing the newest 1000)" : "");
  const body = $("historyBody"); body.replaceChildren();
  if (!rows.length) return body.append(emptyRow(all ? 10 : 9, "No detection records match these filters."));
  for (const r of rows) {
    body.append(h("tr", {},
      h("td", { text: fmtTime(r.created_at) }),
      all ? h("td", { text: r.users ? r.users.name : "–" }) : null,
      h("td", { text: r.model }), h("td", { text: r.source }), h("td", { class: "wrap", text: r.image_name || "–" }),
      h("td", {}, h("span", { class: "badge" + (r.object_count ? "" : " zero"), text: String(r.object_count) })),
      h("td", { class: "wrap", text: countsText(r.counts) }), h("td", { text: pct(r.top_confidence) }), h("td", { text: ms(r.inference_ms) }),
      h("td", { class: "actions" },
        h("button", { class: "btn-secondary btn-small", type: "button", text: "View", onclick: () => openRecord(r.id).catch((e) => toast(e.message, true)) }),
        h("button", { class: "btn-secondary btn-small btn-danger", type: "button", text: "Delete", onclick: () => deleteRecord(r.id) }))));
  }
}
async function deleteRecord(id) {
  if (!confirm("Delete this detection record and its feedback?")) return;
  try { await api("/detections/" + id, { method: "DELETE" }); toast("Record deleted."); loadHistory(); } catch (e) { toast(e.message, true); }
}
async function openRecord(id) {
  const d = await api("/detections/" + id), model = modelById(d.model);
  const body = $("recordBody"); body.replaceChildren(
    h("h3", { text: `${model ? model.title : d.model} · ${d.image_name || "record"}` }),
    h("dl", { class: "spec-list", style: "grid-template-columns:140px 1fr" },
      h("dt", { text: "Saved" }), h("dd", { text: fmtTime(d.created_at) }),
      d.users ? [h("dt", { text: "User" }), h("dd", { text: `${d.users.name} (${d.users.email})` })] : null,
      h("dt", { text: "Source" }), h("dd", { text: d.source }),
      h("dt", { text: "Threshold" }), h("dd", { text: pct(d.threshold, 0) }),
      h("dt", { text: "Objects" }), h("dd", { text: `${d.object_count}  (${countsText(d.counts)})` }),
      h("dt", { text: "Top score" }), h("dd", { text: pct(d.top_confidence) }),
      h("dt", { text: "Inference" }), h("dd", { text: ms(d.inference_ms) }),
      h("dt", { text: "Record id" }), h("dd", { text: d.id })),
    d.thumbnail ? h("img", { class: "thumb", src: d.thumbnail, alt: "Saved annotated image" }) : null,
    d.boxes && d.boxes.length ? h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ["Class", "Score", "Box (left, top, right, bottom)"].map((t) => h("th", { text: t })))),
      h("tbody", {}, d.boxes.map((b) => h("tr", {}, h("td", { text: b.label }), h("td", { text: pct(b.score) }), h("td", { text: `${b.left}, ${b.top}, ${b.right}, ${b.bottom}` })))))) : h("p", { class: "muted", text: "No objects were detected in this run." }),
    h("div", { class: "dialog-actions" },
      h("button", { class: "btn-secondary", type: "button", text: "Report incorrect detection", onclick: () => { $("recordDialog").close(); openFeedback(d.id, `${d.image_name || d.id} · ${d.model}`); } }),
      h("button", { class: "btn-primary", type: "button", text: "Close", onclick: () => $("recordDialog").close() })));
  $("recordDialog").showModal();
}

// ---------- feedback ----------
let feedbackTarget = null;
function openFeedback(detectionId, label) {
  feedbackTarget = detectionId; $("fbTarget").textContent = "Detection: " + label; $("fbComment").value = ""; $("fbType").value = "incorrect_label";
  $("feedbackDialog").showModal();
}
async function loadFeedback() {
  const all = state.user.role === "admin" && $("fScope").value === "all";
  document.querySelector('[data-col="fuser"]').hidden = !all;
  const rows = await api("/feedback" + (all ? "?scope=all" : "")), body = $("feedbackBody"); body.replaceChildren();
  if (!rows.length) return body.append(emptyRow(all ? 6 : 5, "No feedback has been submitted yet."));
  const names = { incorrect_label: "Incorrect label", false_detection: "False detection", missed_object: "Missed object" };
  for (const f of rows) body.append(h("tr", {},
    h("td", { text: fmtTime(f.created_at) }), all ? h("td", { text: f.users ? f.users.name : "–" }) : null,
    h("td", {}, h("span", { class: "badge", text: names[f.type] || f.type })), h("td", { class: "wrap", text: f.comment || "–" }),
    h("td", { class: "wrap", text: f.detections ? `${f.detections.model} · ${f.detections.image_name || "record"} · ${fmtTime(f.detections.created_at)}` : "–" }),
    h("td", {}, h("button", { class: "btn-secondary btn-small", type: "button", text: "View record", onclick: () => openRecord(f.detection_id).catch((e) => toast(e.message, true)) }))));
}

// ---------- dashboard / analytics / performance / models ----------
async function loadDashboard() {
  const s = await api("/stats");
  $("kpiTotal").textContent = s.total_runs; $("kpiObjects").textContent = s.total_objects;
  $("kpiConf").textContent = pct(s.avg_confidence); $("kpiMs").textContent = ms(s.avg_inference_ms);
  const wrap = $("dashModels"); wrap.replaceChildren();
  for (const m of state.models) {
    const st = s.by_model[m.id] || { runs: 0, objects: 0 };
    wrap.append(h("div", { class: "model-card" }, h("span", { class: "model-tag", text: m.code }), h("h3", { text: m.title }),
      h("div", { class: "chips" }, m.labels.slice(0, 5).map((l) => h("span", { class: "chip", text: l })), m.labels.length > 5 ? h("span", { class: "chip", text: `+${m.labels.length - 5} more` }) : null),
      h("p", { class: "model-stat", text: `${st.runs} run(s) · ${st.objects} object(s) saved` }),
      h("button", { class: "btn-secondary btn-small", type: "button", text: "Open in studio", onclick: () => { $("modelSelect").value = m.id; modelChanged(); go("detect"); } })));
  }
  const body = $("dashRecent"); body.replaceChildren();
  if (!s.records.length) return body.append(emptyRow(6, "No detections saved yet. Run one in the Detection Studio."));
  for (const r of s.records.slice(0, 8)) body.append(h("tr", {}, h("td", { text: fmtTime(r.created_at) }), h("td", { text: r.model }),
    h("td", {}, h("span", { class: "badge" + (r.object_count ? "" : " zero"), text: String(r.object_count) })), h("td", { text: countsText(r.counts) }), h("td", { text: pct(r.top_confidence) }), h("td", { text: r.source })));
}

function chart(key, canvasId, config) {
  if (typeof Chart === "undefined") return;
  if (state.charts[key]) state.charts[key].destroy();
  Chart.defaults.color = "#94a3b8"; Chart.defaults.borderColor = "rgba(148,163,184,0.18)";
  state.charts[key] = new Chart($(canvasId), { ...config, options: { responsive: true, maintainAspectRatio: false, ...(config.options || {}) } });
}
async function loadAnalytics() {
  const p = new URLSearchParams();
  if ($("aDays").value) p.set("days", $("aDays").value);
  if ($("aClass").value) p.set("class", $("aClass").value);
  if (state.user.role === "admin" && $("aScope").value === "all") p.set("scope", "all");
  const s = await api("/stats" + (p.toString() ? "?" + p : ""));
  const cls = $("aClass").value, shown = s.records.reduce((a, r) => a + r.object_count, 0);
  $("aRecon").textContent = `Plotted total: ${s.total_objects} object(s)${cls ? " of class " + cls : ""} in ${s.total_runs} run(s). ` +
    (s.total_runs <= s.records.length ? `The Underlying records table adds up to ${shown}, which matches.` : `The table lists the newest ${s.records.length} runs (${shown} objects).`);
  if (typeof Chart === "undefined") $("aRecon").textContent += " Charts need the Chart.js library; check your internet connection.";
  const labels = Object.keys(s.by_class);
  chart("class", "classChart", { type: "bar", data: { labels, datasets: [{ label: "Objects", data: labels.map((l) => s.by_class[l]), backgroundColor: labels.map((_, i) => PALETTE[i % PALETTE.length]) }] }, options: { plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } } });
  chart("day", "dayChart", { type: "line", data: { labels: s.by_day.map((d) => d.day), datasets: [{ label: "Runs", data: s.by_day.map((d) => d.runs), borderColor: "#ec4899", backgroundColor: "rgba(236,72,153,.25)", tension: 0.25, fill: true }] }, options: { scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } } });
  const src = Object.keys(s.by_source);
  chart("source", "sourceChart", { type: "doughnut", data: { labels: src, datasets: [{ data: src.map((k) => s.by_source[k]), backgroundColor: PALETTE }] } });
  chart("conf", "confChart", { type: "line", data: { labels: s.confidence_trend.map((_, i) => i + 1), datasets: [{ label: "Top confidence (%)", data: s.confidence_trend.map((c) => +(c.confidence * 100).toFixed(1)), borderColor: "#35dca1", tension: 0.25 }] }, options: { scales: { y: { min: 0, max: 100 } } } });
  const body = $("aRecords"); body.replaceChildren();
  if (!s.records.length) body.append(emptyRow(4, "No records in this period."));
  for (const r of s.records) body.append(h("tr", {}, h("td", { text: fmtTime(r.created_at) }), h("td", { text: r.model }), h("td", { class: "wrap", text: r.image_name || "–" }), h("td", { text: String(r.object_count) })));
}

async function loadPerformance() {
  const s = await api("/stats"), met = $("perfMetrics"), run = $("perfRuntime"); met.replaceChildren(); run.replaceChildren();
  const na = () => h("span", { class: "metric-na", text: "not entered" });
  for (const m of state.models) {
    const x = m.metrics || {}, f = (v) => (v == null ? na() : String(v));
    met.append(h("tr", {}, h("td", { text: `${m.code} · ${m.title}` }), h("td", {}, f(x.precision)), h("td", {}, f(x.recall)), h("td", {}, f(x.f1)), h("td", {}, f(x.map50)), h("td", {}, f(x.map5095)), h("td", {}, f(x.split))));
    const st = s.by_model[m.id];
    run.append(h("tr", {}, h("td", { text: `${m.id}.onnx` }), h("td", { text: String(m.labels.length) }), h("td", { text: `${m.size} × ${m.size}` }), h("td", { text: `Slider 1–99% (now ${threshold()}%)` }), h("td", { text: "45%" }), h("td", { text: "ONNX Runtime Web (WASM)" }), h("td", { text: st ? ms(st.avg_ms) : "no saved runs" })));
  }
}
function renderModelInfo() {
  const wrap = $("modelInfo"); wrap.replaceChildren();
  for (const m of state.models) wrap.append(h("div", { class: "model-card" }, h("span", { class: "model-tag", text: m.code }), h("h3", { text: m.title }),
    h("p", { class: "model-desc", text: m.purpose }),
    h("dl", { class: "spec-list" }, h("dt", { text: "Architecture" }), h("dd", { text: m.architecture }), h("dt", { text: "Input size" }), h("dd", { text: `${m.size} × ${m.size}` }),
      h("dt", { text: "Classes" }), h("dd", {}, h("div", { class: "chips" }, m.labels.map((l, i) => h("span", { class: "chip", text: `${i}: ${l}` })))),
      h("dt", { text: "Dataset" }), h("dd", { text: m.dataset || "Not documented yet (add it in models.json)" }), h("dt", { text: "File" }), h("dd", { text: m.file })),
    h("strong", { class: "small", text: "Limitations" }), h("ul", { class: "limits" }, m.limitations.map((t) => h("li", { text: t })))));
}

// ---------- user management ----------
async function loadUsers() {
  const denied = $("usersDenied"), admin = $("usersAdmin"); denied.hidden = true; admin.hidden = true;
  let users;
  try { users = await api("/users"); }
  catch (e) { if (e.status === 403) { denied.textContent = e.message; denied.hidden = false; $("usersProbe").hidden = false; return; } throw e; }
  $("usersProbe").hidden = true; admin.hidden = false;
  const body = $("usersBody"); body.replaceChildren();
  for (const u of users) {
    const self = u.id === state.user.id;
    const role = h("select", { "aria-label": "Role for " + u.name, disabled: self, onchange: async () => {
      try { await api("/users/" + u.id, { method: "PATCH", body: { role: role.value } }); toast("Role updated."); } catch (e) { toast(e.message, true); loadUsers(); } } },
      h("option", { value: "user", text: "user", selected: u.role === "user" }), h("option", { value: "admin", text: "admin", selected: u.role === "admin" }));
    body.append(h("tr", {}, h("td", { text: u.name + (self ? " (you)" : "") }), h("td", { text: u.email }), h("td", {}, role), h("td", { text: fmtTime(u.created_at) }),
      h("td", {}, self ? null : h("button", { class: "btn-secondary btn-small btn-danger", type: "button", text: "Delete", onclick: async () => {
        if (!confirm(`Delete ${u.email} and all of their records?`)) return;
        try { await api("/users/" + u.id, { method: "DELETE" }); toast("Account deleted."); loadUsers(); } catch (e) { toast(e.message, true); } } }))));
  }
}

// ---------- wiring ----------
function fillSelects() {
  const models = state.models;
  $("modelSelect").replaceChildren(...models.map((m) => h("option", { value: m.id, text: `${m.code} · ${m.title}` })));
  $("hModel").replaceChildren(h("option", { value: "", text: "All models" }), ...models.map((m) => h("option", { value: m.id, text: m.title })));
  const labels = [...new Set(models.flatMap((m) => m.labels))];
  const classOpts = () => [h("option", { value: "", text: "All classes" }), ...labels.map((l) => h("option", { value: l, text: l }))];
  $("hClass").replaceChildren(...classOpts()); $("aClass").replaceChildren(...classOpts());
}
function modelChanged() {
  const dt = selModel() && selModel().default_threshold;
  if (dt) { $("threshold").value = dt; $("thresholdValue").textContent = dt + "%"; }
  if (state.cam) { state.last = null; }
  resetResults("Model changed. Select Run detection to apply it.");
  Detector.preload(selModel()).catch(() => {});
}

async function boot() {
  try { state.user = (await api("/auth/me")).user; } catch (e) { return; }
  $("userName").textContent = state.user.name; $("userEmail").textContent = state.user.email;
  const role = $("userRole"); role.textContent = state.user.role.toUpperCase(); role.classList.toggle("user", state.user.role !== "admin");
  setAdminControls();
  try { state.models = await (await fetch("/api/models")).json(); } catch { toast("The model list could not be loaded.", true); return; }
  fillSelects();
  { const dt = selModel() && selModel().default_threshold; if (dt) { $("threshold").value = dt; $("thresholdValue").textContent = dt + "%"; } }

  if (typeof ort === "undefined") setStatus("The ONNX Runtime library did not load from /vendor/. Refresh the page.");
  else { ort.env.wasm.wasmPaths = "/vendor/"; ort.env.wasm.numThreads = 1; }

  document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => go(b.dataset.view)));
  $("logoutBtn").onclick = async () => { try { await api("/auth/logout", { method: "POST" }); } catch {} location.replace("/login.html"); };
  $("modelSelect").onchange = modelChanged;
  $("threshold").oninput = () => {
    $("thresholdValue").textContent = threshold() + "%";
    state.items.forEach((it) => it.result && updateCard(it));
    if (state.items.some((it) => it.result)) setStatus(`Threshold ${threshold()}% applied to the boxes already found. Saved records keep the threshold they were saved with.`);
  };
  $("imageUpload").onchange = (e) => addFiles(Array.from(e.target.files || []));
  $("detectBtn").onclick = runAll;
  $("clearBtn").onclick = () => { state.items = []; $("resultsGrid").replaceChildren(); $("uploadErrors").replaceChildren(); setStatus("Choose one or more photos to begin."); lockDetect(); };
  $("tab-photos").onclick = () => { stopCamera(); $("pane-photos").hidden = false; $("pane-camera").hidden = true; $("tab-photos").classList.add("active"); $("tab-camera").classList.remove("active"); };
  $("tab-camera").onclick = () => { $("pane-photos").hidden = true; $("pane-camera").hidden = false; $("tab-camera").classList.add("active"); $("tab-photos").classList.remove("active"); Detector.preload(selModel()).catch(() => {}); };
  $("camBtn").onclick = () => (state.cam ? stopCamera() : startCamera());
  $("snapBtn").onclick = snapshot;
  $("refreshDashBtn").onclick = () => loadDashboard().catch((e) => toast(e.message, true));
  $("hApply").onclick = () => loadHistory().catch((e) => toast(e.message, true));
  $("hQ").addEventListener("keydown", (e) => { if (e.key === "Enter") loadHistory().catch((er) => toast(er.message, true)); });
  $("hReset").onclick = () => { ["hQ", "hModel", "hClass", "hFrom", "hTo"].forEach((id) => ($(id).value = "")); $("hScope").value = "mine"; loadHistory().catch((e) => toast(e.message, true)); };
  $("aApply").onclick = () => loadAnalytics().catch((e) => toast(e.message, true));
  ["aDays", "aClass", "aScope"].forEach((id) => $(id).addEventListener("change", () => loadAnalytics().catch((e) => toast(e.message, true))));
  $("hScope").onchange = () => loadHistory().catch((e) => toast(e.message, true));
  $("fScope").onchange = $("fRefresh").onclick = () => loadFeedback().catch((e) => toast(e.message, true));
  $("fbCancel").onclick = () => $("feedbackDialog").close();
  $("fbForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try { await api("/feedback", { method: "POST", body: { detection_id: feedbackTarget, type: $("fbType").value, comment: $("fbComment").value } }); $("feedbackDialog").close(); toast("Thank you. Your feedback was saved."); if (state.view === "feedback") loadFeedback(); }
    catch (er) { toast(er.message, true); }
  });
  $("newUserForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = { name: $("nuName").value.trim(), email: $("nuEmail").value.trim(), password: $("nuPass").value, role: $("nuRole").value };
    try { await api("/users", { method: "POST", body }); e.target.reset(); toast("Account created."); loadUsers(); } catch (er) { toast(er.message, true); }
  });
  window.addEventListener("hashchange", () => go(location.hash.slice(1)));
  window.addEventListener("pagehide", stopCamera);

  setStatus("Loading the selected model…"); lockDetect();
  go(location.hash.slice(1) || "dashboard");
  if (typeof ort !== "undefined") Detector.preload(selModel()).then(() => setStatus("Ready. Choose one or more photos to begin."), (e) => setStatus(e.message));
}
document.addEventListener("DOMContentLoaded", boot);
