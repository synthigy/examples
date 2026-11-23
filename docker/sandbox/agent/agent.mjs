// The sandbox agent: one per server (Sandbox Provider). It keeps a warm pool
// of demo slots, hands one out per request, and resets it when it expires.
//
// State lives on the control engine (Sandbox Provider / Container / Log); this
// process only makes Docker and Traefik match it. Slots are fixed: the
// provider owns ids <prefix><from>…<prefix><to>, each id is one Docker
// container named slot-<id>, kept stopped until the pool needs it. Every
// (re)start gives the slot a new public host, demo-<id>-<random>.<domain>,
// so a link from an earlier visit never reaches the next visitor.
//
//   slot   STOPPED → STARTING → READY → ASSIGNED → RESETTING → STARTING | STOPPED
//
// A request is a Sandbox Log row (event REQUESTED) a client creates; the agent
// links it to the slot it assigns, and the client reads the url through it.

import http from "node:http"
import { randomBytes } from "node:crypto"
import { writeFile, rename } from "node:fs/promises"
import { createClient } from "@synthigy/sdk"

const env = (k, d) => process.env[k] ?? d
const CFG = {
  provider: env("PROVIDER", "local-1"),
  scheme: env("PUBLIC_SCHEME", "http"),
  docker: env("DOCKER", "http://socket-proxy:2375"),
  network: env("SLOT_NETWORK", "sandbox_slots"),
  envVolume: env("SLOT_ENV_VOLUME", "sandbox_slot-env"),
  slotsDir: env("SLOTS_DIR", "/slots"),
  routesFile: env("ROUTES_FILE", "/dynamic/slots.yml"),
  metrics: env("TRAEFIK_METRICS", "http://traefik:8082/metrics"),
  tick: Number(env("TICK_SECONDS", "3")) * 1000,
  maxStarts: Number(env("MAX_PARALLEL_STARTS", "3")),
  startTimeout: Number(env("START_TIMEOUT_SECONDS", "180")) * 1000,
  requestTimeout: Number(env("REQUEST_TIMEOUT_SECONDS", "30")) * 1000,
  memory: Number(env("SLOT_MEMORY_MB", "1228")) * 1024 * 1024,
  cpus: Number(env("SLOT_CPUS", "2")),
  expiredPort: Number(env("EXPIRED_PORT", "8090")),
}

// XSQL wants the root in the first column: strip the indent of a template.
const dedent = (parts, ...vals) => {
  const lines = String.raw({ raw: parts }, ...vals).split(/\r?\n/).filter((l) => l.trim())
  const pad = Math.min(...lines.map((l) => l.match(/^ */)[0].length))
  return lines.map((l) => l.slice(pad)).join("\n")
}
const synthigy = createClient({
  endpoint: env("SYNTHIGY_ENDPOINT", "http://localhost:7887"),
  clientId: env("SYNTHIGY_CLIENT_ID"),
  clientSecret: env("SYNTHIGY_CLIENT_SECRET"),
})

const log = (...a) => console.log(new Date().toISOString(), ...a)
const now = () => new Date()
const iso = (d) => d.toISOString()
const minutes = (m) => m * 60 * 1000

// ── engine ────────────────────────────────────────────────────────────────

async function loadProvider() {
  const [p] = await synthigy.query(dedent`
    sandbox_provider (name = ?name:string)
      xid
      name
      domain
      status
      slot_prefix
      slot_from
      slot_to
      pool_size
      image
      idle_timeout_minutes
      max_lifetime_minutes
  `, { name: CFG.provider })
  if (!p) throw new Error(`no Sandbox Provider named ${CFG.provider} on the engine`)
  return p
}

async function loadSlots(provider) {
  return synthigy.query(dedent`
    sandbox_container
      xid
      slot
      url
      status
      docker_id
      image
      assigned_at
      last_activity
      expires_at
      -provider (xid = ?p:string)
        xid
  `, { p: provider.xid })
}

async function loadRequests() {
  return synthigy.query(dedent`
    sandbox_log (event = "REQUESTED" and level = "INFO", order by created_on asc)
      xid
      created_on
      ->created_by
        xid
      !container
  `)
}

const saveSlot = (slot, fields) =>
  synthigy.stack("sandbox_container", { xid: slot.xid, ...fields }).then(() => Object.assign(slot, fields))

function event(provider, slot, ev, message, data, level = "INFO") {
  const row = { event: ev, level, message, data, provider: { xid: provider.xid } }
  if (slot) row.container = { xid: slot.xid }
  return synthigy.stack("sandbox_log", row).catch((e) => log("log write failed:", e.message))
}

// Every id in the provider's range has its Container row.
async function ensureSlotRows(provider, slots) {
  const have = new Set(slots.map((s) => s.slot))
  const missing = []
  for (let n = provider.slot_from; n <= provider.slot_to; n++) {
    const id = `${provider.slot_prefix}${n}`
    if (!have.has(id)) missing.push({ slot: id, status: "STOPPED", provider: { xid: provider.xid } })
  }
  if (!missing.length) return false
  for (const row of missing) await synthigy.stack("sandbox_container", row)
  log(`added ${missing.length} slot rows`)
  return true
}

// ── docker ────────────────────────────────────────────────────────────────

async function docker(method, path, body) {
  const r = await fetch(CFG.docker + path, {
    method, headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  if (r.status === 304) return null // already started / stopped
  if (!r.ok) throw new Error(`docker ${method} ${path}: ${r.status} ${await r.text()}`)
  const t = await r.text()
  return t ? JSON.parse(t) : null
}

const containerName = (id) => `slot-${id}`

async function dockerSlots() {
  const filters = encodeURIComponent(JSON.stringify({ label: [`sandbox.provider=${CFG.provider}`] }))
  const list = await docker("GET", `/containers/json?all=true&filters=${filters}`)
  return new Map(list.map((c) => [c.Labels["sandbox.slot"], c]))
}

async function dockerLogs(id, tail = 60) {
  try {
    const r = await fetch(`${CFG.docker}/containers/${containerName(id)}/logs?stdout=1&stderr=1&tail=${tail}`)
    const buf = Buffer.from(await r.arrayBuffer())
    // No TTY: frames of an 8-byte header, then the payload.
    const out = []
    for (let i = 0; i + 8 <= buf.length;) {
      const len = buf.readUInt32BE(i + 4)
      out.push(buf.subarray(i + 8, i + 8 + len).toString("utf8"))
      i += 8 + len
    }
    return out.join("")
  } catch { return "" }
}

// Create the slot's container once; afterwards it is only started, restarted
// and stopped. Each start reads /run/sandbox/<id>.env first, so a restart
// picks up the new public host without a new container.
async function createContainer(id, image) {
  await docker("POST", `/containers/create?name=${containerName(id)}`, {
    Image: image,
    Env: [`SANDBOX_SLOT=${id}`],
    Cmd: ["bash", "-c", 'set -a; . "/run/sandbox/$SANDBOX_SLOT.env"; set +a; exec bash /app/docker/start.sh'],
    Labels: { "sandbox.provider": CFG.provider, "sandbox.slot": id },
    HostConfig: {
      Memory: CFG.memory,
      NanoCpus: CFG.cpus * 1e9,
      PidsLimit: 512,
      SecurityOpt: ["no-new-privileges"],
      Mounts: [{ Type: "volume", Source: CFG.envVolume, Target: "/run/sandbox", ReadOnly: true }],
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "2" } },
    },
    NetworkingConfig: { EndpointsConfig: { [CFG.network]: { Aliases: [containerName(id)] } } },
  })
}

// ── traefik ───────────────────────────────────────────────────────────────

// One router per routed slot plus the catch-all that tells a stale or unknown
// link the demo is gone. Written whole and swapped in, so Traefik never reads
// half a file.
async function writeRoutes(slots) {
  const routed = slots.filter((s) => (s.status === "READY" || s.status === "ASSIGNED") && s.url)
  const lines = ["http:", "  routers:"]
  for (const s of routed) {
    const host = new URL(s.url).hostname
    lines.push(`    ${containerName(s.slot)}:`, `      rule: "Host(\`${host}\`)"`,
               `      service: ${containerName(s.slot)}`, "      entryPoints: [web]")
  }
  lines.push("    expired:", '      rule: "PathPrefix(`/`)"', "      priority: 1",
             "      service: expired", "      entryPoints: [web]", "  services:")
  for (const s of routed) {
    lines.push(`    ${containerName(s.slot)}:`, "      loadBalancer:",
               `        servers: [{ url: "http://${containerName(s.slot)}:80" }]`)
  }
  lines.push("    expired:", "      loadBalancer:", `        servers: [{ url: "http://agent:${CFG.expiredPort}" }]`)
  const text = lines.join("\n") + "\n"
  if (text === writeRoutes.last) return
  await writeFile(CFG.routesFile + ".tmp", text)
  await rename(CFG.routesFile + ".tmp", CFG.routesFile)
  writeRoutes.last = text
}

// Requests per slot so far, from Traefik's Prometheus counters.
async function requestCounts() {
  const counts = new Map()
  try {
    const text = await (await fetch(CFG.metrics)).text()
    const re = /^traefik_service_requests_total\{[^}]*service="slot-([^"@]+)@file"[^}]*\} (\d+)/gm
    for (const m of text.matchAll(re)) counts.set(m[1], (counts.get(m[1]) ?? 0) + Number(m[2]))
  } catch (e) { log("metrics unavailable:", e.message) }
  return counts
}

// ── slot lifecycle ────────────────────────────────────────────────────────

const starting = new Set()
const failedAt = new Map()

function healthy(id, host) {
  const probe = (path) => new Promise((resolve) => {
    const req = http.get({ host: containerName(id), port: 80, path, headers: { Host: host }, timeout: 3000 },
      (res) => { res.resume(); resolve(res.statusCode < 500) })
    req.on("error", () => resolve(false))
    req.on("timeout", () => { req.destroy(); resolve(false) })
  })
  return Promise.all(["/", "/movies/", "/chat/", "/projects/", "/music/", "/oauth/jwks"].map(probe))
    .then((ok) => ok.every(Boolean))
}

async function startSlot(provider, slot, existing) {
  starting.add(slot.slot)
  const host = `demo-${slot.slot}-${randomBytes(5).toString("hex").slice(0, 8)}.${provider.domain}`
  const url = `${CFG.scheme}://${host}`
  const started = Date.now()
  try {
    await writeFile(`${CFG.slotsDir}/${slot.slot}.env`,
      `PUBLIC_HOST=${host}\nPUBLIC_SCHEME=${CFG.scheme}\nROUTING=path\n`)
    // A new image only for a slot that is about to start fresh anyway.
    if (existing && existing.Image !== provider.image) {
      await docker("DELETE", `/containers/${existing.Id}?force=true`)
      existing = null
    }
    if (!existing) await createContainer(slot.slot, provider.image)
    await saveSlot(slot, { status: "STARTING", url, image: provider.image })
    if (existing?.State === "running") await docker("POST", `/containers/${containerName(slot.slot)}/restart?t=5`)
    else await docker("POST", `/containers/${containerName(slot.slot)}/start`)
    const info = await docker("GET", `/containers/${containerName(slot.slot)}/json`)
    await saveSlot(slot, { docker_id: info.Id.slice(0, 12) })
    await event(provider, slot, "STARTED", url)

    while (!(await healthy(slot.slot, host))) {
      if (Date.now() - started > CFG.startTimeout) throw new Error("not healthy in time")
      const state = await docker("GET", `/containers/${containerName(slot.slot)}/json`)
      if (!state.State.Running) throw new Error(`exited (${state.State.ExitCode})`)
      await new Promise((r) => setTimeout(r, 2000))
    }
    await saveSlot(slot, { status: "READY" })
    await event(provider, slot, "READY", `${Math.round((Date.now() - started) / 1000)} s`)
    log(`${slot.slot} READY ${url}`)
  } catch (e) {
    log(`${slot.slot} failed to start: ${e.message}`)
    failedAt.set(slot.slot, Date.now())
    const tail = await dockerLogs(slot.slot)
    await event(provider, slot, "FAILED", e.message, { logs: tail.slice(-8000) }, "ERROR")
    await docker("POST", `/containers/${containerName(slot.slot)}/stop?t=2`).catch(() => {})
    await saveSlot(slot, { status: "FAILED", url: null }).catch(() => {})
  } finally {
    starting.delete(slot.slot)
  }
}

async function resetSlot(provider, slot, reason, needWarm, existing) {
  const since = slot.assigned_at ? Math.round((Date.now() - Date.parse(slot.assigned_at)) / 60000) : null
  await saveSlot(slot, { status: "RESETTING", assigned_to: null, assigned_at: null, expires_at: null, last_activity: null })
  await event(provider, slot, "EXPIRED", reason, { minutes: since })
  log(`${slot.slot} EXPIRED (${reason}, ${since} min) → ${needWarm ? "restart into the pool" : "stop"}`)
  if (needWarm) return startSlot(provider, slot, existing)
  await docker("POST", `/containers/${containerName(slot.slot)}/stop?t=5`).catch(() => {})
  await saveSlot(slot, { status: "STOPPED", url: null })
  await event(provider, slot, "STOPPED", "pool is full")
}

async function assign(provider, slot, request) {
  const t = now()
  await saveSlot(slot, {
    status: "ASSIGNED", assigned_to: request.created_by?.xid ? { xid: request.created_by.xid } : null,
    assigned_at: iso(t), last_activity: iso(t),
    expires_at: iso(new Date(t.getTime() + minutes(provider.max_lifetime_minutes ?? 60))),
  })
  await synthigy.stack("sandbox_log", { xid: request.xid, container: { xid: slot.xid } })
  await event(provider, slot, "ASSIGNED", slot.url, { request: request.xid })
  log(`${slot.slot} ASSIGNED for request ${request.xid}`)
}

// ── the loop ──────────────────────────────────────────────────────────────

const lastCount = new Map()

async function tick() {
  const provider = await loadProvider()
  await synthigy.stack("sandbox_provider", { xid: provider.xid, last_heartbeat: iso(now()) })
  let slots = await loadSlots(provider)
  if (await ensureSlotRows(provider, slots)) slots = await loadSlots(provider)
  const containers = await dockerSlots()
  const bySlot = (id) => slots.find((s) => s.slot === id)

  // Reconcile: a slot whose container is gone or stopped cannot be READY or
  // ASSIGNED, whatever the engine says (agent restart, a crashed demo).
  for (const s of slots) {
    if (starting.has(s.slot)) continue
    const c = containers.get(s.slot)
    const running = c?.State === "running"
    const lost = (["READY", "ASSIGNED"].includes(s.status) && !running)
      // a start this process did not see through (it restarted mid-way)
      || ["STARTING", "RESETTING"].includes(s.status)
    if (lost) {
      await event(provider, s, "FAILED", `container ${c ? c.State : "missing"} while ${s.status}`, null, "WARN")
      await saveSlot(s, { status: "STOPPED", url: null, assigned_to: null, assigned_at: null, expires_at: null })
    }
  }
  await writeRoutes(slots)

  // Activity and expiry of assigned slots.
  const counts = await requestCounts()
  for (const s of slots.filter((x) => x.status === "ASSIGNED")) {
    const n = counts.get(s.slot) ?? 0
    const seen = lastCount.get(s.slot)
    lastCount.set(s.slot, n)
    let last = Date.parse(s.last_activity ?? s.assigned_at)
    if (seen !== undefined && n > seen && Date.now() - last > 60_000) {
      last = Date.now()
      await saveSlot(s, { last_activity: iso(new Date(last)) })
    }
    const idle = Date.now() - last > minutes(provider.idle_timeout_minutes ?? 20)
    const over = s.expires_at && Date.now() > Date.parse(s.expires_at)
    if (idle || over) {
      const warm = slots.filter((x) => x.status === "READY" || starting.has(x.slot)).length
      await resetSlot(provider, s, idle ? "inactive" : "max lifetime", warm < provider.pool_size, containers.get(s.slot))
    }
  }

  // Requests, oldest first, each to a READY slot.
  for (const r of await loadRequests()) {
    const free = slots.find((s) => s.status === "READY" && !starting.has(s.slot))
    if (free) { await assign(provider, free, r); continue }
    if (Date.now() - Date.parse(r.created_on) > CFG.requestTimeout) {
      await synthigy.stack("sandbox_log", { xid: r.xid, level: "ERROR", message: "no free demo slot" })
      log(`request ${r.xid} gave up: pool empty`)
    }
  }

  // Keep the pool warm: start stopped (or failed) slots until pool_size are
  // READY or on their way. Starts run in the background.
  const warm = slots.filter((s) => s.status === "READY").length + starting.size
  const want = Math.min(provider.pool_size - warm, CFG.maxStarts - starting.size)
  if (provider.status !== "OFFLINE" && want > 0) {
    // a FAILED slot waits a minute before the next try, so a broken image
    // does not spin
    const cold = slots.filter((s) => !starting.has(s.slot) && (s.status === "STOPPED"
      || (s.status === "FAILED" && Date.now() - (failedAt.get(s.slot) ?? 0) > 60_000)))
    for (const s of cold.slice(0, want)) startSlot(provider, s, containers.get(s.slot))
  }
  // Too many warm (pool_size lowered): stop the extra READY ones.
  const ready = slots.filter((s) => s.status === "READY" && !starting.has(s.slot))
  for (const s of ready.slice(Math.max(provider.pool_size, 0))) {
    await docker("POST", `/containers/${containerName(s.slot)}/stop?t=5`).catch(() => {})
    await saveSlot(s, { status: "STOPPED", url: null })
  }

  const readyNow = slots.filter((s) => s.status === "READY").length
  if (readyNow !== tick.lastReady) {
    await synthigy.stack("sandbox_provider", { xid: provider.xid, pool_ready: readyNow })
    tick.lastReady = readyNow
  }
  await writeRoutes(slots)
}

// The page every stale or unknown demo link lands on.
http.createServer((req, res) => {
  if (req.url === "/healthz") { res.writeHead(200); return res.end("ok") }
  res.writeHead(410, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Demo expired</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222">
<h1 style="font-size:1.5rem">This demo has expired</h1>
<p>Demo links last while you use them and reset after a while without activity.
Start a new one from the page you came from.</p></body>`)
}).listen(CFG.expiredPort, () => log(`expired page on :${CFG.expiredPort}`))

let running = false
async function loop() {
  if (running) return
  running = true
  try { await tick() } catch (e) { log("tick failed:", e.message) } finally { running = false }
}
log(`sandbox agent for provider ${CFG.provider}`)
await writeRoutes([])
setInterval(loop, CFG.tick)
loop()
