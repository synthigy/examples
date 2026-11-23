// The control engine's data side, once: deploy the Sandbox dataset, make the
// two roles with their grants, and the provider this machine plays.
// setup-local.sh runs it (with the temporary setup client) and then creates
// the agent's and the test client's OAuth clients with these roles.
import { readFileSync } from "node:fs"
import { createClient } from "../../movies/js/node_modules/@synthigy/sdk/src/index.js"

const root = new URL("../../", import.meta.url)
const secret = readFileSync(new URL(".setup.env", import.meta.url), "utf8").match(/SETUP_SECRET=(\S+)/)[1]
const c = createClient({
  endpoint: process.env.SYNTHIGY_ENDPOINT ?? "http://localhost:7895",
  clientId: "sandbox-setup", clientSecret: secret,
})

// The entity xids are the model's own ids (datasets/sandbox.dataset.json).
const PROVIDER = "FzKjMALpoZgmkucMqD6Bsi", CONTAINER = "8ZavHwHgFuRPvbxASyfyKG", LOG = "2Tv8RiMyNHvfuE8n1DQJaQ"
const ref = (...xids) => xids.map((xid) => ({ xid }))

const schema = await c.schema()
if (!schema.entities?.sandbox_provider) {
  const ack = await c.deploy(readFileSync(new URL("datasets/sandbox.dataset.json", root), "utf8"))
  console.log(`deployed Sandbox ${ack.version ?? ""}`)
} else console.log("Sandbox already deployed")

const role = async (name, description, grants) => {
  const [have] = await c.query("user_role (name = ?n:string)\n  xid", { n: name })
  await c.stack("user_role", { ...(have ? { xid: have.xid } : {}), name, description, active: true, ...grants })
  console.log(`role ${name}`)
}
// The agent owns all three: every operation, and past RLS.
await role("Sandbox Agent", "The sandbox agent on a provider: runs the slots.",
  { owned_entities: ref(PROVIDER, CONTAINER, LOG) })
// A client (the website backend) files requests and reads them back; RLS
// narrows it to its own requests and the slots assigned to it.
await role("Sandbox Client", "Asks for demo slots and reads their URLs.",
  { create_entities: ref(LOG), read_entities: ref(LOG, CONTAINER) })

const provider = {
  name: process.env.PROVIDER ?? "local-1",
  domain: process.env.DOMAIN ?? "localhost:8088",
  status: "ACTIVE",
  slot_prefix: "x", slot_from: 8101, slot_to: 8105,
  pool_size: Number(process.env.POOL_SIZE ?? 2),
  image: process.env.IMAGE ?? "synthigy-examples:playground",
  idle_timeout_minutes: Number(process.env.IDLE_MINUTES ?? 2),
  max_lifetime_minutes: Number(process.env.MAX_MINUTES ?? 5),
}
const [have] = await c.query("sandbox_provider (name = ?n:string)\n  xid", { n: provider.name })
await c.stack("sandbox_provider", { ...(have ? { xid: have.xid } : {}), ...provider })
console.log(`provider ${provider.name}: ${provider.slot_prefix}${provider.slot_from}–${provider.slot_to}, pool ${provider.pool_size}, ${provider.image}`)
c.close()
