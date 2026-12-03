"""Deploys the Sandbox dataset (the provisioner's history) to the connected
engine and imports the role that lets the provisioner write it. An admin runs
it once, and again for a new version of the dataset:

    synthigy exec -- python3 provisioning/deploy_dataset.py

Then give the role "Sandbox Provisioner" to the user `provisioner` (Studio: IAM).
"""

import os
import subprocess

from add_slot import data

HERE = os.path.dirname(os.path.abspath(__file__))

with open(os.path.join(HERE, "Sandbox@0.1.0.json"), encoding="utf-8") as f:
    ack = data({"op": "deploy", "data": f.read()})[0]
print("deployed Sandbox:", ack)
subprocess.run(["synthigy", "iam", "import", "role",
                os.path.join(HERE, "sandbox-provisioner.role.json"), "--mode", "stack"], check=True)
print('imported the role "Sandbox Provisioner"')
