# sandbox-request: the "Try Synthigy" page

The public page where a visitor asks for a sandbox: one click, and the
[provisioner](../provisioning/README.md) lends them a slot of `examples-tenant`
(a whole Synthigy with the four examples) for 15 minutes. The page then shows
the examples' links, the admin console login and a countdown, and lets them end
it early.

```
sandbox.neyho.com (outer engine)
├── App examples-tenant   the examples, one client per slot
├── App provisioner       lends slots and wipes them (private API)
└── App sandbox-request   this page, client "try" -> https://try.sandbox.neyho.com
```

It is a thin front over the provisioner's API: one Node file (`server.mjs`), no
dependencies, no database. The lease lives in the provisioner; its id lives in
an HttpOnly cookie. The provisioner token stays on the server: the browser only
receives HTML, plus a yes/no from `/status`.

## What it does

| | |
|---|---|
| `GET /` | no cookie: the start page. With a live lease: the sandbox page (links, credentials, countdown, *End now*). A lease that has ended: "your sandbox has been erased" and the start form |
| `POST /start` | asks the provisioner for a lease. `201`: cookie, then `/`. `503 no_free_slot`: a "busy" page that retries on its own after `retry_after` (plus a few random seconds) |
| `POST /end` | ends the lease (`DELETE`), clears the cookie |
| `GET /status` | `{live, remaining}` for the open sandbox page, polled every 30 s, so a sandbox ended in another tab is noticed |
| `GET /health` | `200 ok` |

Limits, all in memory (a restart forgets them; leases are unaffected):

- one live lease per browser (the cookie) and per IP (the first
  `X-Forwarded-For` entry), until its `expires_at`: another browser on that IP
  is handed the same lease (cookie, then the sandbox page), not a new one;
- `RATE_LIMIT` starts per IP per `RATE_WINDOW_MINUTES` (3 per 10 by default;
  "busy" answers don't count, failures do);
- once the provisioner says "no free slot", nobody asks again before its
  `retry_after`, so a room full of waiting tabs costs one call per minute;
- POSTs whose `Origin` is another site are refused;
- optional Cloudflare Turnstile on the start form.

## Variables

Set them as App variables (`synthigy app var set try NAME=value`), never in the image.

| Variable | Default | |
|---|---|---|
| `PROVISIONER_URL` | `https://provisioner.sandbox.neyho.com` | |
| `PROVISIONER_TOKEN` | (required) | the provisioner's bearer token; **sensitive** |
| `LEASE_MINUTES` | `15` | only what the start page says; the provisioner decides the real length |
| `RATE_LIMIT` / `RATE_WINDOW_MINUTES` | `3` / `10` | starts per IP per window |
| `EXAMPLES_URL` | `https://github.com/synthigy/examples` | the "just looking?" link on the start page |
| `TURNSTILE` | `0` | `1` turns Turnstile on (needs both keys below) |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET` | | Cloudflare Turnstile keys; the secret is sensitive |
| `COOKIE_SECURE` | `1` | `0` only for plain-http local testing outside `localhost` |
| `PORT` | `8080` | set by the engine |

## Running locally

Against the fake provisioner, so no real slot is ever taken:

```sh
node sandbox-request/dev/fake-provisioner.mjs        # :8090, token "dev", slots julia+oskar, 2-minute leases
PROVISIONER_URL=http://localhost:8090 PROVISIONER_TOKEN=dev \
  node sandbox-request/server.mjs                     # http://localhost:8080
```

The fake one takes `FAKE_SLOTS`, `FAKE_LEASE_SECONDS` and `FAKE_BUSY=1`, and
`curl -X POST 'localhost:8090/_busy?on=1'` (or `on=0`) flips "everything busy"
while it runs. Every request from your machine is one IP, so after a start the
second browser opens the same sandbox; send a different
`X-Forwarded-For` to act as another visitor.

To try the real provisioner, point `PROVISIONER_URL` at it with a real token,
and end every sandbox you start.

## Deploying

From the repo, on the server (the image is built from the repo root, because
the page serves `shared/theme.css`; the same as `apps/landing.app.json`):

```sh
synthigy iam add-client try --id try --type confidential --api Synthigy --role "App Program"
synthigy app deploy sandbox-request
synthigy app var set try PROVISIONER_URL=https://provisioner.sandbox.neyho.com
synthigy app var set try PROVISIONER_TOKEN=<token> --sensitive
# restart it (Studio, or app-restart) so it reads them
```

It answers on `https://try.sandbox.neyho.com`.

## What the provisioner API does not offer (yet)

- **A waiting list.** When every slot is busy, the visitor's email only travels
  with their next request; nobody is told when a slot frees up. A
  `POST /waitlist {email}` (or a "notify me" flag on the 503) would let the
  provisioner write to them when a slot is ready.
- **A free-slot count.** `GET /slots` exists but lists every slot by name, URL and phase, more than a public page should repeat, so
  this page does not call it. A public `{free, total, next_free_at}` would let
  the start page say "2 of 10 free" or "next one in about 4 minutes" up front.

## Notes

- The IP limit trusts the first `X-Forwarded-For` entry, as the engine's proxy
  sets it. If a proxy in front ever appends instead of replacing, a visitor
  could pick their own "IP"; the cookie limit, the rate limit and Turnstile
  still apply.
