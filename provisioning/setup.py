"""One-time setup of the provisioner's rights on the outer engine, run by an admin
after its first deploy:

    synthigy exec -- python3 provisioning/setup.py

Its service user joins the group "Sandbox Operators", which holds App Developer
and is the Owner Group of the tenant App: it may then wipe the slots
(app-hard-reset) and change their variables, and nothing outside that App.
"""

import os

from add_slot import APP, data, search

GROUP = "Sandbox Operators"


def one(v):
    return (v[0] if v else {}) if isinstance(v, list) else (v or {})


def main():
    client = search("oauth_client", {"id": {"_eq": "provisioner"}},
                    {"xid": None, "service_user": [{"selections": {"xid": None}}]})
    if not client:
        raise SystemExit("no client provisioner: deploy apps/provisioner.app.json first (README)")
    user = one(client[0].get("service_user")).get("xid")
    role = search("user_role", {"name": {"_eq": "App Developer"}}, {"xid": None})[0]["xid"]
    group = search("user_group", {"name": {"_eq": GROUP}}, {"xid": None})
    rec = {"name": GROUP, "active": True,
           "description": f"Owner Group of {APP}: the provisioner's service user",
           "roles": [{"xid": role}], "users": [{"xid": user}]}
    if group:
        rec["xid"] = group[0]["xid"]
    data({"op": "stack", "entity": "user_group", "data": rec})
    gxid = search("user_group", {"name": {"_eq": GROUP}}, {"xid": None})[0]["xid"]
    app = search("app", {"name": {"_eq": APP}}, {"xid": None})[0]["xid"]
    data({"op": "stack", "entity": "app", "data": {"xid": app, "owner_group": {"xid": gxid}}})
    print(f"provisioner's service user is in {GROUP}, the Owner Group of {APP}")
    print("add the slots with add_slot.py: it also lets the group administer each one")


if __name__ == "__main__":
    os.chdir(os.path.dirname(os.path.abspath(__file__)) + "/..")
    main()
