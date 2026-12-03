"""Adds slots to the tenant App: a client per name, with the limits, the relaxed
sandbox and an admin password it needs, then starts the App's active image on it.

An admin runs it from the repo, on the machine with the packed tenant image:

    synthigy exec -- python3 provisioning/add_slot.py julia mila

Limits and the sandbox type are admin-only, which is why this is a script an
admin runs once per slot and not something the provisioner does. Re-running it
for an existing slot only sets its configuration again.
"""

import json
import os
import secrets
import string
import subprocess
import sys
import urllib.request

APP = os.environ.get("TENANT_APP", "examples-tenant")
CONFIG = {"memory_limit_mb": 2048, "cpu_limit_millicores": 2000,
          "volume_limit_mb": 10240, "sandbox_type": "relaxed"}


def data(*ops):
    req = urllib.request.Request(
        os.environ["SYNTHIGY_ENDPOINT"].rstrip("/") + "/data",
        data=json.dumps({"operations": list(ops)}).encode(),
        headers={"Authorization": "Bearer " + os.environ["SYNTHIGY_TOKEN"],
                 "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        out = json.load(r)
    if out.get("error"):
        raise SystemExit(out["error"])
    for res in out["results"]:
        if not res.get("ok"):
            raise SystemExit(res.get("error"))
    return [res.get("data") for res in out["results"]]


def search(entity, args, sel):
    return data({"op": "search", "entity": entity, "args": args, "selections": sel})[0]


def main(names):
    app = search("app", {"name": {"_eq": APP}},
                 {"xid": None, "active_image": [{"selections": {"version": None}}]})
    if not app:
        raise SystemExit(f"no App {APP}: deploy it once first")
    active = app[0].get("active_image") or {}
    if isinstance(active, list):
        active = active[0] if active else {}
    tar = f"dist/{APP}-{active.get('version')}.tar"
    if not os.path.exists(tar):
        raise SystemExit(f"{tar} is not here: run this from the repo where it was packed")

    for name in names:
        subprocess.run(["synthigy", "iam", "add-client", name, "--id", name,
                        "--type", "confidential", "--api", "Synthigy"],
                       stdout=subprocess.DEVNULL, check=False)
        client = search("oauth_client", {"id": {"_eq": name}},
                        {"xid": None, "configuration": [{"selections": {"xid": None}}],
                         "variables": [{"selections": {"xid": None, "name": None}}]})
        if not client:
            raise SystemExit(f"client {name} was not created")
        cl = client[0]
        conf = cl.get("configuration") or {}
        if isinstance(conf, list):
            conf = conf[0] if conf else {}
        rec = dict(CONFIG, app={"xid": cl["xid"]})
        if conf.get("xid"):
            rec["xid"] = conf["xid"]
        data({"op": "stack", "entity": "app_configuration", "data": rec})

        have = {v["name"] for v in cl.get("variables") or []}
        if "TENANT_ADMIN_PASSWORD" not in have:
            pw = "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(20))
            data({"op": "stack", "entity": "app_variable", "data": [
                {"name": "TENANT_ADMIN_USER", "value": "admin", "type": "environment",
                 "sensitive": False, "app": {"xid": cl["xid"]}},
                {"name": "TENANT_ADMIN_PASSWORD", "value": pw, "type": "environment",
                 "sensitive": False, "app": {"xid": cl["xid"]}}]})
            print(f"{name}: admin password set (Studio shows it under the client's variables)")

        # the provisioner's group sees and wipes only the clients it administers
        group = search("user_group", {"name": {"_eq": "Sandbox Operators"}}, {"xid": None})
        if group:
            data({"op": "stack", "entity": "user_group",
                  "data": {"xid": group[0]["xid"], "administrated_clients": [{"xid": cl["xid"]}]}})

        print(f"{name}: starting {tar}")
        subprocess.run(["synthigy", "app", "deploy", tar, "--client-id", name], check=True)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    main(sys.argv[1:])
