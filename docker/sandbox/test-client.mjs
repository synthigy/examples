// Plays the website backend: asks the control engine for a demo slot and
// prints its URL once the agent has assigned one.
//
//   node test-client.mjs            (credentials from .env next to this file)
//
// The request is a Sandbox Log row (event REQUESTED). RLS lets this client
// read only its own requests, and a slot only while it is assigned to it.
import { readFileSync } from "node:fs"
import { createClient } from "../../movies/js/node_modules/@synthigy/sdk/src/index.js"

const env = Object.fromEntries(
  readFileSync(new URL(".env", import.meta.url), "utf8").split(/\r?\n/)
    .filter((l) => /^\w+=/.test(l)).map((l) => l.split(/=(.*)/s).slice(0, 2)))

// XSQL wants the root in the first column: strip the indent of a template.
const dedent = (parts, ...vals) => {
  const lines = String.raw({ raw: parts }, ...vals).split(/\r?\n/).filter((l) => l.trim())
  const pad = Math.min(...lines.map((l) => l.match(/^ */)[0].length))
  return lines.map((l) => l.slice(pad)).join("\n")
}

const client = createClient({
  endpoint: process.env.TEST_ENDPOINT ?? "http://localhost:7895",
  clientId: env.TEST_CLIENT_ID ?? "sandbox-test-backend",
  clientSecret: env.TEST_CLIENT_SECRET,
})

const t0 = Date.now()
const req = await client.stack("sandbox_log",
  { event: "REQUESTED", level: "INFO", message: "Try demo (test-client)" }, { returning: true })
console.log(`requested ${req.xid}`)

for (;;) {
  const [row] = await client.query(dedent`
    sandbox_log (xid = ?xid:string)
      xid
      level
      message
      ->container
        slot
        url
        status
        expires_at
  `, { xid: req.xid })
  const slot = row?.container
  if (slot?.url) {
    console.log(`slot ${slot.slot} in ${((Date.now() - t0) / 1000).toFixed(1)} s: ${slot.url}`)
    console.log(`expires at the latest ${slot.expires_at}`)
    break
  }
  if (row?.level === "ERROR") { console.log(`refused: ${row.message}`); process.exitCode = 1; break }
  if (Date.now() - t0 > 40_000) { console.log("no answer in 40 s — is the agent running?"); process.exitCode = 1; break }
  await new Promise((r) => setTimeout(r, 500))
}
client.close()
