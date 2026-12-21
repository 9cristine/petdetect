"use strict";
// Small helpers shared by the Vercel function and the local server (no dependencies).
function send(res, status, data, headers = {}) {
  res.statusCode = status;
  const isText = typeof data === "string";
  res.setHeader("Content-Type", isText ? "text/plain; charset=utf-8" : "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(isText ? data : JSON.stringify(data));
}

async function readJson(req, limit = 1_500_000) {
  if (req.body !== undefined && req.body !== null && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") { try { return JSON.parse(req.body || "{}"); } catch { throw httpError(400, "Request body is not valid JSON."); } }
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw httpError(400, "Request body is not valid JSON."); }
}

function parseCookies(header = "") {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function httpError(status, message) {
  const e = new Error(message); e.status = status; return e;
}

module.exports = { send, readJson, parseCookies, httpError };
