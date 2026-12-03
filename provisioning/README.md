# Provisioner

Lends a visitor one slot of the `examples-tenant` App (a whole Synthigy with the
examples inside, on `<slot>.sandbox.neyho.com`) for a limited time, then wipes it
(`app-hard-reset`) and puts it back in the pool with a new admin password.

It is an App of its own, beside the tenant App, with its own client. It knows
nothing about the examples, and the tenant image knows nothing about leases.

```
sandbox.neyho.com (outer engine)
├── App examples-tenant      the examples (tenant/), one client per slot
│     ├── julia, oskar, ...  managed slots (SLOTS)
│     └── frank, lujan       not in SLOTS: never touched
└── App provisioner          this directory, client "provisioner"
```

## State

All of it lives on the engine, as each slot's variables, so a restart forgets
nothing:

| Variable | |
|---|---|
| `SANDBOX_LEASE` | the current lease, JSON `{id, email, started_at, expires_at}` (type `sdk`) |
| `SANDBOX_RESET_AT` | set while a wiped slot boots again; removed once it is ready (type `sdk`) |
| `TENANT_ADMIN_USER`, `TENANT_ADMIN_PASSWORD` | the tenant's superuser; a new password per wipe, created by the tenant's `start.sh` on its first boot after it |

A slot is `ready` (free), `leased`, `resetting` or `down`. A wiped slot is
ready once its engine has started after the wipe, `READY_AFTER_SECONDS` have
passed and (with `PROBE=1`) the engine and every example answer over HTTPS.

The password is kept as a plain (not sensitive) variable: the provisioner has
to read it back to hand it to the visitor. It guards a throwaway slot for 15
minutes, and only the App's owners and admins can read it.

## History

Each lease and each refused request is also written to the **Sandbox** dataset
on this engine (`Sandbox@0.1.0.json`): `Sandbox Lease` (lease id, slot, email,
IP, started, expires, ended, end reason) and `Sandbox Refusal` (when, email, IP,
reason). Leasing never depends on it: without the dataset, or the rights on it,
a write logs a warning and the lease goes on.

```sh
synthigy exec -- python3 provisioning/deploy_dataset.py
```

Then, in Studio on that engine: create the role **Sandbox Provisioner** with
create, read and update on `Sandbox Lease` and `Sandbox Refusal`, and give it
to the user `provisioner`.

## API

Every route but `/health` needs `Authorization: Bearer $PROVISIONER_TOKEN`.

| | | |
|---|---|---|
| `POST /leases` | `{"email"?: str, "ip"?: str}` | `201` lease, or `503 {"detail": {"error": "no_free_slot", "retry_after": 60}}` |
| `GET /leases/{id}` | | `200` lease, or `404` once it ended |
| `DELETE /leases/{id}` | | `204`; the slot is wiped now |
| `GET /slots` | | every managed slot: `slot`, `phase`, `status`, `url`, `expires_at` |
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

## Variables

| Variable | Default | |
|---|---|---|
| `PROVISIONER_TOKEN` | (required) | the bearer token callers send; sensitive |
| `SLOTS` | (none) | client ids or names of the tenant App this provisioner manages |
| `LEASE_MINUTES` | `15` | |
| `TENANT_APP` | `examples-tenant` | |
| `SLOT_ADMIN_USER` | `admin` | |
| `READY_APPS` | `landing,movies-js,chat,project-management,music-py` | probed before a slot counts as ready |
| `READY_AFTER_SECONDS` | `90` | |
| `PROBE` | `1` | `0` trusts `READY_AFTER_SECONDS` alone |
| `TICK_SECONDS` | `20` | |
| `RESET_RETRY_SECONDS` | `180` | a wipe whose slot has not restarted by then is asked for again |

## Setting it up

An admin, from the repo on the server (where the tenant image was packed):

```sh
synthigy iam add-client provisioner --id provisioner --type confidential --api Synthigy --role "App Program"
synthigy app deploy provisioner
synthigy exec -- python3 provisioning/setup.py      # its group: owner of the tenant App
synthigy app var set provisioner PROVISIONER_TOKEN=<token> --sensitive
synthigy app var set provisioner SLOTS=julia,oskar
# restart it (Studio, or app-restart) so it reads them
```

Its service user also needs the **App Developer** role itself (Studio: IAM →
Roles → App Developer → add the user `provisioner`): `app-hard-reset` is for
the App's owners and admins only, and the group alone does not count.

## Adding slots

```sh
synthigy exec -- python3 provisioning/add_slot.py julia mila
```

Creates the client, sets the limits (2048 MB, 2000m, 10 GB volume) and the
relaxed sandbox, an admin password, lets the provisioner's group administer it,
and starts the tenant App's active image on it. Then add the name to `SLOTS`
and restart the provisioner.
