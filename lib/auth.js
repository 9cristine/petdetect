"use strict";
// Password hashing (scrypt) and signed session tokens (HMAC-SHA256 JWT) using only node:crypto.
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { parseCookies } = require("./http");
const scrypt = promisify(crypto.scrypt);

const COOKIE = "pd_session";
const MAX_AGE = 60 * 60 * 24 * 7; // 7 days

function secret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.VERCEL || process.env.NODE_ENV === "production") {
    const e = new Error("Server is missing the JWT_SECRET environment variable."); e.status = 500; throw e;
  }
  return "dev-only-secret-change-me";
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(password, stored) {
  const [scheme, saltHex, keyHex] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = await scrypt(password, Buffer.from(saltHex, "hex"), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

const b64 = (buf) => Buffer.from(buf).toString("base64url");

function signToken(payload) {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + MAX_AGE }));
  const sig = crypto.createHmac("sha256", secret()).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

function verifyToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac("sha256", secret()).update(`${parts[0]}.${parts[1]}`).digest();
  let given; try { given = Buffer.from(parts[2], "base64url"); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload.exp > Math.floor(Date.now() / 1000) ? payload : null;
  } catch { return null; }
}

function sessionCookie(req, token) {
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}${secure}`;
}
function clearCookie(req) {
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

// Looks the user up on every request so deleted accounts and role changes take effect immediately.
async function currentUser(req, store) {
  const token = parseCookies(req.headers.cookie || "")[COOKIE];
  const payload = verifyToken(token);
  if (!payload) return null;
  const user = await store.users.byId(payload.sub);
  return user ? publicUser(user) : null;
}

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, created_at: u.created_at });

module.exports = { hashPassword, verifyPassword, signToken, verifyToken, sessionCookie, clearCookie, currentUser, publicUser };
