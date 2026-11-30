#!/usr/bin/env python3
"""Provision the isolated server-side Corteza capability reader.

The account created by this script is deliberately not a project role.  Its
only explicit native rule is ``grant`` on the automation component; the
server-side domain adapter uses that rule to call permissions/trace.  No
workflow is executed by this script.
"""

from __future__ import annotations

import base64
import datetime as dt
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts/config"))

from common import REGISTRY, api, config, query, read_json, rule  # noqa: E402
from scripts.runtime.runtime import private_json  # noqa: E402


ROLE_HANDLE = "epilaniya-capability-reader"
ROLE_NAME = "Эпилания — evaluator native permissions"
USER_HANDLE = "epilaniya-capability-reader"
USER_EMAIL = "epilaniya-capability-reader@epilaniya.local"
USER_NAME = "Эпилания — evaluator native permissions"
CLIENT_HANDLE = "epilaniya-capability-reader"
CLIENT_NAME = "Эпилания — native capability evaluator"
CLIENT_DESCRIPTION = "Server-side permission introspection only"
AUTOMATION_RESOURCE = "corteza::automation/"
TEST_WORKFLOW_CODE = "WF-33"
CREDENTIALS_PATH = ROOT / ".runtime/capability-client.json"
SNAPSHOT_DIR = ROOT / ".runtime/snapshots"


def require_local_runtime() -> dict:
    """Refuse an accidental call against a different project or port."""

    settings = config()
    configured_root = Path(str(settings.get("project_root", ""))).resolve()
    if configured_root != ROOT.resolve():
        raise RuntimeError("Capability provisioning requires this isolated project runtime")
    if int(settings.get("corteza_port", 0)) != 18082:
        raise RuntimeError("Capability provisioning is restricted to Corteza 127.0.0.1:18082")
    return settings


def numeric_id(value, label: str) -> str:
    value = str(value or "")
    if not value.isdigit() or int(value) <= 0:
        raise RuntimeError(f"Native {label} ID is invalid")
    return value


def response_set(value):
    if isinstance(value, dict):
        return value.get("set", [])
    return value if isinstance(value, list) else []


def one_exact(rows, handle: str, kind: str):
    matches = [row for row in rows if row.get("handle") == handle]
    if len(matches) > 1:
        raise RuntimeError(f"Duplicate native {kind} handle: {handle}")
    return matches[0] if matches else None


def read_memberships(user_id: str) -> set[str]:
    # User/role IDs originate from native API responses and are validated
    # before interpolation.  This is a read-only exact membership check.
    uid = int(numeric_id(user_id, "user"))
    raw = query(
        "SELECT coalesce(json_agg(rel_role::text ORDER BY rel_role), '[]'::json) "
        "FROM role_members WHERE rel_resource='corteza::system:user/" + str(uid) + "'"
    )
    return {str(item) for item in json.loads(raw or "[]")}


def read_role_grants(role_id: str) -> list[dict]:
    """Read every explicit rule of the dedicated role for safe readback."""

    rid = int(numeric_id(role_id, "role"))
    raw = query(
        "SELECT coalesce(json_agg(json_build_object("
        "'roleID', rel_role::text, 'resource', resource, 'operation', operation, "
        "'access', CASE access WHEN 1 THEN 'allow' WHEN 0 THEN 'deny' "
        "ELSE 'inherit' END) ORDER BY resource, operation, access), '[]'::json) "
        f"FROM rbac_rules WHERE rel_role={rid}"
    )
    return json.loads(raw or "[]")


def ensure_role(registry: dict) -> dict:
    if ROLE_HANDLE in registry.get("roles", {}):
        raise RuntimeError("Capability reader must not be added to project registry roles")

    rows = response_set(
        api(
            "/system/roles/?"
            + urllib.parse.urlencode(
                {"handle": ROLE_HANDLE, "limit": 1000, "deleted": 1, "archived": 1}
            )
        )
    )
    role_row = one_exact(rows, ROLE_HANDLE, "role")
    if role_row and (role_row.get("deletedAt") or role_row.get("archivedAt")):
        raise RuntimeError("Dedicated capability role exists but is deleted or archived")
    if role_row:
        if role_row.get("name") != ROLE_NAME:
            raise RuntimeError("Dedicated capability role handle belongs to another role")
        return role_row

    return api(
        "/system/roles/",
        "POST",
        {"handle": ROLE_HANDLE, "name": ROLE_NAME, "meta": {"description": CLIENT_DESCRIPTION}},
    )


def ensure_user() -> dict:
    rows = response_set(
        api(
            "/system/users/?"
            + urllib.parse.urlencode(
                {"limit": 1000, "deleted": 1, "suspended": 1}
            )
        )
    )
    user_row = one_exact(rows, USER_HANDLE, "user")
    same_email = [row for row in rows if row.get("email") == USER_EMAIL]
    if user_row is None and same_email:
        raise RuntimeError("Dedicated capability user email belongs to another handle")
    if user_row and (user_row.get("deletedAt") or user_row.get("suspendedAt")):
        raise RuntimeError("Dedicated capability user exists but is deleted or suspended")
    if user_row:
        if user_row.get("email") != USER_EMAIL or user_row.get("name") != USER_NAME:
            raise RuntimeError("Dedicated capability user handle belongs to another user")
        return user_row

    return api(
        "/system/users/",
        "POST",
        {"email": USER_EMAIL, "name": USER_NAME, "handle": USER_HANDLE, "meta": {}},
    )


def ensure_membership(role_id: str, user_id: str) -> None:
    role_id = numeric_id(role_id, "role")
    user_id = numeric_id(user_id, "user")
    memberships = read_memberships(user_id)
    unexpected = memberships - {role_id}
    if unexpected:
        raise RuntimeError(
            "Dedicated capability user has unexpected native role memberships; "
            "refusing to remove them"
        )
    if role_id not in memberships:
        api(f"/system/roles/{role_id}/member/{user_id}", "POST", {})
    if read_memberships(user_id) != {role_id}:
        raise RuntimeError("Dedicated capability role membership readback failed")


def ensure_automation_grant(role_id: str) -> str | None:
    role_id = numeric_id(role_id, "role")
    required = rule(role_id, AUTOMATION_RESOURCE, "grant", "allow")
    before = read_role_grants(role_id)
    unexpected = [
        item
        for item in before
        if not (
            item.get("resource") == AUTOMATION_RESOURCE
            and item.get("operation") == "grant"
        )
    ]
    if unexpected:
        raise RuntimeError(
            "Dedicated capability role has explicit rules outside the automation grant; "
            "refusing to broaden or delete them"
        )

    existing = next(
        (item for item in before if item.get("resource") == AUTOMATION_RESOURCE and item.get("operation") == "grant"),
        None,
    )
    if existing and existing.get("access") == "allow":
        return None

    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    snapshot = SNAPSHOT_DIR / f"capability-reader-{stamp}.json"
    private_json(
        snapshot,
        {
            "capturedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "roleHandle": ROLE_HANDLE,
            "roleID": role_id,
            "rulesBeforePatch": before,
            "patch": {"rules": [required]},
        },
    )

    # Keep the existing common helper as the single native permission writer.
    api(
        f"/automation/permissions/{role_id}/rules",
        "PATCH",
        {"rules": [required]},
    )
    after = read_role_grants(role_id)
    if after != [required]:
        raise RuntimeError("Capability reader automation grant readback failed")
    return str(snapshot)


def client_payload(user_id: str, role_id: str) -> dict:
    return {
        "handle": CLIENT_HANDLE,
        "meta": {"name": CLIENT_NAME, "description": CLIENT_DESCRIPTION},
        "validGrant": "client_credentials",
        "scope": "api",
        "trusted": False,
        "enabled": True,
        "security": {
            "impersonateUser": numeric_id(user_id, "user"),
            "permittedRoles": [numeric_id(role_id, "role")],
        },
    }


def client_matches(client: dict, payload: dict) -> bool:
    security = client.get("security") or {}
    return (
        client.get("handle") == payload["handle"]
        and client.get("validGrant") == payload["validGrant"]
        and client.get("redirectURI", "") == ""
        and client.get("scope") == payload["scope"]
        and client.get("trusted") is False
        and client.get("enabled") is True
        and (client.get("meta") or {}) == payload["meta"]
        and str(security.get("impersonateUser", "")) == payload["security"]["impersonateUser"]
        and [str(item) for item in security.get("permittedRoles", [])]
        == payload["security"]["permittedRoles"]
        and not security.get("prohibitedRoles")
        and not security.get("forcedRoles")
    )


def ensure_client(user_id: str, role_id: str) -> tuple[str, str]:
    payload = client_payload(user_id, role_id)
    rows = response_set(
        api(
            "/system/auth/clients/?"
            + urllib.parse.urlencode(
                {"handle": CLIENT_HANDLE, "limit": 1000, "deleted": 1}
            )
        )
    )
    client_row = one_exact(rows, CLIENT_HANDLE, "auth client")
    if client_row and client_row.get("deletedAt"):
        raise RuntimeError("Dedicated capability auth client exists but is deleted")

    if client_row:
        client_id = numeric_id(client_row.get("authClientID"), "auth client")
        current = api(f"/system/auth/clients/{client_id}")
        if not client_matches(current, payload):
            raise RuntimeError("Existing capability auth client differs from the dedicated configuration; refusing to replace it")
        client = current
    else:
        client = api("/system/auth/clients/", "POST", payload)
        client_id = numeric_id(client.get("authClientID"), "auth client")

    exposed = api(f"/system/auth/clients/{client_id}/secret")
    if isinstance(exposed, str):
        secret = exposed
    elif isinstance(exposed, dict):
        secret = exposed.get("secret") or exposed.get("response")
    else:
        secret = None
    if not isinstance(secret, str) or not secret:
        raise RuntimeError("Native auth client secret was not returned")
    return client_id, secret


def oauth_token(settings: dict, client_id: str, secret: str) -> str:
    credentials = base64.b64encode(f"{client_id}:{secret}".encode()).decode()
    request = urllib.request.Request(
        f"http://127.0.0.1:{int(settings['corteza_port'])}/auth/oauth2/token",
        data=urllib.parse.urlencode(
            {"grant_type": "client_credentials", "scope": "api"}
        ).encode(),
        method="POST",
        headers={
            "Authorization": "Basic " + credentials,
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = json.loads(response.read())
    except (urllib.error.HTTPError, urllib.error.URLError, ValueError, TimeoutError):
        raise RuntimeError("Machine OAuth token verification failed") from None
    if not body.get("access_token") or not int(body.get("expires_in", 0)) > 0:
        raise RuntimeError("Machine OAuth token verification failed")
    return body["access_token"]


def native_rows(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        for key in ("set", "response", "rules"):
            if isinstance(value.get(key), list):
                return value[key]
    return []


def verify(settings: dict, registry: dict, token: str, user_id: str) -> None:
    effective = native_rows(api("/automation/permissions/effective", access_token=token))
    if not any(
        row.get("resource") == AUTOMATION_RESOURCE
        and row.get("operation") == "grant"
        and row.get("allow") is True
        for row in effective
    ):
        raise RuntimeError("Capability reader native effective grant readback failed")

    fixture_path = ROOT / ".runtime/test-fixture.json"
    fixture = read_json(fixture_path)
    fixture_actor = numeric_id(fixture.get("adminId"), "fixture actor")
    workflow = registry.get("workflows", {}).get(TEST_WORKFLOW_CODE)
    if not workflow:
        raise RuntimeError(f"Missing registry workflow {TEST_WORKFLOW_CODE} for capability verification")
    workflow_id = numeric_id(workflow.get("workflowID"), "workflow")
    resource = f"corteza::automation:workflow/{workflow_id}"

    admin_trace = native_rows(
        api(
            "/automation/permissions/trace?"
            + urllib.parse.urlencode(
                [("userID", fixture_actor), ("resource[]", resource)]
            ),
            access_token=token,
        )
    )
    admin_execute = next(
        (row for row in admin_trace if row.get("resource") == resource and row.get("operation") == "execute"),
        None,
    )
    if not admin_execute or admin_execute.get("access") != "allow":
        raise RuntimeError("Capability reader could not trace the fixture admin TEST workflow")

    # A workflow definition read is a safe negative permission check.  Never
    # call /exec here.  The execute denial is checked through trace below.
    _status, raw = api(f"/automation/workflows/{workflow_id}", access_token=token, raw=True)
    try:
        denied_body = json.loads(raw)
    except ValueError:
        denied_body = {}
    workflow_error = denied_body.get("error") or {}
    denied_by_type = workflow_error.get("meta", {}).get("type") == "notAllowedToRead"
    denied_by_message = workflow_error.get("message") == "not allowed to read this workflow"
    if denied_body.get("response") or not (denied_by_type or denied_by_message):
        raise RuntimeError("Capability reader unexpectedly read a workflow definition")

    own_trace = native_rows(
        api(
            "/automation/permissions/trace?"
            + urllib.parse.urlencode(
                [("userID", numeric_id(user_id, "user")), ("resource[]", resource)]
            ),
            access_token=token,
        )
    )
    own_execute = next(
        (row for row in own_trace if row.get("resource") == resource and row.get("operation") == "execute"),
        None,
    )
    if not own_execute or own_execute.get("access") == "allow":
        raise RuntimeError("Capability reader unexpectedly has workflow execute permission")


def main() -> None:
    settings = require_local_runtime()
    registry = read_json(REGISTRY)
    role = ensure_role(registry)
    role_id = numeric_id(role.get("roleID"), "role")
    user = ensure_user()
    user_id = numeric_id(user.get("userID"), "user")
    ensure_membership(role_id, user_id)
    snapshot = ensure_automation_grant(role_id)
    client_id, secret = ensure_client(user_id, role_id)

    private_json(
        CREDENTIALS_PATH,
        {
            "clientID": client_id,
            "clientSecret": secret,
            "userID": user_id,
            "roleID": role_id,
            "scope": "api",
            "validGrant": "client_credentials",
            "testOnly": True,
        },
    )

    machine_access_token = oauth_token(settings, client_id, secret)
    verify(settings, registry, machine_access_token, user_id)
    snapshot_note = f"; ACL snapshot: {snapshot}" if snapshot else ""
    print(
        "Provisioned isolated native capability reader; credentials saved privately in "
        f"{CREDENTIALS_PATH}{snapshot_note}"
    )


if __name__ == "__main__":
    main()
