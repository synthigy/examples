# Sandbox: demo slots, locally

The hosted sandbox on one machine: a control engine with the slots' state,
an agent that runs them, and Traefik in front. On the Hetzner box the same
pieces run with a real domain and TLS; here everything is `*.localhost`.

```
browser ──▶ Traefik :8088 ──▶ slot-x8101 … slot-x8105   (the demo image, ROUTING=path)
                 ▲ routes (file)        ▲ docker start / restart / stop
                 └──────── agent ───────┴── socket proxy
                             │ OAuth (Sandbox Agent)
                             ▼
                 control engine :7895   (Sandbox Provider / Container / Log)
                             ▲ OAuth (Sandbox Client)
                 test-client.mjs  — plays the website backend
```

## Run it

```bash
cd docker/sandbox
./setup-local.sh                 # control engine in control/, dataset, roles, provider, clients → .env
docker compose up -d --build     # Traefik, socket proxy, agent; the agent warms the pool (~50 s)
node test-client.mjs             # ask for a slot: prints its URL in ~2 s
```

Open the printed `http://demo-x81NN-<random>.localhost:8088` in Chrome, Edge or
Firefox (they resolve `*.localhost` themselves). The control engine's console
is at <http://localhost:7895/console> (`admin` / `admin`): Sandbox Container
shows every slot, Sandbox Log what happened.

The local provider `local-1` owns slots `x8101–x8105`, keeps 2 warm and
expires a slot after **2 min** without a request or **5 min** in total, so
expiry can be watched without waiting. Change them on the provider row.

## How it works

- **Slots are fixed.** A provider owns a range of ids; each id is one
  container, `slot-<id>`, created once and then only started, restarted and
  stopped. Stopped slots use no memory.
- **A new URL on every start.** The agent writes `/run/sandbox/<id>.env`
  (`PUBLIC_HOST=demo-<id>-<random>.<domain>`) before starting the slot; the
  container reads it first, then runs the image's own `start.sh`, which
  copies a fresh database and points every app at that host. No image change.
- **Routes from a file.** The agent writes Traefik's routes
  (`/dynamic/slots.yml`): one per READY or ASSIGNED slot, plus a catch-all
  that answers 410 "This demo has expired". A link from an earlier visit has
  no route any more.
- **Requests are Log rows.** A client creates a Sandbox Log with
  `event: REQUESTED`; the agent assigns a READY slot, sets `assigned_to` to the
  requester and links the request to the slot. RLS lets the client read its
  own requests, and a slot only while it is assigned to it.
- **Activity** is Traefik's request counter per slot (Prometheus metrics);
  the agent writes `last_activity` at most once a minute.

## Not here yet

- The agent polls every 3 s; the SDK's `watch()` could wake it on a new
  request instead.
- `sandbox-setup`, the SUPERUSER client the setup uses, cannot be removed
  (its rows reference its service user). Local only.
- TLS and DNS (`*.sandbox.synthigy.com`, DNS-01) and the 100-slot load test
  belong to the server.
