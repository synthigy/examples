"""Deploys the Sandbox dataset (the provisioner's history) to the connected
engine. An admin runs it once, and again for a new version of the dataset:

    synthigy exec -- python3 provisioning/deploy_dataset.py

Then, in Studio on that engine: a role "Sandbox Provisioner" with create, read
and update on Sandbox Lease and Sandbox Refusal, held by the user `provisioner`.
A role file can not do it: grants point at entity rows the engine makes only
when something is first granted on them.
"""

import os

from add_slot import data

HERE = os.path.dirname(os.path.abspath(__file__))

with open(os.path.join(HERE, "Sandbox@0.1.0.json"), encoding="utf-8") as f:
    print("deployed Sandbox:", data({"op": "deploy", "data": f.read()})[0])
