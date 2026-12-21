// Local development server: node local.cjs   (or: npm start)  ->  http://localhost:3000
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

// minimal .env loader (no dependency)
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#") && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

const api = require("./api/index.js");
const publicDir = path.join(__dirname, "public");
const types = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript",
  ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".jpg": "image/jpeg", ".png": "image/png",
  ".json": "application/json", ".txt": "text/plain", ".svg": "image/svg+xml"
};

const server = http.createServer((req, res) => {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname); }
  catch { res.writeHead(400).end(); return; }
  if (pathname === "/api" || pathname.startsWith("/api/")) return api(req, res);
  if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
  const file = path.resolve(publicDir, "." + (pathname === "/" ? "/index.html" : pathname));
  if (!file.startsWith(publicDir + path.sep)) return res.writeHead(404).end();
  fs.stat(file, (error, stats) => {
    if (error || !stats.isFile()) return res.writeHead(404).end("File not found");
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream", "Content-Length": stats.size, "Cache-Control": "no-cache" });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
  });
});

const port = Number(process.env.PORT || 3000);
server.listen(port, "127.0.0.1", () => {
  const db = process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY ? "Supabase" : "local file data/dev-db.json (development only)";
  console.log(`PetDetect: http://localhost:${port}   database: ${db}`);
});
