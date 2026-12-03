// sandbox-request: the public "Try Synthigy" page. A visitor asks for a
// sandbox, the provisioner lends one slot of examples-tenant for a while, and
// this page shows its links, its admin login and how long is left.
//
// A thin front over the provisioner's API (provisioning/README.md). It never
// talks to the engine about slots and keeps nothing but a few limits in
// memory; the lease itself lives in the provisioner, its id in a cookie.
// The provisioner's token stays here: the browser only ever sees HTML.
//
//   PROVISIONER_URL=http://localhost:8090 PROVISIONER_TOKEN=dev COOKIE_SECURE=0 \
//     node sandbox-request/server.mjs                     # http://localhost:8080
import http from "node:http"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

const env = (name, fallback = "") => (process.env[name] ?? "").trim() || fallback

const PORT = Number(env("PORT", "8080"))
const PROVISIONER_URL = env("PROVISIONER_URL", "https://provisioner.sandbox.neyho.com").replace(/\/+$/, "")
const PROVISIONER_TOKEN = env("PROVISIONER_TOKEN")
const LEASE_MINUTES = Number(env("LEASE_MINUTES", "15"))         // shown on the start page only
const RATE_LIMIT = Number(env("RATE_LIMIT", "3"))                 // starts per IP ...
const RATE_WINDOW_MS = Number(env("RATE_WINDOW_MINUTES", "10")) * 60_000 // ... per this window
const COOKIE_SECURE = env("COOKIE_SECURE", "1") !== "0"
const EXAMPLES_URL = env("EXAMPLES_URL", "https://github.com/synthigy/examples")
const TURNSTILE_SITE_KEY = env("TURNSTILE_SITE_KEY")
const TURNSTILE_SECRET = env("TURNSTILE_SECRET")
const TURNSTILE = env("TURNSTILE", "0") === "1" && TURNSTILE_SITE_KEY && TURNSTILE_SECRET

const ROOT = resolve(import.meta.dirname, "..")
const COOKIE = "sandbox_lease"

// ── memory: a restart forgets these, never a lease ─────────────────────────
const liveByIp = new Map()  // ip -> { leaseId, until }: one live sandbox per address
const startsByIp = new Map() // ip -> [timestamps of starts that reached the provisioner]
const humanUntil = new Map() // ip -> until: passed Turnstile, retries need no new challenge
let busyUntil = 0           // the provisioner said "no free slot": nobody asks again before this

function sweep() {
  const now = Date.now()
  for (const [ip, v] of liveByIp) if (v.until <= now) liveByIp.delete(ip)
  for (const [ip, until] of humanUntil) if (until <= now) humanUntil.delete(ip)
  for (const [ip, ts] of startsByIp) {
    const kept = ts.filter((t) => now - t < RATE_WINDOW_MS)
    kept.length ? startsByIp.set(ip, kept) : startsByIp.delete(ip)
  }
}
setInterval(sweep, 60_000).unref()

const forgetLease = (leaseId) => { for (const [ip, v] of liveByIp) if (v.leaseId === leaseId) liveByIp.delete(ip) }

// ── the provisioner ────────────────────────────────────────────────────────
async function provisioner(method, path, body) {
  try {
    const res = await fetch(PROVISIONER_URL + path, {
      method,
      headers: { authorization: `Bearer ${PROVISIONER_TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    })
    const text = await res.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
    return { status: res.status, json }
  } catch (e) {
    console.error(`provisioner ${method} ${path}:`, e.message)
    return { status: 0, json: null }
  }
}

const getLease = (id) => provisioner("GET", `/leases/${encodeURIComponent(id)}`)

// ── request helpers ────────────────────────────────────────────────────────
// Behind the engine's proxy the visitor is the first X-Forwarded-For entry.
const clientIp = (req) =>
  (req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() || req.socket.remoteAddress || "unknown"

const cookies = (req) => Object.fromEntries((req.headers.cookie ?? "").split(";").map((c) => {
  const i = c.indexOf("=")
  return i < 0 ? [c.trim(), ""] : [c.slice(0, i).trim(), decodeURIComponent(c.slice(i + 1).trim())]
}))

const leaseCookie = (id, maxAge) =>
  `${COOKIE}=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.max(0, maxAge)}${COOKIE_SECURE ? "; Secure" : ""}`
const clearCookie = () => leaseCookie("", 0)

async function form(req) {
  let body = ""
  for await (const chunk of req) {
    body += chunk
    if (body.length > 16_384) break
  }
  return Object.fromEntries(new URLSearchParams(body))
}

// A POST from another site's page is refused; the cookie is SameSite=Lax anyway.
function sameOrigin(req) {
  const origin = req.headers.origin
  if (!origin || origin === "null") return !origin
  const host = new URL(origin).host
  const ours = [req.headers.host, req.headers["x-forwarded-host"], process.env.SYNTHIGY_APP_URL && new URL(process.env.SYNTHIGY_APP_URL).host]
  return ours.filter(Boolean).flatMap((h) => h.split(",")).some((h) => h.trim() === host)
}

const send = (res, status, html, headers = {}) => {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "referrer-policy": "same-origin",
    ...headers,
  })
  res.end(html)
}
const redirect = (res, to, headers = {}) => { res.writeHead(303, { location: to, "cache-control": "no-store", ...headers }); res.end() }

async function humanCheck(ip, token) {
  if (!TURNSTILE || (humanUntil.get(ip) ?? 0) > Date.now()) return true
  if (!token) return false
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST",
    body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: token, remoteip: ip }),
    signal: AbortSignal.timeout(10_000),
  }).then((r) => r.json()).catch(() => ({ success: false }))
  if (r.success) humanUntil.set(ip, Date.now() + RATE_WINDOW_MS)
  return !!r.success
}

const validEmail = (e) => !e || (e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e))

// ── routes ─────────────────────────────────────────────────────────────────
async function home(req, res, url) {
  const id = cookies(req)[COOKIE]
  if (!id) return send(res, 200, startPage({ gone: url.searchParams.has("gone") }))
  const r = await getLease(id)
  if (r.status === 200 && r.json && Date.parse(r.json.expires_at) > Date.now()) return send(res, 200, sandboxPage(r.json))
  if (r.status === 200 || r.status === 404) {
    forgetLease(id)
    return send(res, 200, startPage({ gone: true }), { "set-cookie": clearCookie() })
  }
  send(res, 502, errorPage("We could not reach your sandbox's records just now. It is still yours; try again in a moment.", { action: "reload" }))
}

async function start(req, res) {
  if (!sameOrigin(req)) return send(res, 403, errorPage("That request came from another site."))
  const f = await form(req)
  const email = (f.email ?? "").trim()
  if (!validEmail(email)) return send(res, 400, startPage({ email, problem: "That email address does not look right. Leave it empty if you prefer." }))

  if (cookies(req)[COOKIE]) return redirect(res, "/") // a live (or stale) lease: home decides

  sweep()
  const ip = clientIp(req), now = Date.now()
  const live = liveByIp.get(ip)
  if (live) return send(res, 429, ipTakenPage(live.until))
  const starts = startsByIp.get(ip) ?? []
  if (starts.length >= RATE_LIMIT) {
    const wait = Math.ceil((starts[0] + RATE_WINDOW_MS - now) / 60_000)
    return send(res, 429, errorPage(`That is a lot of sandboxes from one address. Please try again in ${wait} minute${wait === 1 ? "" : "s"}.`))
  }
  if (!(await humanCheck(ip, f["cf-turnstile-response"]))) return send(res, 400, startPage({ email, problem: "The check that you are a person did not pass. Please try again." }))
  if (busyUntil > now) return send(res, 503, busyPage(Math.ceil((busyUntil - now) / 1000), email))

  const r = await provisioner("POST", "/leases", { ip, ...(email ? { email } : {}) })
  if (r.status === 201 && r.json?.lease_id) {
    const until = Date.parse(r.json.expires_at)
    liveByIp.set(ip, { leaseId: r.json.lease_id, until })
    startsByIp.set(ip, [...starts, now])
    console.log(`lease ${r.json.lease_id} on ${r.json.slot} until ${r.json.expires_at}`)
    return redirect(res, "/", { "set-cookie": leaseCookie(r.json.lease_id, Math.ceil((until - now) / 1000) + 60) })
  }
  if (r.status === 503 && r.json?.detail?.error === "no_free_slot") {
    const after = Math.max(10, Number(r.json.detail.retry_after) || 60)
    busyUntil = now + after * 1000
    return send(res, 503, busyPage(after, email))
  }
  startsByIp.set(ip, [...starts, now]) // failures count too: no hammering a broken API
  console.error(`POST /leases answered ${r.status}`, r.json)
  send(res, 502, errorPage("Something went wrong while setting up your sandbox. Nothing was taken; please try again.", { action: "start", email }))
}

async function end(req, res) {
  if (!sameOrigin(req)) return send(res, 403, errorPage("That request came from another site."))
  await form(req)
  const id = cookies(req)[COOKIE]
  if (id) {
    const r = await provisioner("DELETE", `/leases/${encodeURIComponent(id)}`)
    if (r.status !== 204 && r.status !== 404) {
      console.error(`DELETE /leases answered ${r.status}`, r.json)
      return send(res, 502, errorPage("We could not end your sandbox just now. Please try again; it will also end on its own when the time runs out.", { action: "reload" }))
    }
    forgetLease(id)
    console.log(`lease ${id} ended by its visitor`)
  }
  redirect(res, "/?gone", { "set-cookie": clearCookie() })
}

// The open page asks now and then whether the sandbox still exists (ended in
// another tab, or wiped by the provisioner): only a yes or no comes back.
async function status(req, res) {
  const id = cookies(req)[COOKIE]
  const r = id ? await getLease(id) : { status: 404 }
  const live = r.status === 200 ? Date.parse(r.json?.expires_at) > Date.now() : r.status === 404 ? false : null
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" })
  res.end(JSON.stringify({ live, remaining: live ? Math.round((Date.parse(r.json.expires_at) - Date.now()) / 1000) : 0 }))
}

let themeCss = null
async function theme(req, res) {
  themeCss ??= await readFile(resolve(ROOT, "shared/theme.css"))
  res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "public, max-age=3600" })
  res.end(themeCss)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x")
  const route = `${req.method} ${url.pathname}`
  try {
    if (route === "GET /health") return res.writeHead(200, { "content-type": "text/plain" }), res.end("ok\n")
    if (route === "GET /" || route === "HEAD /") return await home(req, res, url)
    if (route === "POST /start") return await start(req, res)
    if (route === "POST /end") return await end(req, res)
    if (route === "GET /status") return await status(req, res)
    if (route === "GET /theme.css") return await theme(req, res)
    if (route === "GET /start" || route === "GET /end") return redirect(res, "/")
    send(res, 404, errorPage("There is nothing here.", { action: "home" }))
  } catch (e) {
    console.error(route, e)
    if (!res.headersSent) send(res, 500, errorPage("Something went wrong on our side.", { action: "home" }))
  }
})
server.listen(PORT, () => {
  console.log(`sandbox-request on ${process.env.SYNTHIGY_APP_URL ?? `http://localhost:${PORT}`} -> ${PROVISIONER_URL}`)
  if (!PROVISIONER_TOKEN) console.warn("PROVISIONER_TOKEN is not set: every start will fail")
})
process.on("SIGTERM", () => server.close(() => process.exit(0)))

// ── pages ──────────────────────────────────────────────────────────────────
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

const ICON = {
  grid: '<rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>',
  arrow: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  eye: '<path d="M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"/><circle cx="12" cy="12" r="3"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  db: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
  terminal: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
}
const icon = (name, cls = "") => `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`

// What each example in a lease's urls.apps is, in one line.
const APPS = {
  "movies-js": ["Movies", "JavaScript", "The whole platform end to end: model, data, live queries and the tools. Start here."],
  chat: ["Chat", "Clojure", "Row-level security and notifications that only reach people allowed to read them."],
  "project-management": ["Project Management", "Go", "Access by role, every rule in the model, refusals as typed errors."],
  "music-py": ["Music", "Python", "Your brand on the whole platform, the engine's own sign-in included."],
}

function layout(title, main, { pill = "", script = "", head = "" } = {}) {
  return `<!doctype html>
<html lang="en" class="dark ty-ready" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="Your own Synthigy, with four example apps and its admin console, for ${LEASE_MINUTES} minutes.">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/tyrell-components@1.0.0-rc.22/css/tyrell.css">
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/tyrell-components@1.0.0-rc.22/css/tyrell-theme.css">
<link rel="stylesheet" href="/theme.css">
${head}
<style>
  :root { --glow: color-mix(in oklch, var(--ty-color-primary) 20%, transparent); }
  .page-scroll { background: radial-gradient(900px 460px at 80% -8%, var(--glow), transparent 62%), var(--ty-surface-canvas); }
  .topbar { display: flex; align-items: center; gap: 16px; padding: 12px 24px; flex-shrink: 0; }
  .brand { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 1.02rem; letter-spacing: -.01em; }
  .brand .icon { color: var(--ty-color-primary); }
  .topbar .grow { flex: 1; }
  .icon { width: 1em; height: 1em; flex: none; }
  .wrap { max-width: 980px; margin: 0 auto; padding: 48px 24px 64px; }
  .kicker { font: 600 .7rem/1.4 var(--font-mono); letter-spacing: .16em; text-transform: uppercase; color: var(--ty-text-faint); }
  .kicker b { color: var(--ty-color-primary); font-weight: 600; }
  h1.big { display: block; margin: 14px 0 16px; font-size: clamp(2.3rem, 5.4vw, 3.8rem); line-height: 1; letter-spacing: -.045em; font-weight: 700; }
  h1.big span { color: var(--ty-color-primary); }
  h2.sub { display: block; font-size: 1.3rem; letter-spacing: -.02em; font-weight: 700; }
  .lede { font-size: 1.08rem; line-height: 1.6; color: var(--ty-text-soft); max-width: 58ch; }
  .card { background: var(--ty-surface-content); border: 1px solid var(--ty-border); border-radius: 14px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; cursor: pointer; white-space: nowrap;
         font: 600 .95rem/1 var(--font-body); padding: 12px 20px; border-radius: 10px; border: 1px solid transparent;
         background: var(--ty-solid-primary); color: var(--ty-solid-primary-fg, #000); transition: background .15s; }
  .btn:hover { background: var(--ty-solid-primary-hover); text-decoration: none; }
  .btn:disabled { opacity: .6; cursor: progress; }
  .btn.lg { font-size: 1.05rem; padding: 15px 24px; }
  .btn.ghost { background: transparent; color: var(--ty-text); border-color: var(--ty-border); }
  .btn.ghost:hover { background: var(--ty-surface-elevated); }
  .btn.danger { background: transparent; color: var(--ty-color-danger); border-color: color-mix(in oklch, var(--ty-color-danger) 45%, transparent); }
  .btn.danger:hover { background: color-mix(in oklch, var(--ty-color-danger) 12%, transparent); }
  .btn.sm { font-size: .8rem; padding: 7px 11px; border-radius: 8px; }
  label.field { display: flex; flex-direction: column; gap: 6px; font-size: .85rem; color: var(--ty-text-soft); }
  input.text { font: 1rem var(--font-body); color: var(--ty-text); background: var(--ty-surface-elevated); border: 1px solid var(--ty-border);
               border-radius: 10px; padding: 12px 14px; width: 100%; }
  input.text:focus { outline: 2px solid var(--ty-color-primary); outline-offset: 1px; }
  .notice { display: flex; gap: 10px; align-items: flex-start; padding: 12px 14px; border-radius: 10px; margin-bottom: 22px;
            border: 1px solid var(--ty-border); border-left: 3px solid var(--ty-color-primary); background: var(--ty-surface-content); }
  .notice.err { border-left-color: var(--ty-color-danger); }
  .notice .icon { margin-top: 3px; color: var(--ty-color-primary); }
  .notice.err .icon { color: var(--ty-color-danger); }
  .mono { font-family: var(--font-mono); }
  .countdown { font: 700 1em/1 var(--font-mono); font-variant-numeric: tabular-nums; color: var(--ty-color-primary); }
  .countdown.low { color: var(--ty-color-danger); }
  footer { display: flex; flex-wrap: wrap; gap: 12px; justify-content: space-between; padding: 12px 24px; font-size: .8em; flex-shrink: 0; }
  @media (max-width: 560px) { .wrap { padding: 32px 16px 48px; } .topbar { padding: 10px 16px; } .topbar .pill.opt { display: none; } }
</style>
</head>
<body class="ty-canvas">
<header class="topbar">
  <a class="brand" href="/">${icon("grid")}<span>try synthigy</span></a>
  <span class="grow"></span>
  ${pill}
</header>
<div class="page-scroll"><main>${main}</main></div>
<footer>
  <span>Synthigy examples are open source: <a href="https://github.com/synthigy/examples">synthigy/examples</a></span>
  <span class="footer-credit">sandboxes are wiped after use</span>
</footer>
${script}
</body>
</html>`
}

function startPage({ gone = false, email = "", problem = "" } = {}) {
  const turnstile = TURNSTILE ? `<div class="cf-turnstile" data-sitekey="${esc(TURNSTILE_SITE_KEY)}" data-theme="dark"></div>` : ""
  const main = `
<style>
  .start { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, .9fr); gap: 40px; align-items: start; }
  .gets { list-style: none; margin: 26px 0 0; padding: 0; display: grid; gap: 14px; }
  .gets li { display: flex; gap: 12px; align-items: flex-start; color: var(--ty-text-soft); }
  .gets li .icon { margin-top: 3px; color: var(--ty-color-primary); width: 18px; height: 18px; }
  .gets b { color: var(--ty-text); font-weight: 600; }
  .ask { padding: 26px; display: flex; flex-direction: column; gap: 18px; }
  .ask .btn { width: 100%; }
  .fine { font-size: .82rem; line-height: 1.5; color: var(--ty-text-faint); display: flex; gap: 8px; }
  .fine .icon { margin-top: 2px; }
  @media (max-width: 820px) { .start { grid-template-columns: 1fr; gap: 28px; } }
</style>
<section class="wrap">
  ${gone ? `<div class="notice" role="status">${icon("clock")}<div><b>Your sandbox has been erased.</b> Everything in it is gone. You can start a new one below.</div></div>` : ""}
  ${problem ? `<div class="notice err" role="alert">${icon("shield")}<div>${esc(problem)}</div></div>` : ""}
  <div class="start">
    <div>
      <span class="kicker"><b>Synthigy</b> · try it</span>
      <h1 class="big">A Synthigy of your own.<br><span>For ${LEASE_MINUTES} minutes.</span></h1>
      <p class="lede">Synthigy turns a data model into a running backend: an API, sign-in, live queries and access rules, all from the model.
        Try it on a private instance, with real apps already running on it.</p>
      <ul class="gets">
        <li>${icon("db")}<span><b>A private Synthigy engine</b> and its admin console, with you as the administrator.</span></li>
        <li>${icon("grid")}<span><b>Four example apps</b> running on it: Movies, Chat, Project Management and Music, each with a guided tour.</span></li>
        <li>${icon("clock")}<span><b>${LEASE_MINUTES} minutes</b>, then the whole instance is erased and goes back to the pool.</span></li>
      </ul>
    </div>
    <form class="card ask" method="post" action="/start" data-once>
      <h2 class="sub">Start your sandbox</h2>
      <label class="field"><span>Email <span class="faint">(optional)</span></span>
        <input class="text" type="email" name="email" value="${esc(email)}" autocomplete="email" placeholder="you@example.com" maxlength="254">
      </label>
      ${turnstile}
      <button class="btn lg" type="submit">Start my sandbox ${icon("arrow")}</button>
      <p class="fine">${icon("shield")}<span>Your sandbox is shared with nobody and wiped when the time is up. It is a demo: please do not put real or personal data in it.</span></p>
    </form>
  </div>
  <p class="hint" style="margin-top:36px">Just looking? The examples are open source: <a href="${esc(EXAMPLES_URL)}">${esc(EXAMPLES_URL.replace(/^https?:\/\//, ""))}</a></p>
</section>`
  return layout("Try Synthigy", main, {
    head: TURNSTILE ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>' : "",
    script: onceScript,
  })
}

// Starting takes a few seconds: say so, and do not let a second click send a second request.
const onceScript = `<script>
document.querySelectorAll("form[data-once]").forEach(function (f) {
  f.addEventListener("submit", function () {
    var b = f.querySelector("button[type=submit]");
    if (b) { b.disabled = true; b.textContent = "Setting it up…"; }
  });
});
</script>`

function busyPage(seconds, email) {
  const main = `
<section class="wrap" style="max-width:640px">
  <span class="kicker"><b>Synthigy</b> · all busy</span>
  <h1 class="big">Every sandbox is<br><span>in use right now.</span></h1>
  <p class="lede">Sandboxes free up as others finish. Keep this page open: we will try again in
    <span class="countdown" id="wait">${seconds}</span>&nbsp;seconds, on our own.</p>
  <form class="card" method="post" action="/start" id="retry" style="padding:22px;margin-top:28px;display:flex;flex-direction:column;gap:14px">
    <label class="field"><span>Email <span class="faint">(optional, sent with your sandbox request)</span></span>
      <input class="text" type="email" name="email" value="${esc(email)}" autocomplete="email" placeholder="you@example.com" maxlength="254">
    </label>
    <div style="display:flex;gap:10px;flex-wrap:wrap">
      <button class="btn" type="submit" id="retry-btn" disabled>Try again now</button>
      <a class="btn ghost" href="/">Leave</a>
    </div>
  </form>
</section>`
  // A little random delay on top, so a room full of waiting tabs does not ask all at once.
  const script = `<script>
(function () {
  var left = ${seconds} + Math.floor(Math.random() * 6), el = document.getElementById("wait"),
      form = document.getElementById("retry"), btn = document.getElementById("retry-btn");
  var t = setInterval(function () {
    left -= 1;
    el.textContent = Math.max(0, left);
    if (left <= 0) { clearInterval(t); btn.disabled = true; btn.textContent = "Trying…"; form.submit(); }
  }, 1000);
  setTimeout(function () { btn.disabled = false; }, ${seconds} * 1000);
})();
</script>`
  return layout("All sandboxes are busy · Try Synthigy", main, { script })
}

function ipTakenPage(until) {
  const mins = Math.max(1, Math.ceil((until - Date.now()) / 60_000))
  return layout("Already running · Try Synthigy", `
<section class="wrap" style="max-width:640px">
  <span class="kicker"><b>Synthigy</b> · one at a time</span>
  <h1 class="big">A sandbox is already<br><span>running from here.</span></h1>
  <p class="lede">Your network already has a live sandbox, perhaps in another browser. Use that one, or start a new one when it ends in about ${mins} minute${mins === 1 ? "" : "s"}.</p>
  <p style="margin-top:28px"><a class="btn ghost" href="/">Back</a></p>
</section>`)
}

function errorPage(message, { action = "home", email = "" } = {}) {
  const button = action === "start"
    ? `<form method="post" action="/start" data-once><input type="hidden" name="email" value="${esc(email)}"><button class="btn" type="submit">Try again</button></form>`
    : action === "reload"
      ? `<a class="btn" href="/">Try again</a>`
      : `<a class="btn ghost" href="/">Back to the start</a>`
  return layout("Try Synthigy", `
<section class="wrap" style="max-width:640px">
  <div class="notice err" role="alert">${icon("shield")}<div>${esc(message)}</div></div>
  ${button}
</section>`, { script: onceScript })
}

function sandboxPage(lease) {
  const remaining = Math.max(0, Math.round((Date.parse(lease.expires_at) - Date.now()) / 1000))
  const total = Math.max(1, Math.round((Date.parse(lease.expires_at) - Date.parse(lease.started_at)) / 1000))
  const apps = Object.entries(lease.urls?.apps ?? {}).map(([key, href]) => {
    const [name, lang, line] = APPS[key] ?? [key, "", ""]
    return `<a class="card app" href="${esc(href)}" target="_blank" rel="noopener">
      <div class="app-head"><h3>${esc(name)}</h3>${lang ? `<span class="lang">${esc(lang)}</span>` : ""}</div>
      ${line ? `<p>${esc(line)}</p>` : ""}
      <span class="open">Open ${esc(name.toLowerCase())} <span class="arrow">→</span></span>
    </a>`
  }).join("")
  const admin = lease.admin ?? {}
  const main = `
<style>
  .hero { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 28px; align-items: end; }
  .clock { padding: 18px 22px; min-width: 220px; }
  .clock .countdown { display: block; font-size: 2.6rem; letter-spacing: -.02em; margin-top: 6px; }
  .bar { height: 4px; border-radius: 4px; background: var(--ty-surface-elevated); margin-top: 12px; overflow: hidden; }
  .bar i { display: block; height: 100%; background: var(--ty-color-primary); transition: width 1s linear; }
  .bar.low i { background: var(--ty-color-danger); }
  .landing { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 22px 24px; margin: 32px 0 18px; color: inherit;
             border-color: color-mix(in oklch, var(--ty-color-primary) 55%, transparent);
             background: color-mix(in oklch, var(--ty-color-primary) 8%, var(--ty-surface-content)); transition: transform .2s; }
  .landing:hover { text-decoration: none; transform: translateY(-2px); }
  .landing b { display: block; font-size: 1.25rem; letter-spacing: -.02em; }
  .landing small { color: var(--ty-text-soft); font-size: .9rem; }
  .landing .go { font: 600 .85rem var(--font-mono); color: var(--ty-color-primary); display: inline-flex; gap: 6px; align-items: center; }
  .apps { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
  .app { display: flex; flex-direction: column; gap: 8px; padding: 18px 20px; color: inherit; transition: border-color .2s, transform .2s; }
  .app:hover { text-decoration: none; transform: translateY(-2px); border-color: color-mix(in oklch, var(--ty-color-primary) 70%, transparent); }
  .app-head { display: flex; align-items: baseline; gap: 10px; }
  .app h3 { display: block; font-size: 1.12rem; letter-spacing: -.02em; }
  .app .lang { font: 500 .72rem var(--font-mono); color: var(--ty-text-faint); }
  .app p { color: var(--ty-text-soft); font-size: .9rem; line-height: 1.5; }
  .app .open { margin-top: auto; font: 600 .78rem var(--font-mono); color: var(--ty-color-primary); }
  .app .arrow { display: inline-block; transition: transform .15s; }
  .app:hover .arrow { transform: translateX(4px); }
  .console { margin-top: 32px; padding: 22px 24px; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr); gap: 24px; }
  .console h2 { display: flex; gap: 10px; font-size: 1.2rem; letter-spacing: -.02em; }
  .console h2 .icon { color: var(--ty-color-primary); }
  .creds { display: grid; gap: 10px; }
  .cred { display: grid; grid-template-columns: 92px minmax(0, 1fr) auto; gap: 8px; align-items: center; }
  .cred .k { font: 600 .68rem var(--font-mono); letter-spacing: .12em; text-transform: uppercase; color: var(--ty-text-faint); }
  .cred input { font: 500 .9rem var(--font-mono); color: var(--ty-text); background: var(--ty-surface-elevated); border: 1px solid var(--ty-border);
                border-radius: 8px; padding: 9px 11px; width: 100%; min-width: 0; }
  .cred .acts { display: flex; gap: 6px; }
  .end { margin-top: 32px; display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between;
         padding-top: 22px; border-top: 1px solid var(--ty-border); }
  @media (max-width: 760px) {
    .hero, .console { grid-template-columns: 1fr; }
    .apps { grid-template-columns: 1fr; }
    .cred { grid-template-columns: 1fr auto; } .cred .k { grid-column: 1 / -1; }
    .landing { flex-direction: column; align-items: flex-start; }
  }
</style>
<section class="wrap">
  <div class="hero">
    <div>
      <span class="kicker"><b>Your sandbox</b> · ${esc(lease.slot)}</span>
      <h1 class="big">Your Synthigy<br><span>is ready.</span></h1>
      <p class="lede">A whole instance, yours alone until the clock runs out. Reload or come back to this page any time: it keeps your sandbox.</p>
    </div>
    <div class="card clock" aria-live="off">
      <span class="kicker">Erased in</span>
      <span class="countdown" data-countdown>${fmt(remaining)}</span>
      <div class="bar"><i style="width:${(100 * remaining / total).toFixed(1)}%"></i></div>
    </div>
  </div>

  <a class="card landing" href="${esc(lease.urls?.landing)}" target="_blank" rel="noopener">
    <div><b>Open the examples</b><small>The overview of all four apps, with what each one shows.</small></div>
    <span class="go">${esc(String(lease.urls?.landing ?? "").replace(/^https?:\/\//, "").replace(/\/$/, ""))} ${icon("arrow")}</span>
  </a>
  <div class="apps">${apps}</div>

  <div class="card console">
    <div>
      <h2>${icon("terminal")} Admin console</h2>
      <p class="hint" style="margin:8px 0 16px">The engine itself: its model, data, users and logs. Sign in as the administrator.</p>
      <a class="btn" href="${esc(lease.urls?.console)}" target="_blank" rel="noopener">Open the console ${icon("arrow")}</a>
    </div>
    <div class="creds">
      <label class="cred"><span class="k">Username</span><input readonly value="${esc(admin.username)}" id="user">
        <span class="acts"><button class="btn ghost sm" type="button" data-copy="user">${icon("copy")} Copy</button></span></label>
      <label class="cred"><span class="k">Password</span><input readonly type="password" value="${esc(admin.password)}" id="pass">
        <span class="acts"><button class="btn ghost sm" type="button" data-reveal="pass">${icon("eye")} Show</button>
        <button class="btn ghost sm" type="button" data-copy="pass">${icon("copy")} Copy</button></span></label>
      <label class="cred"><span class="k">Engine</span><input readonly value="${esc(lease.urls?.engine)}" id="engine">
        <span class="acts"><button class="btn ghost sm" type="button" data-copy="engine">${icon("copy")} Copy</button></span></label>
    </div>
  </div>

  <form class="end" method="post" action="/end" id="end">
    <p class="hint">Done early? Ending it erases everything now and frees it for the next person.</p>
    <button class="btn danger" type="submit">End my sandbox now</button>
  </form>
</section>`
  const script = `<script>
(function () {
  var left = ${remaining}, total = ${total}, t0 = Date.now();
  var els = document.querySelectorAll("[data-countdown]"), bar = document.querySelector(".bar");
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function fmt(s) { return Math.floor(s / 60) + ":" + pad(s % 60); }
  function tick() {
    var s = Math.max(0, left - Math.floor((Date.now() - t0) / 1000));
    els.forEach(function (el) { el.textContent = fmt(s); el.classList.toggle("low", s < 120); });
    bar.querySelector("i").style.width = (100 * s / total).toFixed(1) + "%";
    bar.classList.toggle("low", s < 120);
    document.title = fmt(s) + " left · Your Synthigy sandbox";
    if (s <= 0) { clearInterval(timer); location.replace("/"); }
  }
  var timer = setInterval(tick, 1000); tick();

  // Ended in another tab, or by the provisioner: go and say so.
  setInterval(function () {
    fetch("/status", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (j) {
      if (j.live === false) location.replace("/");
    }).catch(function () {});
  }, 30000);

  document.querySelectorAll("[data-copy]").forEach(function (b) {
    b.addEventListener("click", function (e) {
      e.preventDefault();
      var v = document.getElementById(b.dataset.copy).value, label = b.lastChild;
      (navigator.clipboard ? navigator.clipboard.writeText(v) : Promise.reject()).then(function () {
        label.textContent = " Copied"; setTimeout(function () { label.textContent = " Copy"; }, 1500);
      }, function () { var i = document.getElementById(b.dataset.copy); i.type = "text"; i.select(); });
    });
  });
  document.querySelectorAll("[data-reveal]").forEach(function (b) {
    b.addEventListener("click", function (e) {
      e.preventDefault();
      var i = document.getElementById(b.dataset.reveal), show = i.type === "password";
      i.type = show ? "text" : "password"; b.lastChild.textContent = show ? " Hide" : " Show";
    });
  });
  document.getElementById("end").addEventListener("submit", function (e) {
    if (!confirm("End your sandbox now? Everything in it is erased and cannot be brought back.")) return e.preventDefault();
    var b = this.querySelector("button"); b.disabled = true; b.textContent = "Ending…";
  });
})();
</script>`
  return layout(`${fmt(remaining)} left · Your Synthigy sandbox`, main, {
    pill: `<span class="pill opt"><span class="live-dot"></span>${esc(lease.slot)} · <span data-countdown class="countdown">${fmt(remaining)}</span> left</span>`,
    script,
  })
}

function fmt(s) { return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` }
