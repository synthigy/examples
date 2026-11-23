# Demo image

One image that boots one Synthigy engine, every example at once, the
examples landing page and a reverse proxy in front of all of it. It is the
blueprint for the hosted sandbox slots.

```bash
docker build -f docker/Dockerfile -t synthigy-examples .
docker run --rm -p 8080:80 synthigy-examples
```

Then open <http://localhost:8080>. Everything is on that one host
(`ROUTING=path`, the default):

| Path | What |
|---|---|
| `/` | the landing page |
| `/movies/` | Movies (JavaScript) — starts empty; its guide deploys and imports |
| `/chat/` | Chat (Clojure) |
| `/projects/` | Project Management (Go) |
| `/music/` | Music (Python) — sign in as `admin` / `admin` |
| `/console` | the engine's console — `admin` / `admin` |
| everything else | the engine itself: sign-in, `/data`, `/oauth`, the tools' API |

With `ROUTING=host` each app gets its own host instead (`movies.localhost:8080`
and so on; every `*.localhost` name resolves to your own machine in Chrome,
Edge and Firefox).

## What is in it

| | |
|---|---|
| Engine | the public `synthigy-sqlite` release jar (`SYNTHIGY_VERSION`, sha256-checked), on Temurin 21 |
| Movies | the JavaScript port: the most complete one, with the guided deploy and import |
| Chat, Project Management, Music | their only ports: Clojure (babashka), Go (compiled), Python |
| Proxy | `docker/router.mjs` routing by path (Caddy by host name with `ROUTING=host`); SSE is never buffered |
| Landing page | `landing/`, served as static files |

The `synthigy` CLI is not in the image: its Linux build is not published.
`docker/lib.sh` starts the engine from its jar (every module, through its
lifecycle), and creates the demo account and clients with the engine's own
`synthigy.ops`. Every script here passes its client credentials explicitly:
nothing relies on `synthigy exec` supplying a token.

## Fresh on every start

`docker/seed.sh` runs **at build time**: it starts the engine once, adds
`admin`/`admin` and every example's client, seeds the examples (one cast,
Alice, Bob, Charlie and Diana, shared by Chat and Project Management),
generates each one's typed ops, builds the Go BFF, and keeps the engine's
database as `docker/snapshot`.

`docker/start.sh` runs **on every container start**: it copies that snapshot
into place, starts the engine and the four BFFs, points the OAuth clients at
the public host names (`docker/urls.py`), writes the landing page with links
to them and starts Caddy. Nothing persists between containers, and a start
takes seconds, not a re-seed.

If any process exits, the container exits with it: a sandbox slot is replaced,
not left half-working.

## Configuration

| Variable | Default | |
|---|---|---|
| `PUBLIC_HOST` | `localhost:8080` | the host visitors use, with its port if any |
| `PUBLIC_SCHEME` | `http` | `https` behind a proxy that terminates TLS |
| `HOST_PATTERN` | `{app}.{host}` | with `ROUTING=host`, each app's host; `{app}` is movies, chat, projects, music, engine or console |
| `ROUTING` | `path` | `path` puts everything on `PUBLIC_HOST` (below); `host` gives each app its own host from `HOST_PATTERN` |
| `SYNTHIGY_JAVA_OPTS` | `-Xmx768m` | the engine's JVM flags |

On the sandbox, with one wildcard certificate for `*.sandbox.synthigy.com`
and a visitor slot `ab12`:

```bash
docker run -e ROUTING=host -e PUBLIC_HOST=ab12.sandbox.synthigy.com -e PUBLIC_SCHEME=https \
           -e HOST_PATTERN='{app}-{host}' …
```

gives `ab12.sandbox.synthigy.com` for the landing page and
`movies-ab12.sandbox.synthigy.com` and so on for the rest, every one of them
one label deep, so the one certificate covers them all. The proxy in front
only has to send every one of those names to the slot's port 80, with the
`Host` header intact.

### One host: `ROUTING=path` (the default)

A tunnel that gives one name and no subdomains (free ngrok) cannot carry
`movies.<host>`. With `ROUTING=path` everything lives on `PUBLIC_HOST`:

| Path | What |
|---|---|
| `/` | the landing page |
| `/movies/`, `/chat/`, `/projects/`, `/music/` | the examples |
| `/console` | the engine's console — `admin` / `admin` |
| everything else | the engine itself: `/oauth`, `/login`, `/data` |

```bash
docker run --rm -p 8080:80 synthigy-examples      # http://localhost:8080
# shared through a tunnel: PUBLIC_HOST is the tunnel's name
docker run --rm -p 8080:80 \
           -e PUBLIC_HOST=<name>.ngrok-free.app -e PUBLIC_SCHEME=https synthigy-examples
ngrok http 8080 --url https://<name>.ngrok-free.app
```

Caddy is replaced by `docker/router.mjs`. The examples are unchanged and
still think they own a host's root: the router strips their prefix on the
way in and adds it to what they send the browser — the URL-shaped spots in
HTML and SSE (`href`, `src`, `action`, `@get`/`@post`, `location=`,
`pushState`, the tools' config), `Location` headers and cookie paths. Their
shared scripts read the prefix from `window.SYNTHIGY_BASE`, which the router
sets. A page that builds a URL some other way needs the same treatment.

The free ngrok plan shows every new browser a warning page first ("Visit
Site", once per browser for a week) and allows 20,000 requests a month.

The engine's session cookie is `Secure`, so outside `*.localhost` serve it
over **https**: on plain http to any other host (a LAN address, say) the
browser drops the cookie and signing in to the console or an app goes round
in circles.

## Inside a running container

| | |
|---|---|
| Logs | `/var/log/examples/<engine, movies, music, projects, chat>.log`, and all of them on stdout with a `[name]` prefix |
| Engine data | `/var/lib/synthigy/db` (the copied snapshot) |
| Ports | engine 7887, movies 5174, music 5175, projects 5176, chat 5177; only Caddy's 80 is exposed |

The engine's encryption key is made at build time and kept in the image
(`docker/engine.key`), because the snapshot's encrypted values only open with
it. That is fine for throwaway demo slots and nothing else: do not run real
data on this image.
