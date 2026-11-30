#!/usr/bin/env python3
"""Provision the isolated server-side Corteza access manager.

This account is a server-only native bridge identity.  It is deliberately
kept outside ``config/generated/registry.json`` and receives only component
permissions required to create roles and grant narrowly scoped rules later.
The bridge must grant itself exact role-resource permissions before touching a
managed role; this bootstrap does not grant broad role read/update/member
access and never changes workflow execute rules.

The script is restricted to the local Epilaniya runtime.  It snapshots role
labels and explicit rules before any native write, refuses identity or ACL
collisions, keeps all credentials private, and verifies the resulting native
state with a client-credentials token.
"""

from __future__ import annotations

import base64
import datetime as dt
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "scripts/config"))

from common import REGISTRY, api, config, grant, query, read_json, rule  # noqa: E402
from generate import ROLES  # noqa: E402
from scripts.runtime.runtime import private_json  # noqa: E402


ROLE_HANDLE = "epilaniya-access-manager"
ROLE_NAME = "Эпилания — server access manager"
ROLE_DESCRIPTION = "Server-only role and permission bridge; never expose to the frontend"
USER_HANDLE = "epilaniya-access-manager"
USER_EMAIL = "epilaniya-access-manager@epilaniya.local"
USER_NAME = "Эпилания — server access manager"
CLIENT_HANDLE = "epilaniya-access-manager"
CLIENT_NAME = "Эпилания — server access manager"
CLIENT_DESCRIPTION = "Server-only native role and permission bridge"
GUARD_HANDLE = "epilaniya-application-guard"
GUARD_NAME = "Эпилания — application guard"
GUARD_DESCRIPTION = "Protected application baseline: metadata discovery and project write/workflow definition deny"
NAMESPACE_LABEL = "epilaniya-namespace"
ACCESS_LABEL = "epilaniya-access"
ROLE_KIND_LABEL = "epilaniya-role-kind"
PROTECTED_LABEL = "epilaniya-protected"
PROTECTED_HANDLES = {
    "epilaniya-system",
    "epilaniya-integration",
    "epilaniya-online-booking",
    "epilaniya-migration-operator",
}
SYSTEM_RESOURCE = "corteza::system/"
AUTOMATION_RESOURCE = "corteza::automation/"
CREDENTIALS_PATH = ROOT / ".runtime/access-manager-client.json"
SNAPSHOT_DIR = ROOT / ".runtime/snapshots"
DEFAULTS_PATH = ROOT / "config/design/access-defaults.json"


def require_local_runtime() -> dict:
    """Refuse an accidental call against a different project or port."""

    settings = config()
    configured_root = Path(str(settings.get("project_root", ""))).resolve()
    if configured_root != ROOT.resolve():
        raise RuntimeError("Access manager provisioning requires this isolated project runtime")
    if int(settings.get("corteza_port", 0)) != 18082:
        raise RuntimeError("Access manager provisioning is restricted to Corteza 127.0.0.1:18082")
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


def role_id_from_registry(registry: dict, handle: str) -> str:
    item = registry.get("roles", {}).get(handle)
    if isinstance(item, dict):
        item = item.get("roleID")
    return numeric_id(item, f"registry role {handle}")


def native_rows(value):
    if isinstance(value, list):
        return value
    if isinstance(value, dict):
        for key in ("set", "response", "rules"):
            if isinstance(value.get(key), list):
                return value[key]
    return []


def canonical_rule(item: dict) -> dict:
    return {
        "roleID": numeric_id(item.get("roleID"), "rule role"),
        "resource": str(item.get("resource") or ""),
        "operation": str(item.get("operation") or ""),
        "access": str(item.get("access") or ""),
    }


def sorted_rules(items) -> list[dict]:
    return sorted(
        (canonical_rule(item) for item in items),
        key=lambda item: (item["resource"], item["operation"], item["access"]),
    )


def read_memberships(user_id: str) -> set[str]:
    uid = int(numeric_id(user_id, "user"))
    raw = query(
        "SELECT coalesce(json_agg(rel_role::text ORDER BY rel_role), '[]'::json) "
        "FROM role_members WHERE rel_resource='corteza::system:user/" + str(uid) + "'"
    )
    return {str(item) for item in json.loads(raw or "[]")}


def read_role_grants(role_id: str) -> list[dict]:
    """Read explicit native rules for a role, including their access value."""

    rid = int(numeric_id(role_id, "role"))
    raw = query(
        "SELECT coalesce(json_agg(json_build_object("
        "'roleID', rel_role::text, 'resource', resource, 'operation', operation, "
        "'access', CASE access WHEN 1 THEN 'allow' WHEN 0 THEN 'deny' "
        "ELSE 'inherit' END) ORDER BY resource, operation, access), '[]'::json) "
        f"FROM rbac_rules WHERE rel_role={rid}"
    )
    return sorted_rules(json.loads(raw or "[]"))


def role_rows() -> list[dict]:
    return response_set(
        api(
            "/system/roles/?"
            + urllib.parse.urlencode(
                {"limit": 1000, "deleted": 1, "archived": 1}
            )
        )
    )


def user_rows() -> list[dict]:
    return response_set(
        api(
            "/system/users/?"
            + urllib.parse.urlencode(
                {"limit": 1000, "deleted": 1, "suspended": 1}
            )
        )
    )


def client_rows() -> list[dict]:
    return response_set(
        api(
            "/system/auth/clients/?"
            + urllib.parse.urlencode({"limit": 1000, "deleted": 1})
        )
    )


def require_registry(registry: dict) -> tuple[str, dict]:
    namespace_id = numeric_id(registry.get("namespaceID"), "namespace")
    defaults = read_json(DEFAULTS_PATH)
    if set(defaults) != set(ROLES):
        raise RuntimeError("access-defaults.json does not match the 13 configured project roles")
    for handle in ROLES:
        registry_role = role_id_from_registry(registry, handle)
        if not registry_role:
            raise RuntimeError(f"Missing registry role {handle}")
    return namespace_id, defaults


def expected_access_label(value: dict) -> str:
    # Stable compact JSON is stored as a native label string and can be read
    # back exactly by a future domain bridge.
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def role_payload(row: dict, labels: dict) -> dict:
    payload = {
        "name": row.get("name") or "",
        "handle": row.get("handle") or "",
        "meta": row.get("meta") or {},
        "labels": labels,
    }
    if row.get("updatedAt"):
        payload["updatedAt"] = row["updatedAt"]
    return payload


def label_value(row: dict, key: str):
    labels = row.get("labels") or {}
    return labels.get(key)


def ensure_legacy_labels(
    registry: dict,
    namespace_id: str,
    defaults: dict,
    rows: dict[str, dict],
) -> tuple[int, list[str]]:
    # The domain access-policy decoder expects one role policy per label.  The
    # design file is a map keyed by role handle, so select the current role's
    # object instead of copying the complete map into every native role.
    aggregate_access_json = expected_access_label(
        {handle: defaults[handle] for handle in ROLES}
    )
    changed = 0
    changed_handles = []
    for handle in ROLES:
        row = rows[handle]
        labels = dict(row.get("labels") or {})
        access_json = expected_access_label(defaults[handle])
        desired = {NAMESPACE_LABEL: namespace_id, ACCESS_LABEL: access_json}
        for key, value in desired.items():
            existing = label_value(row, key)
            if existing is not None and str(existing) != value:
                # A previous version of this same bootstrap wrote the full
                # map to every role.  It is safe to repair that exact known
                # value; any other existing value remains fail-closed.
                if key == ACCESS_LABEL and str(existing) == aggregate_access_json:
                    labels[key] = value
                    continue
                raise RuntimeError(
                    f"Legacy role {handle} has conflicting {key}; refusing to overwrite an existing label"
                )
            if existing is None:
                labels[key] = value
        if labels != dict(row.get("labels") or {}):
            rid = numeric_id(row.get("roleID"), f"role {handle}")
            api(f"/system/roles/{rid}", "PUT", role_payload(row, labels))
            changed += 1
            changed_handles.append(handle)
            saved = api(f"/system/roles/{rid}")
            saved_labels = saved.get("labels") or {}
            for key, value in desired.items():
                if str(saved_labels.get(key)) != value:
                    raise RuntimeError(f"Legacy role {handle} label readback failed for {key}")
            rows[handle] = saved
    return changed, changed_handles


def ensure_dedicated_role(
    handle: str,
    name: str,
    description: str,
    labels: dict,
    rows: list[dict],
    role_kind: str,
    create_if_missing: bool = True,
) -> tuple[dict, bool, bool]:
    row = one_exact(rows, handle, "role")
    if row and (row.get("deletedAt") or row.get("archivedAt")):
        raise RuntimeError(f"Dedicated role {handle} exists but is deleted or archived")
    if row:
        if row.get("name") != name:
            raise RuntimeError(f"Dedicated role handle belongs to another role: {handle}")
        if (row.get("meta") or {}).get("context"):
            raise RuntimeError(f"Dedicated role {handle} unexpectedly has a contextual scope")
        current_labels = dict(row.get("labels") or {})
        desired_labels = dict(labels)
        for key, value in desired_labels.items():
            if key in current_labels and str(current_labels[key]) != str(value):
                raise RuntimeError(f"Dedicated role {handle} has conflicting {key}")
        merged = {**current_labels, **{k: v for k, v in desired_labels.items() if k not in current_labels}}
        changed = merged != current_labels
        if changed:
            payload = role_payload(row, merged)
            api(f"/system/roles/{numeric_id(row.get('roleID'), 'role')}", "PUT", payload)
            row = api(f"/system/roles/{numeric_id(row.get('roleID'), 'role')}")
            if any(str((row.get("labels") or {}).get(k)) != str(v) for k, v in desired_labels.items()):
                raise RuntimeError(f"Dedicated role {handle} label readback failed")
        return row, False, changed
    if not create_if_missing:
        raise RuntimeError(f"Missing required native role {handle}")
    role = api(
        "/system/roles/",
        "POST",
        {
            "handle": handle,
            "name": name,
            "meta": {"description": description},
            "labels": labels,
        },
    )
    role_id = numeric_id(role.get("roleID"), f"role {handle}")
    role = api(f"/system/roles/{role_id}")
    if role.get("name") != name or role.get("handle") != handle:
        raise RuntimeError(f"Dedicated role {handle} creation readback failed")
    saved_labels = role.get("labels") or {}
    if any(str(saved_labels.get(k)) != str(v) for k, v in labels.items()):
        raise RuntimeError(f"Dedicated role {handle} creation label readback failed")
    return role, True, True


def ensure_user(rows: list[dict]) -> tuple[dict, bool]:
    row = one_exact(rows, USER_HANDLE, "user")
    same_email = [item for item in rows if item.get("email") == USER_EMAIL]
    if row is None and same_email:
        raise RuntimeError("Access manager user email belongs to another handle")
    if row and (row.get("deletedAt") or row.get("suspendedAt")):
        raise RuntimeError("Access manager user exists but is deleted or suspended")
    if row:
        if row.get("email") != USER_EMAIL or row.get("name") != USER_NAME:
            raise RuntimeError("Access manager user handle belongs to another identity")
        return row, False
    created = api(
        "/system/users/",
        "POST",
        {"email": USER_EMAIL, "name": USER_NAME, "handle": USER_HANDLE, "meta": {}},
    )
    user_id = numeric_id(created.get("userID"), "access manager user")
    return api(f"/system/users/{user_id}"), True


def ensure_membership(role_id: str, user_id: str) -> bool:
    role_id = numeric_id(role_id, "role")
    user_id = numeric_id(user_id, "user")
    memberships = read_memberships(user_id)
    unexpected = memberships - {role_id}
    if unexpected:
        raise RuntimeError(
            "Access manager user has unexpected native role memberships; refusing to remove them"
        )
    if role_id in memberships:
        return False
    api(f"/system/roles/{role_id}/member/{user_id}", "POST", {})
    if read_memberships(user_id) != {role_id}:
        raise RuntimeError("Access manager role membership readback failed")
    return True


def ensure_exact_rules(
    role_id: str,
    required: list[dict],
    label: str,
    allowed_extra=None,
) -> tuple[bool, int]:
    role_id = numeric_id(role_id, "role")
    desired = sorted_rules(required)
    before = read_role_grants(role_id)
    by_key = {(item["resource"], item["operation"]): item["access"] for item in before}
    for item in desired:
        key = (item["resource"], item["operation"])
        if key in by_key and by_key[key] != item["access"]:
            raise RuntimeError(
                f"{label} has conflicting explicit {key[0]} {key[1]} rule; refusing to replace it"
            )
    unexpected = [
        item
        for item in before
        if item not in desired and not (allowed_extra and allowed_extra(item))
    ]
    if unexpected:
        raise RuntimeError(f"{label} has explicit rules outside its dedicated contract")
    missing = [item for item in desired if item not in before]
    if not missing:
        return False, len(before)
    grant(role_id, missing)
    after = read_role_grants(role_id)
    if any(
        item not in desired and not (allowed_extra and allowed_extra(item))
        for item in after
    ) or any(item not in after for item in desired):
        raise RuntimeError(f"{label} native permission readback failed")
    return True, len(after)


def manager_target_scope(namespace_id: str, registry: dict, rows: list[dict], guard_role_id: str) -> set[str]:
    """Return only role IDs that the domain bridge is allowed to manage.

    The backend's scope is the same as ``safeRole`` in access-management.mjs:
    registered project roles (excluding protected service roles), dynamic roles
    with the project namespace prefix, and the bootstrap application guard.
    Native namespace labels are required on project targets so a role from a
    different network cannot become an accepted safe extra by handle alone.
    """

    namespace_id = numeric_id(namespace_id, "namespace")
    guard_role_id = numeric_id(guard_role_id, "guard role")
    registry_ids = {
        role_id_from_registry(registry, handle)
        for handle in registry.get("roles", {})
        if handle not in PROTECTED_HANDLES
    }
    dynamic_prefix = f"epilaniya-role-{namespace_id}-"
    allowed = {guard_role_id}
    for row in rows:
        rid = numeric_id(row.get("roleID"), "role")
        handle = str(row.get("handle") or "")
        labels = row.get("labels") or {}
        if rid not in registry_ids and not handle.startswith(dynamic_prefix):
            continue
        if str(labels.get(NAMESPACE_LABEL) or "") != namespace_id:
            continue
        if (row.get("meta") or {}).get("context"):
            continue
        if row.get("deletedAt"):
            continue
        allowed.add(rid)
    return allowed


def safe_manager_extra(item: dict, target_ids: set[str]) -> bool:
    """Accept backend-issued exact role grants without deleting them."""

    resource = str(item.get("resource") or "")
    if not resource.startswith("corteza::system:role/"):
        return False
    target = resource.removeprefix("corteza::system:role/")
    try:
        target = numeric_id(target, "target role")
    except RuntimeError:
        return False
    return (
        target in target_ids
        and item.get("operation") in {"read", "update", "delete", "members.manage"}
        and item.get("access") == "allow"
    )


def guard_rules(namespace_id: str, registry: dict, guard_role_id: str) -> list[dict]:
    rid = numeric_id(guard_role_id, "guard role")
    ns = numeric_id(namespace_id, "namespace")
    rules = [
        rule(rid, f"corteza::compose:namespace/{ns}", "read", "allow"),
        rule(rid, f"corteza::compose:namespace/{ns}", "modules.search", "allow"),
        rule(rid, f"corteza::compose:namespace/{ns}", "pages.search", "allow"),
    ]
    for handle, module in registry.get("modules", {}).items():
        mid = numeric_id(module.get("moduleID"), f"module {handle}")
        module_resource = f"corteza::compose:module/{ns}/{mid}"
        record_resource = f"corteza::compose:record/{ns}/{mid}/*"
        rules.extend(
            [
                rule(rid, module_resource, "read", "allow"),
                rule(rid, module_resource, "records.search", "allow"),
                rule(rid, module_resource, "record.create", "deny"),
                rule(rid, module_resource, "owned-record.create", "deny"),
                rule(rid, record_resource, "update", "deny"),
                rule(rid, record_resource, "delete", "deny"),
            ]
        )
        for field in module.get("fields", []):
            field_id = numeric_id(field.get("fieldID"), f"field {handle}.{field.get('name')}")
            field_resource = f"corteza::compose:module-field/{ns}/{mid}/{field_id}"
            rules.append(rule(rid, field_resource, "record.value.update", "deny"))
            if field.get("name") in {"secret_ref", "settings_json", "operator_correction_json"}:
                rules.append(rule(rid, field_resource, "record.value.read", "deny"))
    for code, workflow in registry.get("workflows", {}).items():
        wid = numeric_id(workflow.get("workflowID"), f"workflow {code}")
        resource = f"corteza::automation:workflow/{wid}"
        for operation in ("read", "update", "delete", "triggers.manage", "sessions.manage"):
            rules.append(rule(rid, resource, operation, "deny"))
    return sorted_rules(rules)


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


def expose_client_secret(client_id: str) -> str:
    exposed = api(f"/system/auth/clients/{numeric_id(client_id, 'auth client')}/secret")
    if isinstance(exposed, str):
        secret = exposed
    elif isinstance(exposed, dict):
        secret = exposed.get("secret") or exposed.get("response")
    else:
        secret = None
    if not isinstance(secret, str) or not secret:
        raise RuntimeError("Native access manager auth client secret was not returned")
    return secret


def ensure_client(user_id: str, role_id: str, rows: list[dict]) -> tuple[str, str, bool]:
    payload = client_payload(user_id, role_id)
    client_row = one_exact(rows, CLIENT_HANDLE, "auth client")
    if client_row and client_row.get("deletedAt"):
        raise RuntimeError("Access manager auth client exists but is deleted")
    if client_row:
        client_id = numeric_id(client_row.get("authClientID"), "auth client")
        current = api(f"/system/auth/clients/{client_id}")
        if not client_matches(current, payload):
            raise RuntimeError(
                "Existing access manager auth client differs from the dedicated configuration; refusing to replace it"
            )
        return client_id, expose_client_secret(client_id), False
    client = api("/system/auth/clients/", "POST", payload)
    client_id = numeric_id(client.get("authClientID"), "auth client")
    current = api(f"/system/auth/clients/{client_id}")
    if not client_matches(current, payload):
        raise RuntimeError("Access manager auth client creation readback failed")
    return client_id, expose_client_secret(client_id), True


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
        raise RuntimeError("Access manager machine OAuth token verification failed") from None
    if not body.get("access_token") or not int(body.get("expires_in", 0)) > 0:
        raise RuntimeError("Access manager machine OAuth token verification failed")
    return body["access_token"]


def effective_has(rows, resource: str, operation: str, allow: bool = True) -> bool:
    for row in rows:
        if row.get("resource") == resource and row.get("operation") == operation:
            if "allow" in row:
                return bool(row.get("allow")) is allow
            if "access" in row:
                return row.get("access") == ("allow" if allow else "deny")
    return False


def verify(settings: dict, token: str, manager_role_id: str, guard_role_id: str, registry: dict, namespace_id: str) -> None:
    system_effective = native_rows(api("/system/permissions/effective", access_token=token))
    if not effective_has(system_effective, SYSTEM_RESOURCE, "role.create"):
        raise RuntimeError("Access manager native effective role.create readback failed")
    if not effective_has(system_effective, SYSTEM_RESOURCE, "grant"):
        raise RuntimeError("Access manager native effective system grant readback failed")
    automation_effective = native_rows(api("/automation/permissions/effective", access_token=token))
    if not effective_has(automation_effective, AUTOMATION_RESOURCE, "grant"):
        raise RuntimeError("Access manager native effective automation grant readback failed")

    expected_guard = guard_rules(namespace_id, registry, guard_role_id)
    actual_guard = read_role_grants(guard_role_id)
    if actual_guard != expected_guard:
        raise RuntimeError("Application guard native rules readback failed")

    expected_manager = sorted_rules(
        [
            rule(manager_role_id, SYSTEM_RESOURCE, "role.create", "allow"),
            rule(manager_role_id, SYSTEM_RESOURCE, "grant", "allow"),
            rule(manager_role_id, AUTOMATION_RESOURCE, "grant", "allow"),
        ]
    )
    target_ids = manager_target_scope(namespace_id, registry, role_rows(), guard_role_id)
    manager_rules = read_role_grants(manager_role_id)
    if (
        any(
            item not in expected_manager
            and not safe_manager_extra(item, target_ids)
            for item in manager_rules
        )
        or any(item not in manager_rules for item in expected_manager)
    ):
        raise RuntimeError("Access manager native rules readback failed")


def before_snapshot(
    namespace_id: str,
    registry: dict,
    legacy: dict[str, dict],
    manager: dict | None,
    guard: dict | None,
    user: dict | None,
    client: dict | None,
    manager_rules: list[dict],
    guard_rules_before: list[dict],
) -> Path:
    SNAPSHOT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    snapshot = SNAPSHOT_DIR / f"access-manager-{stamp}.json"
    def safe_role(row):
        if not row:
            return None
        return {
            key: row.get(key)
            for key in ("roleID", "handle", "name", "meta", "labels", "updatedAt", "deletedAt", "archivedAt")
        }
    private_json(
        snapshot,
        {
            "capturedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "purpose": "before access-manager native role, label, membership, client and ACL writes",
            "namespaceID": namespace_id,
            "legacyRoles": [
                {**safe_role(legacy[handle]), "explicitRules": read_role_grants(legacy[handle]["roleID"])}
                for handle in ROLES
            ],
            "managerRole": {**safe_role(manager), "explicitRules": manager_rules} if manager else None,
            "guardRole": {**safe_role(guard), "explicitRules": guard_rules_before} if guard else None,
            "user": {
                key: user.get(key)
                for key in ("userID", "handle", "email", "name", "deletedAt", "suspendedAt")
            }
            if user
            else None,
            "authClient": {
                key: client.get(key)
                for key in ("authClientID", "handle", "meta", "validGrant", "scope", "trusted", "enabled", "security", "deletedAt")
            }
            if client
            else None,
            "workflowExecuteTouched": False,
        },
    )
    return snapshot


def main() -> None:
    settings = require_local_runtime()
    registry = read_json(REGISTRY)
    namespace_id, defaults = require_registry(registry)

    rows = role_rows()
    legacy: dict[str, dict] = {}
    for handle in ROLES:
        row = one_exact(rows, handle, "legacy role")
        if row is None:
            raise RuntimeError(f"Missing required native legacy role {handle}; apply project configuration first")
        expected_id = role_id_from_registry(registry, handle)
        actual_id = numeric_id(row.get("roleID"), f"role {handle}")
        if actual_id != expected_id:
            raise RuntimeError(f"Native role {handle} does not match registry role ID")
        if row.get("deletedAt") or row.get("archivedAt"):
            raise RuntimeError(f"Legacy role {handle} is deleted or archived")
        legacy[handle] = api(f"/system/roles/{actual_id}")

    existing_manager = one_exact(rows, ROLE_HANDLE, "role")
    existing_guard = one_exact(rows, GUARD_HANDLE, "role")
    existing_users = user_rows()
    existing_user = one_exact(existing_users, USER_HANDLE, "user")
    existing_clients = client_rows()
    existing_client = one_exact(existing_clients, CLIENT_HANDLE, "auth client")

    manager_rules_before = (
        read_role_grants(numeric_id(existing_manager.get("roleID"), "role"))
        if existing_manager
        else []
    )
    guard_rules_before = (
        read_role_grants(numeric_id(existing_guard.get("roleID"), "role"))
        if existing_guard
        else []
    )
    snapshot = before_snapshot(
        namespace_id,
        registry,
        legacy,
        existing_manager,
        existing_guard,
        existing_user,
        existing_client,
        manager_rules_before,
        guard_rules_before,
    )

    manager_labels = {
        NAMESPACE_LABEL: namespace_id,
        ROLE_KIND_LABEL: "server-access-manager",
    }
    guard_labels = {
        NAMESPACE_LABEL: namespace_id,
        ROLE_KIND_LABEL: "application-guard",
        PROTECTED_LABEL: "true",
    }
    manager, manager_created, manager_labels_changed = ensure_dedicated_role(
        ROLE_HANDLE,
        ROLE_NAME,
        ROLE_DESCRIPTION,
        manager_labels,
        rows,
        "server-access-manager",
    )
    guard, guard_created, guard_labels_changed = ensure_dedicated_role(
        GUARD_HANDLE,
        GUARD_NAME,
        GUARD_DESCRIPTION,
        guard_labels,
        rows,
        "application-guard",
    )
    manager_role_id = numeric_id(manager.get("roleID"), "access manager role")
    guard_role_id = numeric_id(guard.get("roleID"), "application guard role")

    legacy_labels_changed, label_handles = ensure_legacy_labels(
        registry, namespace_id, defaults, legacy
    )

    user, user_created = ensure_user(existing_users)
    user_id = numeric_id(user.get("userID"), "access manager user")
    membership_changed = ensure_membership(manager_role_id, user_id)

    manager_required = [
        rule(manager_role_id, SYSTEM_RESOURCE, "role.create", "allow"),
        rule(manager_role_id, SYSTEM_RESOURCE, "grant", "allow"),
        rule(manager_role_id, AUTOMATION_RESOURCE, "grant", "allow"),
    ]
    manager_target_ids = manager_target_scope(
        namespace_id, registry, role_rows(), guard_role_id
    )
    manager_acl_changed, manager_rule_count = ensure_exact_rules(
        manager_role_id,
        manager_required,
        "Access manager role",
        allowed_extra=lambda item: safe_manager_extra(item, manager_target_ids),
    )
    guard_acl_changed, guard_rule_count = ensure_exact_rules(
        guard_role_id,
        guard_rules(namespace_id, registry, guard_role_id),
        "Application guard role",
    )

    client_id, client_secret, client_created = ensure_client(
        user_id, manager_role_id, existing_clients
    )
    private_json(
        CREDENTIALS_PATH,
        {
            "clientID": client_id,
            "clientSecret": client_secret,
            "userID": user_id,
            "roleID": manager_role_id,
            "guardRoleID": guard_role_id,
            "namespaceID": namespace_id,
            "scope": "api",
            "validGrant": "client_credentials",
            "serverOnly": True,
            "frontend": False,
        },
    )
    if (CREDENTIALS_PATH.stat().st_mode & 0o777) != 0o600:
        raise RuntimeError("Access manager credentials file is not mode 0600")

    machine_access_token = oauth_token(settings, client_id, client_secret)
    verify(settings, machine_access_token, manager_role_id, guard_role_id, registry, namespace_id)

    print(
        json.dumps(
            {
                "status": "ok",
                "roleID": manager_role_id,
                "guardRoleID": guard_role_id,
                "userID": user_id,
                "clientID": client_id,
                "namespaceID": namespace_id,
                "legacyRoles": len(ROLES),
                "legacyLabelsAdded": legacy_labels_changed,
                "legacyLabelHandles": label_handles,
                "managerRoleCreated": manager_created,
                "guardRoleCreated": guard_created,
                "managerLabelsChanged": manager_labels_changed,
                "guardLabelsChanged": guard_labels_changed,
                "membershipChanged": membership_changed,
                "managerAclChanged": manager_acl_changed,
                "managerRuleCount": manager_rule_count,
                "guardAclChanged": guard_acl_changed,
                "guardRuleCount": guard_rule_count,
                "clientCreated": client_created,
                "oauthVerified": True,
                "workflowExecuteTouched": False,
                "credentials": str(CREDENTIALS_PATH.relative_to(ROOT)),
                "beforeSnapshot": str(snapshot.relative_to(ROOT)),
            },
            ensure_ascii=False,
            sort_keys=True,
        )
    )


if __name__ == "__main__":
    main()
