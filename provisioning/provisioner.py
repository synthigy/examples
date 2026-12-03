"""Sandbox provisioner: lends a visitor one slot of the examples-tenant App for a
limited time, then wipes it and puts it back in the pool.

A slot is a client of the tenant App (frank, julia, ...): a whole Synthigy with
the examples inside, on <slot>.<domain>. Everything the provisioner knows lives
on the engine, as the slot's own variables, so a restart of this App forgets
nothing:

  SANDBOX_LEASE         the current lease, JSON {id, email, started_at, expires_at}
  SANDBOX_RESET_AT      set while a wiped slot boots again, removed once it is ready
  TENANT_ADMIN_USER     the tenant's superuser, created on its first boot after a wipe
  TENANT_ADMIN_PASSWORD   "      a new one per wipe; handed to the visitor with the lease

A slot is "ready" (free), "leased", "resetting" or "down". A lease that runs
out, or one ended early, is wiped with app-hard-reset (stop, empty the volume,
start again), so the next visitor gets a fresh engine and a new password.

Only the slots named in SLOTS are touched, and the first time the provisioner
sees one it wipes it, to start from a known password.

API (all but /health need `Authorization: Bearer $PROVISIONER_TOKEN`):

  POST   /leases        {"email"?, "ip"?} -> 201 lease | 503 no free slot
  GET    /leases/{id}                     -> 200 lease | 404 (ended)
  DELETE /leases/{id}                     -> 204, the slot is wiped now
  GET    /slots                           -> every managed slot and its phase
  GET    /health                          -> 200
"""

from __future__ import annotations

import asyncio
import contextlib
import datetime as dt
import json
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
SLOTS = [s.strip() for s in env("SLOTS").split(",") if s.strip()]
LEASE_MINUTES = int(env("LEASE_MINUTES", "15"))
TOKEN = env("PROVISIONER_TOKEN")
ADMIN_USER = env("SLOT_ADMIN_USER", "admin")
READY_APPS = [a for a in env("READY_APPS", "landing,movies-js,chat,project-management,music-py").split(",") if a]
# a wiped slot counts as ready this long after its engine started, at the earliest
READY_AFTER = int(env("READY_AFTER_SECONDS", "90"))
# probe each example over HTTPS before calling a slot ready (0: trust READY_AFTER alone)
PROBE = env("PROBE", "1") != "0"
TICK = int(env("TICK_SECONDS", "20"))
# a wipe whose slot has not started again after this long is asked for again
RESET_RETRY = int(env("RESET_RETRY_SECONDS", "180"))

V_LEASE, V_RESET = "SANDBOX_LEASE", "SANDBOX_RESET_AT"
V_USER, V_PASS = "TENANT_ADMIN_USER", "TENANT_ADMIN_PASSWORD"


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


def password() -> str:
    a = string.ascii_letters + string.digits
    return "".join(secrets.choice(a) for _ in range(20))


def c():
    return synthigy.aclient()


# ── reading the pool ───────────────────────────────────────────────────


class Slot:
    def __init__(self, row: dict, state: dict | None):
        self.xid = row["xid"]
        self.id = row.get("id")
        self.name = row.get("name")
        self.active = row.get("active")
        self.vars = {v["name"]: v for v in row.get("variables") or []}
        self.state = state or {}

    def var(self, name: str) -> str | None:
        v = self.vars.get(name)
        return v.get("value") if v else None

    @property
    def lease(self) -> dict | None:
        raw = self.var(V_LEASE)
        try:
            return json.loads(raw) if raw else None
        except ValueError:
            return None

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

    def phase(self) -> str:
        lease = self.lease
        if lease:
            exp = parse(lease.get("expires_at"))
            return "leased" if exp and exp > now() else "expired"
        if self.var(V_RESET):
            return "resetting"
        if not self.var(V_PASS):
            return "unadopted"
        return "ready" if self.status == "running" and self.active else "down"

    def app_url(self, app: str) -> str | None:
        if not self.url:
            return None
        u = urlsplit(self.url)
        return f"{u.scheme}://{app}.{u.netloc}/"


async def read_pool() -> list[Slot]:
    rows = await c().search(
        "app", {"name": {"_eq": TENANT_APP}},
        {"oauth_clients": {"xid": None, "id": None, "name": None, "active": None,
                           "variables": {"xid": None, "name": None, "value": None}}})
    clients = [cl for a in rows for cl in a.get("oauth_clients") or []
               if cl.get("id") in SLOTS or cl.get("name") in SLOTS]
    if not clients:
        return []
    results = await c().exec_([{"op": "app-state", "oauth_client": cl["xid"]} for cl in clients])
    return [Slot(cl, r.get("data") if r.get("ok") else None) for cl, r in zip(clients, results)]


async def op(name: str, slot: "Slot") -> dict:
    """An app op (app-hard-reset, app-restart, app-state) on one slot; raises when refused."""
    res = (await c().exec_([{"op": name, "oauth_client": slot.xid}]) or [{}])[0]
    if not res.get("ok"):
        raise synthigy.SynthigyError(f"{name} on {slot.name}: {res.get('error')}", "APP_OP")
    return res.get("data") or {}


# ── writing a slot's variables ─────────────────────────────────────────


async def set_var(slot: Slot, name: str, value: str, kind: str = "environment") -> None:
    have = slot.vars.get(name)
    rec = {"name": name, "value": value, "type": kind, "sensitive": False,
           "app": {"xid": slot.xid}}
    if have:
        rec["xid"] = have["xid"]
    await c().stack("app_variable", rec)


async def drop_var(slot: Slot, name: str) -> None:
    have = slot.vars.get(name)
    if have:
        await c().delete("app_variable", {"xid": have["xid"]})


# ── history: the Sandbox dataset (Sandbox@0.1.0.json), on this engine ──
# Optional: without the dataset, or without the rights on it, leasing goes on
# and each write logs a warning.


async def record(entity: str, rec: dict) -> None:
    try:
        await c().stack(entity, rec)
    except Exception as e:
        log.warning("history: %s not written: %s", entity, e)


def lease_record(lease: dict, slot: Slot) -> dict:
    return {"xid": lease["record"], "lease_id": lease["id"], "slot": slot.name,
            "email": lease.get("email"), "ip": lease.get("ip"),
            "started_on": lease["started_at"], "expires_on": lease["expires_at"]}


# ── the lifecycle ──────────────────────────────────────────────────────


async def wipe(slot: Slot, why: str) -> None:
    """New password, no lease, then app-hard-reset: the slot boots empty and
    start.sh creates the superuser from the variables it now has."""
    log.info("wiping %s (%s)", slot.name, why)
    lease = slot.lease
    if lease and lease.get("record"):
        reason = {"lease ended": "expired", "ended early": "ended_early"}.get(why, "error")
        await record("sandbox_lease", {"xid": lease["record"], "ended_on": iso(now()), "end_reason": reason})
    await set_var(slot, V_USER, ADMIN_USER)
    await set_var(slot, V_PASS, password())
    await drop_var(slot, V_LEASE)
    await set_var(slot, V_RESET, iso(now()), "sdk")
    await op("app-hard-reset", slot)


def probe(url: str) -> bool:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method="GET"), timeout=8) as r:
            return r.status < 500
    except urllib.error.HTTPError as e:
        return e.code < 500
    except Exception:
        return False


async def is_ready(slot: Slot) -> bool:
    reset_at = parse(slot.var(V_RESET))
    started = slot.started_at
    if slot.status != "running" or not started or (reset_at and started < reset_at):
        return False
    if (now() - started).total_seconds() < READY_AFTER:
        return False
    if not PROBE:
        return True
    urls = [slot.url.rstrip("/") + "/health"] + [slot.app_url(a) for a in READY_APPS]
    oks = await asyncio.gather(*(asyncio.to_thread(probe, u) for u in urls))
    return all(oks)


def not_restarted(slot: Slot) -> bool:
    reset_at = parse(slot.var(V_RESET))
    started = slot.started_at
    return bool(reset_at and (now() - reset_at).total_seconds() > RESET_RETRY
                and (not started or started < reset_at))


lock = asyncio.Lock()


async def tick() -> None:
    async with lock:
        for slot in await read_pool():
            phase = slot.phase()
            if phase == "expired":
                await wipe(slot, "lease ended")
            elif phase == "unadopted":
                await wipe(slot, "first seen")
            elif phase == "resetting":
                if await is_ready(slot):
                    await drop_var(slot, V_RESET)
                    log.info("%s is ready", slot.name)
                elif not_restarted(slot):
                    # the reset never took (refused, or lost with the engine): ask again
                    await wipe(slot, "reset did not start")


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
    log.info("managing %s of %s, leases of %d min", ",".join(SLOTS) or "no slots", TENANT_APP, LEASE_MINUTES)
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
        "lease_id": lease.get("id"),
        "slot": slot.name,
        "started_at": lease.get("started_at"),
        "expires_at": lease.get("expires_at"),
        "urls": {
            "landing": slot.app_url("landing"),
            "console": slot.url and slot.url.rstrip("/") + "/console",
            "engine": slot.url,
            "apps": {a: slot.app_url(a) for a in READY_APPS if a != "landing"},
        },
        "admin": {"username": slot.var(V_USER), "password": slot.var(V_PASS)},
    }


class LeaseRequest(BaseModel):
    email: str | None = None
    ip: str | None = None  # the visitor's address, as the calling app saw it


@app.get("/health")
async def health():
    return {"ok": True}


@app.get("/slots")
async def slots(authorization: str | None = Header(None)):
    authorize(authorization)
    pool = await read_pool()
    return [{"slot": s.name, "phase": s.phase(), "status": s.status, "url": s.url,
             "expires_at": (s.lease or {}).get("expires_at")} for s in pool]


@app.post("/leases", status_code=201)
async def create_lease(req: LeaseRequest, authorization: str | None = Header(None)):
    authorize(authorization)
    async with lock:
        free = sorted((s for s in await read_pool() if s.phase() == "ready"), key=lambda s: s.name)
        if not free:
            await record("sandbox_refusal", {"requested_on": iso(now()), "email": req.email,
                                             "ip": req.ip, "reason": "no_free_slot"})
            raise HTTPException(503, {"error": "no_free_slot", "retry_after": 60})
        slot = free[0]
        start = now()
        lease = {"id": secrets.token_urlsafe(12), "record": synthigy.new_xid(),
                 "email": req.email, "ip": req.ip,
                 "started_at": iso(start),
                 "expires_at": iso(start + dt.timedelta(minutes=LEASE_MINUTES))}
        await set_var(slot, V_LEASE, json.dumps(lease), "sdk")
        slot.vars[V_LEASE] = {"name": V_LEASE, "value": json.dumps(lease)}
        await record("sandbox_lease", lease_record(lease, slot))
        log.info("leased %s to %s until %s", slot.name, req.email or "anonymous", lease["expires_at"])
        return lease_view(slot)


async def find(lease_id: str) -> Slot:
    for s in await read_pool():
        if (s.lease or {}).get("id") == lease_id and s.phase() == "leased":
            return s
    raise HTTPException(404, "no such lease, or it has ended")


@app.get("/leases/{lease_id}")
async def get_lease(lease_id: str, authorization: str | None = Header(None)):
    authorize(authorization)
    return lease_view(await find(lease_id))


@app.delete("/leases/{lease_id}", status_code=204)
async def end_lease(lease_id: str, authorization: str | None = Header(None)):
    authorize(authorization)
    async with lock:
        await wipe(await find(lease_id), "ended early")
    return Response(status_code=204)
