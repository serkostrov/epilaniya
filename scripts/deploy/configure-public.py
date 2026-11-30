#!/usr/bin/env python3
"""Keep public Corteza authentication limited to provisioned local accounts."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/config"))
from common import api

names = (
    "auth.internal.signup.enabled",
    "auth.internal.password-reset.enabled",
    "auth.external.enabled",
)
api("/system/settings/", "PATCH", {"values": [{"name": name, "value": False} for name in names]})
actual = api("/system/settings/?prefix=auth.")
for name in names:
    if not any(row.get("name") == name and row.get("value") is False for row in actual):
        raise RuntimeError(f"Public auth setting was not saved: {name}")
print("Public signup, external auth and unconfigured password recovery are disabled")
