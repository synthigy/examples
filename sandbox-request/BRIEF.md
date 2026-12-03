# Brief: the "Try Synthigy" slot request app

You are building a small public web app where a visitor asks for a personal
Synthigy sandbox, gets it for 15 minutes, and sees how to use it. Read this
whole brief before writing code.

## Where it fits

Three separate Apps run on one Synthigy engine at `https://sandbox.neyho.com`:

| App | Directory | Job |
|---|---|---|
| `examples-tenant` | `tenant/` | one whole Synthigy with the example apps inside; each client is a slot (julia, oskar, ...) on `<slot>.sandbox.neyho.com` |
| `provisioner` | `provisioning/` | lends slots, wipes them when a lease ends; private HTTP API |
| **`sandbox-request`** | **`sandbox-request/`** (this) | the public page a visitor uses; calls the provisioner |

Keep them apart. This app never talks to the Synthigy engine for slots, never
wipes or creates anything itself, and contains no provisioning logic. It is a
thin, friendly front over the provisioner API below.

## The provisioner API (already running)

Base URL: `https://provisioner.sandbox.neyho.com`. Every call except
`/health` needs `Authorization: Bearer <PROVISIONER_TOKEN>`. The token is a
secret: call the API **only from your server**, never from the browser.

| | Body | Answer |
|---|---|---|
| `POST /leases` | `{"email"?: string, "ip"?: string}` (the visitor's address; the provisioner keeps it in its history) | `201` lease, or `503 {"detail": {"error": "no_free_slot", "retry_after": 60}}` when every slot is taken or being wiped |
| `GET /leases/{lease_id}` | | `200` lease, or `404` once it has ended |
| `DELETE /leases/{lease_id}` | | `204`; the visitor ends their sandbox early |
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

Full details: `provisioning/README.md`.

## What the visitor experiences

1. **Start page.** What Synthigy is in two lines, what they get (a private
   Synthigy with four example apps and its admin console), for how long (15
   minutes, then everything is erased), and one button: *Start my sandbox*. An
   optional email field. A line saying the sandbox is shared with nobody and
   wiped afterwards, so they should not put real data in it.
2. **Asking.** On submit your server calls `POST /leases` with the email and
   the visitor's IP.
   - `201`: store `lease_id` in an HttpOnly, Secure, SameSite=Lax cookie and go
     to the sandbox page.
   - `503`: show "all sandboxes are busy", and retry automatically after
     `retry_after` seconds (with a visible countdown), or let them leave their
     email. Do not hammer the API.
   - anything else: a plain error and a retry button.
3. **Sandbox page** (reads the lease with `GET /leases/{id}` on every load):
   - a countdown to `expires_at`, ticking in the browser;
   - a big link to `urls.landing` (the examples overview), and a card per
     example from `urls.apps` (movies, chat, project management, music) with a
     one-line description each;
   - the admin console `urls.console` with `admin.username` and
     `admin.password`, each with a copy button; the password hidden until
     clicked;
   - *End my sandbox now* (`DELETE`), with a confirmation;
   - when the countdown ends, or the API answers `404`, clear the cookie and
     show "your sandbox has been erased" with a button to start a new one.
4. **Coming back.** A visitor with a live lease cookie lands straight on the
   sandbox page instead of asking for a second one.

## Abuse limits

- At most one live lease per browser (the cookie) and per IP: before
  `POST /leases`, remember IPs with a live lease in memory until its
  `expires_at`. Behind the engine's proxy, the visitor's address is the first
  entry of `X-Forwarded-For`.
- A simple rate limit on the start button (e.g. 3 requests per IP per 10
  minutes).
- Optional: Cloudflare Turnstile on the start form, its secret as another
  variable. Make it switchable, off by default.

No database. Memory is enough: a restart only forgets the IP limits, and the
lease itself lives in the provisioner.

## Running as a Synthigy App

Read the engine's Apps documentation first: `synthigy docs apps`, or the
Studio MCP `engine_docs` with id `apps`. The constraints that matter:

- Manifest at `apps/sandbox-request.app.json`, `kind: "service"`,
  `rootDir: "sandbox-request"`, a `buildCommand` that leaves a linux/amd64
  image archive (`docker build --platform linux/amd64 ... && docker save -o
  out/sandbox-request.tar ...`), `healthCheckPath`, small `resources`
  (e.g. 128 MB, 250m). Look at `apps/provisioner.app.json` and
  `apps/landing.app.json` for the shape.
- It listens on `PORT` (8080), runs as user 65532 on a read-only root,
  writes only to `/tmp`, and must answer its health check within 60 s.
- Its address is its client's name on the engine:
  client `try` → `https://try.sandbox.neyho.com`.
- Settings are App variables, never in the image or the manifest:
  `PROVISIONER_URL` (`https://provisioner.sandbox.neyho.com`) and
  `PROVISIONER_TOKEN` (sensitive). Read them from the environment.

Deploying (the human runs these, on the server, from the repo):

```sh
synthigy iam add-client try --id try --type confidential --api Synthigy --role "App Program"
synthigy app deploy sandbox-request
synthigy app var set try PROVISIONER_URL=https://provisioner.sandbox.neyho.com
synthigy app var set try PROVISIONER_TOKEN=<token> --sensitive
# then restart it (Studio) so it reads them
```

## Stack and look

Your choice of language; keep it small. A single server-rendered app is
enough (e.g. Node with no framework, or Python FastAPI, or Go). The look
should match the examples: reuse `shared/theme.css` and the landing page
`landing/index.html` for colours, type and spacing, and link back to the
examples landing. Dark theme first, works on a phone.

## Developing locally

Write a tiny fake provisioner (a few lines, same routes and JSON shapes,
leases of 2 minutes, `503` when a flag is set) and develop against it, so you
never take real slots. Test against the real one only at the end, with a token
the human gives you, and end every lease you start (`DELETE`).

## Done when

- A visitor gets a sandbox in one click and lands on a page with working links
  and credentials.
- Reload keeps them on their sandbox; a second tab or a second request from
  the same IP does not take another slot.
- When all slots are busy, the page says so and retries on its own.
- At expiry, or after *End now*, the page says the sandbox is gone and offers a
  new one.
- The token never reaches the browser (check the page source and network
  tab).
- `synthigy app deploy sandbox-request` builds and starts it, and it answers on
  `https://try.sandbox.neyho.com`.
- A short `sandbox-request/README.md`: what it is, its variables, how to run it
  locally against the fake provisioner, how to deploy.

Commit messages short, one line. Do not change `tenant/`, `provisioning/` or
the examples; if the API lacks something you need, write down what and why
instead of working around it.
