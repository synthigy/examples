"""Sandbox provisioner: lends a visitor one slot of the examples-tenant App for a
limited time, then wipes it, and keeps a warm pool of slots ready to lend.

A slot is a client of the tenant App (julia, oskar, ...): a whole Synthigy with
the examples inside, on <slot>.<domain>. Where its state lives:

  the engine's app-state    is it running, which version, since when: read every
                            tick, never copied
  Sandbox Slot (dataset)    what the provisioner does with it: in_pool, phase,
                            phase_since, current_lease, last_error
  Sandbox Lease (dataset)   every lease, kept after it ends
  Sandbox Refusal           every request turned away for want of a slot
  the slot's variables      TENANT_ADMIN_USER / TENANT_ADMIN_PASSWORD: the tenant's
                            superuser, read by its start.sh at boot

Phases:

  off ──switch on──▶ warming ──ready──▶ ready ──lease──▶ leased
   ▲                   ▲                  │                 │
   └──── surplus ──────┼──────────────────┘                 │ expired / ended
                       └──── wiping ◀───────────────────────┘

wiping: app-hard-reset asked, waiting for the slot to start again (asked again
after RESET_RETRY_SECONDS). warming: running, not yet answering everywhere.
ready: clean, a new admin password, lent at once. Every tick the pool is
balanced: WARM_POOL slots ready (switched on as needed), at most MAX_RUNNING
running, surplus ready slots switched off.

Which slots: every client of the tenant App this App's group administers
(add_slot.py makes them so). A new one gets a Sandbox Slot, in the pool, and is
wiped once to start from a known password.

API (all but /health need `Authorization: Bearer $PROVISIONER_TOKEN`):

  POST   /leases        {"email"?, "ip"?} -> 201 lease | 503 no free slot
  GET    /leases/{id}                     -> 200 lease | 404 (ended)
  DELETE /leases/{id}                     -> 204, the slot is wiped now
  GET    /slots                           -> every slot and its phase
  GET    /drain                           -> {"draining_until", "leased", "rollout"}
  POST   /drain {"minutes"?: int}         -> no new leases until then (default 60, at most 180)
  DELETE /drain                           -> leases again
  GET    /health                          -> 200

Drain is for a rollout of the tenant App, which restarts every slot: CI drains,
waits until no slot is leased, deploys, waits for "rollout", then ends the drain. It lives in memory
and ends on its own, so a CI run that dies never leaves the sandbox closed.
"""

from __future__ import annotations

import asyncio
import contextlib
import datetime as dt
import logging
import os
import secrets
import string
import urllib.error
import urllib.request
from urllib.parse import urlsplit

from fastapi import FastAPI, Header, HTTPException, Response
from pydantic import BaseModel

import synthigy

log = logging.getLogger("provisioner")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")


def env(name: str, default: str = "") -> str:
    v = os.environ.get(name, "").strip()
    return v or default


TENANT_APP = env("TENANT_APP", "examples-tenant")
# the slots are exactly the clients this group administers (add_slot.py adds them), never
# what the provisioner happens to be able to see: with wide rights it sees every client
SLOT_GROUP = env("SLOT_GROUP", "Sandbox Operators")
LEASE_MINUTES = int(env("LEASE_MINUTES", "15"))
TOKEN = env("PROVISIONER_TOKEN")
ADMIN_USER = env("SLOT_ADMIN_USER", "admin")
WARM_POOL = int(env("WARM_POOL", "2"))
MAX_RUNNING = int(env("MAX_RUNNING", "40"))
READY_APPS = [a for a in env("READY_APPS", "landing,movies-js,chat,project-management,music-py").split(",") if a]
# a slot counts as ready this long after its engine started, at the earliest
READY_AFTER = int(env("READY_AFTER_SECONDS", "60"))
# probe the engine and each example over HTTPS before calling a slot ready (0: trust READY_AFTER)
PROBE = env("PROBE", "1") != "0"
TICK = int(env("TICK_SECONDS", "15"))
RESET_RETRY = int(env("RESET_RETRY_SECONDS", "180"))
# warming longer than this is an error; an error is wiped again after ERROR_RETRY
WARM_TIMEOUT = int(env("WARM_TIMEOUT_SECONDS", "600"))
ERROR_RETRY = int(env("ERROR_RETRY_SECONDS", "600"))

V_USER, V_PASS = "TENANT_ADMIN_USER", "TENANT_ADMIN_PASSWORD"
RUNNING_PHASES = {"warming", "wiping", "ready", "leased"}


def now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def iso(t: dt.datetime) -> str:
    return t.isoformat().replace("+00:00", "Z")


def parse(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    try:
        return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def age(t: dt.datetime | None) -> float:
    return (now() - t).total_seconds() if t else 1e9


def password() -> str:
    a = string.ascii_letters + string.digits
    return "".join(secrets.choice(a) for _ in range(20))


def c():
    return synthigy.aclient()


def one(v):
    return (v[0] if v else None) if isinstance(v, list) else v


# ── reading the pool ───────────────────────────────────────────────────


LEASE_FIELDS = {"xid": None, "lease_id": None, "email": None, "started_on": None,
                "expires_on": None, "ended_on": None}


class Slot:
    """A tenant client, its app-state and its Sandbox Slot record."""

    def __init__(self, client: dict, state: dict | None, rec: dict | None):
        self.xid = client["xid"]
        self.name = client.get("name") or client.get("id")
        self.active = client.get("active")
        self.vars = {v["name"]: v for v in client.get("variables") or []}
        self.state = state or {}
        self.rec = rec or {}

    def var(self, name: str) -> str | None:
        v = self.vars.get(name)
        return v.get("value") if v else None

    @property
    def phase(self) -> str | None:
        return self.rec.get("phase")

    @property
    def since(self) -> dt.datetime | None:
        return parse(self.rec.get("phase_since"))

    @property
    def lease(self) -> dict | None:
        return one(self.rec.get("current_lease"))

    @property
    def url(self) -> str | None:
        hosts = self.state.get("hosts") or []
        return hosts[0].get("url") if hosts else None

    @property
    def status(self) -> str | None:
        return self.state.get("status")

    @property
    def started_at(self) -> dt.datetime | None:
        return parse((self.state.get("running") or {}).get("startedAt"))

    def app_url(self, app: str) -> str | None:
        if not self.url:
            return None
        u = urlsplit(self.url)
        return f"{u.scheme}://{app}.{u.netloc}/"


async def read_pool() -> list[Slot]:
    apps = await c().search(
        "app", {"name": {"_eq": TENANT_APP}},
        {"oauth_clients": {"xid": None, "id": None, "name": None, "active": None,
                           "variables": {"xid": None, "name": None, "value": None}}})
    groups = await c().search("user_group", {"name": {"_eq": SLOT_GROUP}},
                              {"administrated_clients": {"xid": None}})
    mine = {cl["xid"] for g in groups for cl in g.get("administrated_clients") or []}
    clients = [cl for a in apps for cl in a.get("oauth_clients") or [] if cl["xid"] in mine]
    if not clients:
        return []
    states = await c().exec_([{"op": "app-state", "oauth_client": cl["xid"]} for cl in clients])
    recs = await c().search("sandbox_slot", None, {
        "xid": None, "name": None, "in_pool": None, "phase": None, "phase_since": None,
        "last_error": None, "current_lease": LEASE_FIELDS})
    by_name = {r["name"]: r for r in recs}
    slots = []
    for cl, st in zip(clients, states):
        name = cl.get("name") or cl.get("id")
        slots.append(Slot(cl, st.get("data") if st.get("ok") else None, by_name.get(name)))
    return sorted(slots, key=lambda s: s.name)


# ── writing ────────────────────────────────────────────────────────────


async def op(name: str, slot: Slot) -> dict:
    """An app op (app-hard-reset, app-restart, app-state) on one slot; raises when refused."""
    res = (await c().exec_([{"op": name, "oauth_client": slot.xid}]) or [{}])[0]
    if not res.get("ok"):
        raise synthigy.SynthigyError(f"{name} on {slot.name}: {res.get('error')}", "APP_OP")
    return res.get("data") or {}


async def set_var(slot: Slot, name: str, value: str) -> None:
    have = slot.vars.get(name)
    rec = {"name": name, "value": value, "type": "environment", "sensitive": False,
           "app": {"xid": slot.xid}}
    if have:
        rec["xid"] = have["xid"]
    await c().stack("app_variable", rec)


async def set_phase(slot: Slot, phase: str, **more) -> None:
    rec = {"name": slot.name, "phase": phase, "phase_since": iso(now()), **more}
    if slot.rec.get("xid"):
        rec["xid"] = slot.rec["xid"]
    await c().stack("sandbox_slot", rec)
    log.info("%s: %s → %s%s", slot.name, slot.phase or "new", phase,
             f" ({more['last_error']})" if more.get("last_error") else "")
    slot.rec.update(rec)


async def switch(slot: Slot, on: bool) -> None:
    await c().stack("oauth_client", {"xid": slot.xid, "active": on})
    slot.active = on


# ── the lifecycle ──────────────────────────────────────────────────────


async def wipe(slot: Slot) -> None:
    """A new password, then app-hard-reset: the slot boots empty and start.sh
    creates the superuser from the variables it now has."""
    await set_var(slot, V_USER, ADMIN_USER)
    await set_var(slot, V_PASS, password())
    if not slot.active:
        await switch(slot, True)  # a reset of a switched-off client is refused
    await op("app-hard-reset", slot)
    await set_phase(slot, "wiping", last_error=None)


async def end_lease(slot: Slot, reason: str) -> None:
    lease = slot.lease
    if lease:
        await c().stack("sandbox_lease", {"xid": lease["xid"], "ended_on": iso(now()), "end_reason": reason})
    log.info("%s: lease %s (%s)", slot.name, (lease or {}).get("lease_id"), reason)
    await wipe(slot)


def probe(url: str) -> bool:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method="GET"), timeout=8) as r:
            return r.status < 500
    except urllib.error.HTTPError as e:
        return e.code < 500
    except Exception:
        return False


async def answers(slot: Slot) -> bool:
    if age(slot.started_at) < READY_AFTER:
        return False
    if not PROBE:
        return True
    urls = [slot.url.rstrip("/") + "/health"] + [slot.app_url(a) for a in READY_APPS]
    return all(await asyncio.gather(*(asyncio.to_thread(probe, u) for u in urls)))


async def adopt(slot: Slot) -> None:
    """A client seen for the first time: a Sandbox Slot for it, in the pool, wiped
    once so the provisioner knows its password from then on."""
    rec = {"xid": synthigy.new_xid(), "name": slot.name, "in_pool": True,
           "phase": "off", "phase_since": iso(now())}
    await c().stack("sandbox_slot", rec)
    slot.rec = rec
    # the lease state of the first provisioner, kept in variables
    for name in ("SANDBOX_LEASE", "SANDBOX_RESET_AT"):
        if name in slot.vars:
            await c().delete("app_variable", {"xid": slot.vars[name]["xid"]})
    log.info("%s: adopted", slot.name)
    if slot.active:
        await wipe(slot)


async def step(slot: Slot) -> None:
    """Moves one slot along its lifecycle."""
    phase, since, started = slot.phase, slot.since, slot.started_at
    if phase is None:
        await adopt(slot)
    elif phase == "leased":
        exp = parse((slot.lease or {}).get("expires_on"))
        if not exp or exp <= now():
            await end_lease(slot, "expired")
    elif phase == "wiping":
        if slot.status == "running" and started and since and started > since:
            await set_phase(slot, "warming")
        elif age(since) > RESET_RETRY:
            log.info("%s: the reset did not start, asking again", slot.name)
            await wipe(slot)
    elif phase == "warming":
        if slot.status == "running" and await answers(slot):
            await set_phase(slot, "ready")
        elif age(since) > WARM_TIMEOUT:
            await set_phase(slot, "error", last_error=slot.state.get("last_error") or "did not get ready")
    elif phase == "ready":
        if slot.status != "running":
            await set_phase(slot, "warming")
    elif phase == "off":
        if slot.active:
            await switch(slot, False)
    elif phase == "error":
        if age(since) > ERROR_RETRY:
            await wipe(slot)


async def balance(pool: list[Slot]) -> None:
    """WARM_POOL slots ready or on their way, at most MAX_RUNNING running."""
    usable = [s for s in pool if s.rec.get("in_pool")]
    running = sum(1 for s in pool if s.phase in RUNNING_PHASES)
    coming = [s for s in usable if s.phase in {"ready", "warming", "wiping"}]
    for s in [s for s in usable if s.phase == "off"][:max(0, WARM_POOL - len(coming))]:
        if running >= MAX_RUNNING:
            log.warning("pool: %d running, MAX_RUNNING reached", running)
            break
        await switch(s, True)
        await set_phase(s, "warming")
        running += 1
    ready = sorted((s for s in pool if s.phase == "ready"), key=lambda s: s.since or now())
    surplus = [s for s in ready if not s.rec.get("in_pool")] + \
              [s for s in ready if s.rec.get("in_pool")][WARM_POOL:]
    for s in surplus:
        await switch(s, False)
        await set_phase(s, "off")


lock = asyncio.Lock()


async def tick() -> None:
    async with lock:
        pool = await read_pool()
        for slot in pool:
            try:
                await step(slot)
            except Exception as e:
                log.warning("%s: %s", slot.name, e)
        await balance(pool)


async def loop() -> None:
    while True:
        try:
            await tick()
        except Exception:
            log.exception("tick failed")
        await asyncio.sleep(TICK)


# ── the API ────────────────────────────────────────────────────────────


@contextlib.asynccontextmanager
async def lifespan(_app):
    cfg = {"timeout": 30, "login_store": synthigy.MemoryLoginStore()}
    if env("SYNTHIGY_CLIENT_ID"):
        cfg |= {"client_id": env("SYNTHIGY_CLIENT_ID"), "client_secret": env("SYNTHIGY_CLIENT_SECRET")}
    synthigy.aconnect(env("SYNTHIGY_ENDPOINT") or None, **cfg)
    log.info("pool of %s: %d warm, at most %d running, leases of %d min",
             TENANT_APP, WARM_POOL, MAX_RUNNING, LEASE_MINUTES)
    task = asyncio.create_task(loop())
    yield
    task.cancel()
    await synthigy.adisconnect()


app = FastAPI(lifespan=lifespan)


def authorize(authorization: str | None) -> None:
    if not TOKEN:
        raise HTTPException(503, "PROVISIONER_TOKEN is not set")
    if not authorization or not secrets.compare_digest(authorization, f"Bearer {TOKEN}"):
        raise HTTPException(401, "unauthorized")


def lease_view(slot: Slot) -> dict:
    lease = slot.lease or {}
    return {
        "lease_id": lease.get("lease_id"),
        "slot": slot.name,
        "started_at": lease.get("started_on"),
        "expires_at": lease.get("expires_on"),
        "urls": {
            "landing": slot.app_url("landing"),
            "console": slot.url and slot.url.rstrip("/") + "/console",
            "engine": slot.url,
            "apps": {a: slot.app_url(a) for a in READY_APPS if a != "landing"},
        },
        "admin": {"username": slot.var(V_USER), "password": slot.var(V_PASS)},
    }


# no new leases before this (a rollout of the tenant App is coming); None: leasing
draining_until: dt.datetime | None = None


def draining() -> bool:
    return draining_until is not None and draining_until > now()


class DrainRequest(BaseModel):
    minutes: int = 60


class LeaseRequest(BaseModel):
    email: str | None = None
    ip: str | None = None  # the visitor's address, as the calling app saw it


@app.get("/health")
async def health():
    return {"ok": True}


@app.get("/slots")
async def slots(authorization: str | None = Header(None)):
    authorize(authorization)
    return [{"slot": s.name, "phase": s.phase, "in_pool": s.rec.get("in_pool"),
             "phase_since": s.rec.get("phase_since"), "status": s.status, "url": s.url,
             "expires_at": (s.lease or {}).get("expires_on"), "last_error": s.rec.get("last_error")}
            for s in await read_pool()]


@app.post("/leases", status_code=201)
async def create_lease(req: LeaseRequest, authorization: str | None = Header(None)):
    authorize(authorization)
    if draining():
        await c().stack("sandbox_refusal", {"requested_on": iso(now()), "email": req.email,
                                            "ip": req.ip, "reason": "draining"})
        raise HTTPException(503, {"error": "draining", "retry_after": 120})
    async with lock:
        pool = await read_pool()
        free = sorted((s for s in pool if s.phase == "ready" and s.rec.get("in_pool")
                       and s.status == "running"), key=lambda s: s.since or now())
        if not free:
            await c().stack("sandbox_refusal", {"requested_on": iso(now()), "email": req.email,
                                                "ip": req.ip, "reason": "no_free_slot"})
            raise HTTPException(503, {"error": "no_free_slot", "retry_after": 60})
        slot = free[0]
        start = now()
        lease = {"xid": synthigy.new_xid(), "lease_id": secrets.token_urlsafe(12), "slot": slot.name,
                 "email": req.email, "ip": req.ip, "started_on": iso(start),
                 "expires_on": iso(start + dt.timedelta(minutes=LEASE_MINUTES))}
        # one transaction: the slot leased and the lease written, or neither
        await c().stack("sandbox_slot", {"xid": slot.rec["xid"], "phase": "leased",
                                         "phase_since": iso(start), "current_lease": lease,
                                         "leases": [{"xid": lease["xid"]}]})
        slot.rec.update(phase="leased", current_lease=lease)
        log.info("%s: leased to %s until %s", slot.name, req.email or "anonymous", lease["expires_on"])
        # the next one starts warming now, not at the next tick
        await balance(pool)
        return lease_view(slot)


def rollout_view(pool: list[Slot]) -> dict:
    """Where a deploy of the tenant App is: CI's deployer may not read the clients, the provisioner may.
    A switched-off slot is done (it starts the active image when switched on); a running one is done on
    the active version; one that failed on it keeps its old version with a last_error, and halts the rest."""
    slots, done, failed = [], True, False
    for s in pool:
        run = (s.state.get("running") or {}).get("version")
        want = (s.state.get("active") or {}).get("version")
        ok = not s.active or (run == want and s.status == "running")
        err = s.state.get("last_error")
        done = done and ok
        failed = failed or (not ok and bool(err) and run != want)
        slots.append({"name": s.name, "status": s.status, "version": run, "active_version": want,
                      "done": ok, "last_error": err})
    return {"done": done, "failed": failed, "slots": slots}


async def drain_view() -> dict:
    pool = await read_pool()
    return {"draining_until": iso(draining_until) if draining() else None,
            "leased": sum(1 for s in pool if s.phase == "leased"),
            "rollout": rollout_view(pool)}


@app.get("/drain")
async def get_drain(authorization: str | None = Header(None)):
    authorize(authorization)
    return await drain_view()


@app.post("/drain")
async def start_drain(req: DrainRequest, authorization: str | None = Header(None)):
    global draining_until
    authorize(authorization)
    draining_until = now() + dt.timedelta(minutes=max(1, min(req.minutes, 180)))
    log.info("draining until %s", iso(draining_until))
    return await drain_view()


@app.delete("/drain", status_code=204)
async def end_drain(authorization: str | None = Header(None)):
    global draining_until
    authorize(authorization)
    draining_until = None
    log.info("drain ended")
    return Response(status_code=204)


async def find(lease_id: str) -> Slot:
    for s in await read_pool():
        if s.phase == "leased" and (s.lease or {}).get("lease_id") == lease_id:
            return s
    raise HTTPException(404, "no such lease, or it has ended")


@app.get("/leases/{lease_id}")
async def get_lease(lease_id: str, authorization: str | None = Header(None)):
    authorize(authorization)
    return lease_view(await find(lease_id))


@app.delete("/leases/{lease_id}", status_code=204)
async def delete_lease(lease_id: str, authorization: str | None = Header(None)):
    authorize(authorization)
    async with lock:
        await end_lease(await find(lease_id), "ended_early")
    return Response(status_code=204)
