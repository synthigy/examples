// A stand-in for the provisioner, for developing sandbox-request without
// taking real slots: the same routes and JSON shapes, short leases, no wipes.
//
//   node sandbox-request/dev/fake-provisioner.mjs      # http://localhost:8090, token "dev"
//
//   FAKE_SLOTS=julia,oskar   slots to lend (all taken -> 503)
//   FAKE_LEASE_SECONDS=120   lease length
//   FAKE_BUSY=1              answer every POST /leases with 503
//   POST /_busy?on=1|0       flip FAKE_BUSY while it runs (no token needed)
//   POST /_drain?on=1|0      as the real one's drain: new leases get 503 "draining"
import http from "node:http"
import { randomBytes } from "node:crypto"

const PORT = Number(process.env.FAKE_PORT ?? 8090)
const TOKEN = process.env.PROVISIONER_TOKEN ?? "dev"
const SLOTS = (process.env.FAKE_SLOTS ?? "julia,oskar").split(",").map((s) => s.trim()).filter(Boolean)
const LEASE_SECONDS = Number(process.env.FAKE_LEASE_SECONDS ?? 120)
let busy = process.env.FAKE_BUSY === "1"
let draining = false

const leases = new Map() // lease_id -> lease

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
const sweep = () => { for (const [id, l] of leases) if (Date.parse(l.expires_at) <= Date.now()) leases.delete(id) }

function lease(slot, email) {
  const now = Date.now()
  const app = (name) => `https://${name}.${slot}.sandbox.neyho.com/`
  return {
    lease_id: randomBytes(12).toString("base64url"),
    slot, email,
    started_at: iso(now),
    expires_at: iso(now + LEASE_SECONDS * 1000),
    urls: {
      landing: app("landing"),
      console: `https://${slot}.sandbox.neyho.com/console`,
      engine: `https://${slot}.sandbox.neyho.com`,
      apps: {
        "movies-js": app("movies-js"),
        chat: app("chat"),
        "project-management": app("project-management"),
        "music-py": app("music-py"),
      },
    },
    admin: { username: "admin", password: randomBytes(9).toString("base64url") },
  }
}

const send = (res, status, body) => {
  res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" })
  res.end(body === undefined ? undefined : JSON.stringify(body))
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x")
  let body = ""
  for await (const chunk of req) body += chunk
  console.log(req.method, url.pathname)
  sweep()

  if (url.pathname === "/health") return send(res, 200, { ok: true })
  if (url.pathname === "/_drain" && req.method === "POST") {
    draining = url.searchParams.get("on") === "1"
    return send(res, 200, { draining })
  }
  if (url.pathname === "/_busy" && req.method === "POST") {
    busy = url.searchParams.get("on") === "1"
    return send(res, 200, { busy })
  }
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(res, 401, { detail: "unauthorized" })

  if (url.pathname === "/leases" && req.method === "POST") {
    const taken = new Set([...leases.values()].map((l) => l.slot))
    const free = SLOTS.find((s) => !taken.has(s))
    if (draining) return send(res, 503, { detail: { error: "draining", retry_after: 20 } })
    if (busy || !free) return send(res, 503, { detail: { error: "no_free_slot", retry_after: 20 } })
    const email = (() => { try { return JSON.parse(body || "{}").email } catch { return undefined } })()
    const l = lease(free, email)
    leases.set(l.lease_id, l)
    const { email: _, ...out } = l
    return send(res, 201, out)
  }
  const m = url.pathname.match(/^\/leases\/([^/]+)$/)
  if (m) {
    const l = leases.get(decodeURIComponent(m[1]))
    if (req.method === "GET") {
      if (!l) return send(res, 404, { detail: "no such lease, or it has ended" })
      const { email: _, ...out } = l
      return send(res, 200, out)
    }
    if (req.method === "DELETE") {
      leases.delete(decodeURIComponent(m[1]))
      return send(res, 204)
    }
  }
  send(res, 404, { detail: "not found" })
}).listen(PORT, () => console.log(`fake provisioner on http://localhost:${PORT} (token "${TOKEN}", slots ${SLOTS.join(", ")}, leases ${LEASE_SECONDS}s)`))
