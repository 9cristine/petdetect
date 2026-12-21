# PetDetect – dog, cat and bird object detection website

Browser-based detection with three YOLO11n ONNX models (ONNX Runtime Web), a Vercel serverless backend,
signed-cookie authentication and a Supabase (PostgreSQL) database. Structure follows the Object Detection Lab Kit
(`public/` static site, `models.json` registry, `api/` function, `local.cjs` local server, `vercel.json`).

## Folder layout
```
api/index.js      single serverless function: every /api/* route (auth, users, detections, stats, CSV, feedback)
lib/              store.js (Supabase REST + dev file DB), auth.js (scrypt + HMAC session token), http.js
models.json       model registry: id, file, input size, class labels, purpose, dataset, limitations, metrics
schema.sql        database tables (run once in Supabase)
public/           website: index.html, login.html, app.js, detector.js, style.css, models/*.onnx, vendor/ (ONNX Runtime Web)
local.cjs         local dev server  (npm start)
test/api.test.cjs automated API tests (npm test)
```
No `npm install` is needed: the project has no dependencies (Node 20 or newer).

## 1. Database (Supabase)
1. Create a project at supabase.com, open **SQL Editor > New query**, paste `schema.sql`, press **Run**.
   (It drops the old test `detections` table from the first version.)
2. **Project Settings > API**: copy the **Project URL** and the **service_role** key (secret – server only, never put it in `public/`).

## 2. Run locally (optional)
```
copy .env.example .env      (macOS/Linux: cp)      then fill in the three values
npm start                   open http://localhost:3000
npm test                    API tests (use a temporary local file database)
```
Without `.env` the server uses a local file `data/dev-db.json` so you can try the site offline.
The first account you register becomes the administrator (or set `ADMIN_EMAIL`).

## 3. GitHub
Upload the **contents** of this folder to the repository root (use git or GitHub Desktop; the browser uploader cannot take 100+ files).
`.env` and `data/` are ignored by `.gitignore`.

## 4. Vercel
1. Add New > Project > import the GitHub repository. Framework Preset: **Other**. Leave build settings default
   (`vercel.json` already sets output directory `public` and routes `/api/*` to the function).
2. Settings > Environment Variables (Production): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `JWT_SECRET`
   (long random text), optional `ADMIN_EMAIL`.
3. Deploy (redeploy after adding variables). Check `https://YOUR-APP.vercel.app/api/health` returns `{"ok":true,...}`.
4. Open the site, **Create account** (first account = administrator), then test each model.

## Filling in model metrics and dataset text
Edit `models.json` after you evaluate each checkpoint on its test split (`yolo val ... split=test`):
`"metrics": { "precision": 0.91, "recall": 0.88, "f1": 0.89, "map50": 0.93, "map5095": 0.71, "split": "test, 120 images" }`
and `"dataset": "name, source, version, image counts"`. The Model Performance and Model Information pages show them.

## Security notes
Passwords are stored as scrypt hashes; sessions are HttpOnly SameSite=Lax cookies signed with `JWT_SECRET`; every API route
checks the session and role on the server; database tables have Row Level Security enabled with no public policies, so only
the server (service role key) can read or write them. HTML pages are public files, but they only show data returned by the
protected API; signed-out visitors are redirected to the login page.

## Licences
The models were trained with Ultralytics YOLO11 (AGPL-3.0). ONNX Runtime Web is MIT (see `public/vendor/`).
