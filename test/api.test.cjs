// End-to-end API test against the local server and the dev file database.  Run: npm test
const { spawn } = require("node:child_process");
const os = require("node:os"); const path = require("node:path"); const fs = require("node:fs");
const assert = require("node:assert/strict");

const PORT = 3099, base = `http://127.0.0.1:${PORT}`;
const dbFile = path.join(os.tmpdir(), `petdetect-test-${Date.now()}.json`);
const jar = () => { let c = ""; return {
  async call(method, url, body) {
    const r = await fetch(base + url, { method, headers: { "Content-Type": "application/json", ...(c ? { cookie: c } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) c = set.split(";")[0].endsWith("=") ? "" : set.split(";")[0];
    const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, headers: r.headers };
  } }; };

const det = (o = {}) => ({ model: "dog", source: "upload", image_name: "a.jpg", threshold: 0.45, object_count: 2, counts: { dog: 2 },
  top_confidence: 0.91, inference_ms: 120.4, boxes: [{ label: "dog", score: 0.91, left: 1, top: 2, right: 30, bottom: 40 }], ...o });

(async () => {
  const srv = spawn(process.execPath, [path.join(__dirname, "..", "local.cjs")], { env: { ...process.env, PORT, DEV_DB_PATH: dbFile, SUPABASE_URL: "", SUPABASE_SERVICE_ROLE_KEY: "" }, stdio: "inherit" });
  try {
    for (let i = 0; i < 30; i++) { try { await fetch(base + "/api/health"); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    const anon = jar(), admin = jar(), user = jar();
    let r;
    assert.equal((await anon.call("GET", "/api/detections")).status, 401, "signed-out request is blocked");
    assert.equal((await anon.call("GET", "/api/models")).data.length, 3);
    assert.equal((await anon.call("POST", "/api/auth/register", { name: "A", email: "bad", password: "short" })).status, 400);
    r = await admin.call("POST", "/api/auth/register", { name: "Admin One", email: "Admin@Test.com", password: "password123" });
    assert.equal(r.status, 201); assert.equal(r.data.user.role, "admin", "first account is admin"); assert.ok(!JSON.stringify(r.data).includes("password"));
    assert.equal((await anon.call("POST", "/api/auth/register", { name: "Dup", email: "admin@test.com", password: "password123" })).status, 409);
    r = await user.call("POST", "/api/auth/register", { name: "Regular", email: "reg@test.com", password: "password123" });
    assert.equal(r.data.user.role, "user");
    assert.equal((await anon.call("POST", "/api/auth/login", { email: "reg@test.com", password: "wrongpass" })).status, 401);
    assert.equal((await user.call("GET", "/api/auth/me")).data.user.email, "reg@test.com");

    // admin-only actions
    assert.equal((await user.call("GET", "/api/users")).status, 403, "regular user denied");
    assert.equal((await user.call("POST", "/api/users", { name: "X Y", email: "x@y.com", password: "password123" })).status, 403);
    assert.equal((await admin.call("GET", "/api/users")).data.length, 2);
    r = await admin.call("POST", "/api/users", { name: "Created By Admin", email: "made@test.com", password: "password123" });
    assert.equal(r.status, 201); const madeId = r.data.id;
    assert.equal((await admin.call("PATCH", `/api/users/${madeId}`, { role: "admin" })).data.role, "admin");
    assert.equal((await admin.call("DELETE", `/api/users/${madeId}`)).status, 200);
    const adminId = (await admin.call("GET", "/api/auth/me")).data.user.id;
    assert.equal((await admin.call("DELETE", `/api/users/${adminId}`)).status, 400, "cannot delete self");

    // detections
    r = await user.call("POST", "/api/detections", det()); assert.equal(r.status, 201); const id1 = r.data.id;
    assert.equal((await user.call("POST", "/api/detections", det({ model: "fish" }))).status, 400);
    assert.equal((await user.call("POST", "/api/detections", det({ counts: { cat: 2 } }))).status, 400, "class must belong to model");
    assert.equal((await user.call("POST", "/api/detections", det({ object_count: 5 }))).status, 400);
    assert.equal((await user.call("POST", "/api/detections", det({ model: "cat", object_count: 0, counts: {}, boxes: [], top_confidence: null, image_name: "=cmd()" }))).status, 201);
    assert.equal((await user.call("POST", "/api/detections", det({ model: "bird", counts: { robin: 1, crow: 1 }, boxes: [{ label: "robin", score: 0.8, left: 1, top: 1, right: 9, bottom: 9 }], thumbnail: "data:image/jpeg;base64,AAAA" }))).status, 201);
    assert.equal((await admin.call("POST", "/api/detections", det({ image_name: "admin.jpg" }))).status, 201);
    assert.equal((await user.call("GET", "/api/detections")).data.length, 3, "user sees only own");
    assert.equal((await admin.call("GET", "/api/detections")).data.length, 1, "admin default = own");
    assert.equal((await admin.call("GET", "/api/detections?scope=all")).data.length, 4, "admin can see all");
    assert.equal((await user.call("GET", "/api/detections?scope=all")).data.length, 3, "user cannot widen scope");
    assert.equal((await user.call("GET", "/api/detections?model=bird")).data.length, 1);
    assert.equal((await user.call("GET", "/api/detections?class=robin")).data.length, 1);
    assert.equal((await user.call("GET", "/api/detections?q=cmd")).data.length, 1);
    assert.equal((await user.call("GET", "/api/detections?from=2999-01-01")).data.length, 0);
    r = await user.call("GET", `/api/detections/${id1}`); assert.equal(r.status, 200); assert.equal(r.data.boxes.length, 1);
    assert.equal((await admin.call("GET", `/api/detections/${id1}`)).status, 200, "admin may open any record");
    const adminRec = (await admin.call("GET", "/api/detections")).data[0].id;
    assert.equal((await user.call("GET", `/api/detections/${adminRec}`)).status, 404, "other user's record hidden");

    // stats + csv
    r = await user.call("GET", "/api/stats"); assert.equal(r.data.total_runs, 3); assert.equal(r.data.total_objects, 4);
    assert.equal(r.data.by_class.dog, 2); assert.equal(r.data.zero_object_runs, 1); assert.equal(r.data.by_model.dog.runs, 1);
    r = await user.call("GET", "/api/reports/detections.csv"); assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /text\/csv/); assert.equal(r.data.trim().split("\r\n").length, 4);
    assert.ok(r.data.includes("'=cmd()"), "csv formula injection neutralised");

    // feedback
    r = await user.call("POST", "/api/feedback", { detection_id: id1, type: "false_detection", comment: "It was a fox" }); assert.equal(r.status, 201);
    assert.equal((await user.call("POST", "/api/feedback", { detection_id: id1, type: "bad" })).status, 400);
    assert.equal((await user.call("POST", "/api/feedback", { detection_id: adminRec, type: "missed_object" })).status, 404);
    r = await user.call("GET", "/api/feedback"); assert.equal(r.data.length, 1); assert.equal(r.data[0].detections.model, "dog");
    assert.equal((await admin.call("GET", "/api/feedback?scope=all")).data.length, 1);

    // persistence across a server restart (dev file) is checked by reloading the file
    assert.ok(JSON.parse(fs.readFileSync(dbFile, "utf8")).detections.length === 4);
    // logout
    await user.call("POST", "/api/auth/logout"); assert.equal((await user.call("GET", "/api/auth/me")).status, 401);
    // tampered token
    const bad = jar(); const rr = await fetch(base + "/api/auth/me", { headers: { cookie: "pd_session=aaa.bbb.ccc" } }); assert.equal(rr.status, 401);
    console.log("ALL API TESTS PASSED");
  } catch (e) { console.error("TEST FAILED:", e); process.exitCode = 1; }
  finally { srv.kill(); try { fs.unlinkSync(dbFile); } catch {} }
})();
