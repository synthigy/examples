# Provisioner

Lends a visitor one slot of the `examples-tenant` App (a whole Synthigy with the
examples inside, on `<slot>.sandbox.neyho.com`) for a limited time, then wipes it
(`app-hard-reset`) and puts it back in the pool with a new admin password.

It is an App of its own, beside the tenant App, with its own client. It knows
nothing about the examples, and the tenant image knows nothing about leases.

```
sandbox.neyho.com (outer engine)
├── App examples-tenant      the examples (tenant/), one client per slot
│     ├── julia, oskar, ...  slots: clients the group "Sandbox Operators" administers
│     └── frank, lujan       not administered by it: never touched, whatever the provisioner's rights
├── App provisioner          this directory, client "provisioner"
└── dataset Sandbox          Sandbox Slot, Sandbox Lease, Sandbox Refusal
```

## Where the state lives

| | |
|---|---|
| the engine's `app-state` | is the slot running, which version, since when: read every tick, never copied |
| **Sandbox Slot** | what the provisioner does with it: `in_pool`, `phase`, `phase_since`, `current_lease`, `last_error` |
| **Sandbox Lease** | every lease (slot, email, IP, started, expires, ended, end reason), kept after it ends |
| **Sandbox Refusal** | every request turned away because no slot was free |
| the slot's variables | `TENANT_ADMIN_USER`, `TENANT_ADMIN_PASSWORD`: the tenant's superuser, read by its `start.sh` at boot |

The password is a plain (not sensitive) variable: the provisioner reads it back
to hand it to the visitor. It guards a throwaway slot for 15 minutes, and only
the App's owners and admins can read it.

## The pool

```
  off ──switch on──▶ warming ──ready──▶ ready ──lease──▶ leased
   ▲                   ▲                  │                 │
   └──── surplus ──────┼──────────────────┘                 │ expired / ended
                       └──── wiping ◀───────────────────────┘
```

| Phase | |
|---|---|
| `off` | switched off (`oauth_client.active = false`): no memory, only its volume |
| `warming` | running, not yet answering everywhere |
| `ready` | clean, a new admin password: lent at once |
| `leased` | a visitor's, until `expires_on` |
| `wiping` | `app-hard-reset` asked; asked again after `RESET_RETRY_SECONDS` if it did not start |
| `error` | warming took longer than `WARM_TIMEOUT_SECONDS`; wiped again after `ERROR_RETRY_SECONDS` |

The warm pool is not a list: it is the slots in `ready`. Every tick the
provisioner keeps `WARM_POOL` slots ready or on their way (switching `off`
ones on), never more than `MAX_RUNNING` running, and switches surplus ready
slots off. A slot with `in_pool = false` (set it in the data) finishes its
lease, is wiped and stays off.

A slot counts as ready once its engine has run `READY_AFTER_SECONDS` and (with
`PROBE=1`) the engine and every example answer over HTTPS.

A client of the tenant App the provisioner sees for the first time gets a
Sandbox Slot, in the pool, and is wiped once, so its password is known from
then on.

## The dataset

```sh
synthigy exec -- python3 provisioning/deploy_dataset.py   # the newest provisioning/Sandbox@*.json
```

Then, in Studio on that engine: the role **Sandbox Provisioner** with create,
read and update on `Sandbox Slot`, `Sandbox Lease` and `Sandbox Refusal`, held
by the user `provisioner`.

## API

Every route but `/health` needs `Authorization: Bearer $PROVISIONER_TOKEN`.

| | | |
|---|---|---|
| `POST /leases` | `{"email"?: str, "ip"?: str}` | `201` lease, or `503 {"detail": {"error": "no_free_slot", "retry_after": 60}}` |
| `GET /leases/{id}` | | `200` lease, or `404` once it ended |
| `DELETE /leases/{id}` | | `204`; the slot is wiped now |
| `GET /slots` | | every slot: `slot`, `phase`, `in_pool`, `phase_since`, `status`, `url`, `expires_at`, `last_error` |
| `GET /drain` | | `{"draining_until", "leased", "rollout": {"done", "failed", "slots": [...]}}` |
| `POST /drain` | `{"minutes"?: int}` | no new leases until then (default 60, at most 180): `503 {"detail": {"error": "draining", "retry_after": 120}}` |
| `DELETE /drain` | | `204`; leasing again |
| `GET /health` | | `200` |

A lease:

```json
{
  "lease_id": "i_bpvwh9n-tIUBRt",
  "slot": "julia",
  "started_at": "2026-12-03T11:07:26Z",
  "expires_at": "2026-12-03T11:22:26Z",
  "urls": {
    "landing": "https://landing.julia.sandbox.neyho.com/",
    "console": "https://julia.sandbox.neyho.com/console",
    "engine": "https://julia.sandbox.neyho.com",
    "apps": {
      "movies-js": "https://movies-js.julia.sandbox.neyho.com/",
      "chat": "https://chat.julia.sandbox.neyho.com/",
      "project-management": "https://project-management.julia.sandbox.neyho.com/",
      "music-py": "https://music-py.julia.sandbox.neyho.com/"
    }
  },
  "admin": {"username": "admin", "password": "..."}
}
```

## Drain, for a rollout

A deploy of `examples-tenant` restarts every slot, one after another, leased
ones too. CI (`.github/workflows/sandbox.yml`) first drains: no new leases,
the running ones end as usual. Once `GET /drain` says `"leased": 0` it deploys,
waits until `"rollout"` is `"done"` (each switched-on slot runs the active
version) or `"failed"`, then `DELETE /drain`. CI's deployer may not read the
App's clients, so `synthigy app deploy` does not wait for them; the provisioner does. The drain lives in memory and ends on its own, so a CI
run that dies never leaves the sandbox closed; a provisioner restart ends it too.

## Variables

| Variable | Default | |
|---|---|---|
| `PROVISIONER_TOKEN` | (required) | the bearer token callers send; sensitive |
| `LEASE_MINUTES` | `15` | |
| `TENANT_APP` | `examples-tenant` | |
| `SLOT_ADMIN_USER` | `admin` | |
| `READY_APPS` | `landing,movies-js,chat,project-management,music-py` | probed before a slot counts as ready |
| `WARM_POOL` | `2` | slots kept ready |
| `MAX_RUNNING` | `40` | slots running at once, leased included: the server's memory |
| `READY_AFTER_SECONDS` | `60` | |
| `PROBE` | `1` | `0` trusts `READY_AFTER_SECONDS` alone |
| `TICK_SECONDS` | `15` | |
| `RESET_RETRY_SECONDS` | `180` | a wipe whose slot has not restarted by then is asked for again |
| `WARM_TIMEOUT_SECONDS` | `600` | |
| `ERROR_RETRY_SECONDS` | `600` | |

## Setting it up

An admin, from the repo on the server (where the tenant image was packed):

```sh
synthigy iam add-client provisioner --id provisioner --type confidential --api Synthigy --role "App Program"
synthigy app deploy provisioner
synthigy exec -- python3 provisioning/setup.py      # its group: owner of the tenant App
synthigy app var set provisioner PROVISIONER_TOKEN=<token> --sensitive
synthigy app var set provisioner WARM_POOL=2
# restart it (Studio, or app-restart) so it reads them
```

Its service user also needs, in Studio:

- the **App Developer** role itself: `app-hard-reset` is for the App's owners
  and admins only, and the group alone does not count;
- the **Sandbox Provisioner** role (see *The dataset*).

## Adding slots

```sh
synthigy exec -- python3 provisioning/add_slot.py julia mila
```

Creates the client, sets the limits (2048 MB, 2000m, 10 GB volume) and the
relaxed sandbox, an admin password, lets the provisioner's group administer it,
and starts the tenant App's active image on it. The provisioner adopts it at
its next tick.
