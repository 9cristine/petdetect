"use strict";
const $ = (id) => document.getElementById(id);
const msg = $("message");

function show(text, kind = "error") { msg.textContent = text; msg.className = "alert " + kind; msg.hidden = false; }
function tab(which) {
  const login = which === "login";
  $("form-login").hidden = !login; $("form-register").hidden = login;
  $("tab-login").classList.toggle("active", login); $("tab-register").classList.toggle("active", !login);
  msg.hidden = true;
}
$("tab-login").onclick = () => tab("login");
$("tab-register").onclick = () => tab("register");

async function post(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let data = {}; try { data = await res.json(); } catch {}
  if (!res.ok) throw new Error(data.error || "Request failed (" + res.status + ").");
  return data;
}

async function submit(form, url, body) {
  const button = form.querySelector("button[type=submit]"); button.disabled = true; msg.hidden = true;
  try { await post(url, body); location.replace("/"); }
  catch (e) { show(e.message); }
  finally { button.disabled = false; }
}

$("form-login").addEventListener("submit", (e) => {
  e.preventDefault();
  const email = $("login-email").value.trim(), password = $("login-password").value;
  if (!email || !password) return show("Enter your email and password.");
  submit(e.target, "/api/auth/login", { email, password });
});
$("form-register").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = $("reg-name").value.trim(), email = $("reg-email").value.trim(), password = $("reg-password").value;
  if (name.length < 2) return show("Enter your full name.");
  if (!/^\S+@\S+\.\S+$/.test(email)) return show("Enter a valid email address.");
  if (password.length < 8) return show("Password must be at least 8 characters.");
  submit(e.target, "/api/auth/register", { name, email, password });
});

// Already signed in? Go straight to the app.
fetch("/api/auth/me").then((r) => { if (r.ok) location.replace("/"); }).catch(() => {});
if (location.hash === "#register") tab("register");
