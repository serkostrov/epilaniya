#!/usr/bin/env python3
"""Offline, fail-closed proof for the reviewed YCLIENTS phone subset.

This never calls the CRM. Outputs contain private names/phones and are created
only below a new 0700 directory; the proof is not permission to apply WF-27.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile

import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.audit_amocrm_leads import compatible_display_name, ui_phone
from scripts.migration.yclients import prepare_yclients_client_reconcile as base
from scripts.migration.yclients.resolve_legacy_visits import email, name_tokens, phone
from scripts.migration.yclients.stage_legacy_xls import parse_clients, source_key


ROOT = Path(__file__).resolve().parents[3]
NETWORK = "515236727552475137"
PROOF_FORMAT = "epilaniya.yclients-client-phone-subset-proof.v3"
PACKET_FORMAT = "epilaniya.yclients-client-phone-subset-packets.v1"
BRANCHES = {"710247": "8000000000000001341", "1039752": "8000000000000001344",
            "641454": "8000000000000001335", "705004": "8000000000000001338"}
SOURCES = {
    "710247": ("2359a37a7e07b252db7cf3161b9e3b8c43d0381dbd7c930be444ec4052dc863b",
               "0da3d5b1cee6aa9a73f24d236137650d1f1bc177f971fc9d55afa13e4cbd16e5", 3879,
               "97b86cd1def0628c7bb80a960c34d6edda9a099efcfc9a85d87cdfd53ad5e3c3"),
    "1039752": ("6ec8c245abbc39511db0596a38ea6b48f743e2d9ce87bf26d491b6463152b335",
                "d2ef510f2ded368074a3dd16de8496127c97de0df12e5c903de16c430bbefd73", 779,
                "f76f4bf047ddcdec03201215687a9aeacdda2d9ac7a39fe95f9cbeeac66af3c5"),
    "641454": ("97823114a3b476281bcfaab5347f9d99ab676ad95c305f5cdf54cbc2f06f9b5e",
               "0d705c3693975728b60c08cf490db2674ca48e1d86f2087114164c30f7c3d791", 6221,
               "1c9646be59824e6ab506026cab4f538618fb2d500393b80f1ae00b7f25aeb776"),
    "705004": ("d997049e3b80b1690977d61cce9f673ea9b3459b07e933069cf70dc696efca0a",
               "0038d0dfbdc4c18d55cd077c09af3f0f1d436f53ca72f7d40418693cc9e0aa30", 2171,
               "58515760b8ea80934c67ae28587e6640d1a54f6ace2992c187755ed12f763cf0"),
}
VISIT_STAGE = {
    "710247": ("visits-90ce7f4355d58da76667bcc7fddf736b68d7073e80bfede8ae8964bef6f40a06.jsonl",
               "aeeafa82da2bbbbe4264cc761293b019438fab7c8f87b17100ec1d742ade07f4"),
    "1039752": ("visits-8d8911e8fc695b0f35e2794fb143e5b75ba9d0e9d58f0066dbc8ef7b8ef74f6b.jsonl",
                "4d076935df2ea8cba8666d1dd7850f4f953342f52357c0ab53b79ccd2f1d4c8d"),
    "641454": ("visits-dceeabf4eadd3e960bf9cfbffce9c627dfdedd8f2760ecf3f1ffca3474de76d7.jsonl",
               "d06697ba9408ceec9a1e6f4801147cca24742f788e0bb616cd94ca0f52e4492a"),
    "705004": ("visits-bfb19e43fc95e6405d18576ad73bb6764dcc8f256314271ac3e0ef4c8293fee8.jsonl",
               "a1041d102624df8ec2e89d9ccf4de0f211e432ab5cd86fd35942b72d66145bc4"),
}
SNAPSHOTS = {
    "crm-snapshot-current.json": "5dc39889a13b3f6b9d1c4fdbaf97fca70393c33ea290346955bf59ec8fb6c455",
    "crm-client-revisions-current.json": "48a6f2bb6da57228a2ddbdf11d4dee788192d2614551228b6ac02ef9772c52a7",
    "visits-snapshot-current.json": "f12a8ca42deb18583fa4e6395088c815fb4dcdab24bf20019e554997c55911c7",
}
PRIOR_PLANS = {
    "yclients-phone-reconcile-20260926/plan-v2.json": "358829e54ad13e3e64f575dc7395a309d44042dc7c8ddf796a3a960b11a9cbd9",
    "yclients-visit-links-multibranch-20260926/1039752-plan.json": "5e8c2499ca65af171c6b9518c6977bbff7ba38593793b6e64b8152a1f54f2b45",
    "yclients-visit-links-multibranch-20260926/641454-plan.json": "3f94e7eb0737ed70b3384951eca6717198e1a0ad21f671c6a4f5765901f7effd",
    "yclients-visit-links-multibranch-20260926/705004-plan.json": "2aef83cbcf67a3688f09bbfa4f80037bce65fe5c997b8f0a576c2c070580e00b",
    "yclients-visit-links-short-name-v2-20260926/1039752-plan.json": "10a70019093452a24296c0304dc289c5f19693d87f0ba5c7b629a41df0ef74c8",
    "yclients-visit-links-short-name-v2-20260926/641454-plan.json": "62f4d0057f1fe518cec431be6928a8f3d40a4a98c2883c813c1cbf8c53a1f2d2",
    "yclients-visit-links-short-name-v2-20260926/705004-plan.json": "c967d05b83f24036653bba9ef141db29becef2b4e2e3db8629583e78d68c2337",
}


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def encoded(value: object) -> bytes:
    return base.json_bytes(value) + b"\n"


def checked(path: Path, expected: str) -> bytes:
    if path.is_symlink() or not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise ValueError("PRIVATE_INPUT_REQUIRED")
    raw = path.read_bytes()
    if sha(raw) != expected:
        raise ValueError("PINNED_INPUT_SHA256_MISMATCH")
    return raw


def source_paths(root: Path, tenant: str) -> tuple[Path, Path, Path, Path]:
    xls, _, _, _ = SOURCES[tenant]
    if tenant == "710247":
        source = root / "handoff-20260925/yclients-records/clients.xls"
        stage = root / "legacy-xls-stage-20260925" / f"clients-{xls}.jsonl"
        visit_dir = root / "legacy-xls-stage-20260925"
    else:
        directory = root / "yclients-visits-multibranch-20260926" / tenant
        source = directory / "clients.xls"
        stage = directory / "stage" / f"clients-{xls}.jsonl"
        visit_dir = directory / "stage"
    ui = root / "handoff-20260925/yclients-clients-ui" / f"clients-{tenant}-ui-2026-09-24.json"
    return source, stage, visit_dir / VISIT_STAGE[tenant][0], ui


def full_name(row: dict) -> str:
    return " ".join(str(row["fields"].get(k) or "").strip() for k in
                    ("last_name", "first_name", "middle_name") if row["fields"].get(k)).strip()


def subset_2_3(left: str, right: str) -> bool:
    a, b = name_tokens(left), name_tokens(right)
    if sorted((len(a), len(b))) != [2, 3] or re.search(r"[0-9@]", left + right):
        return False
    # A repeated word does not provide a third, independent identity token.
    if len(set(a)) != len(a) or len(set(b)) != len(b):
        return False
    short, long = (a, b) if len(a) == 2 else (b, a)
    return not (Counter(short) - Counter(long))


def load_sources(root: Path) -> tuple[list[dict], list[dict], dict, dict]:
    clients, visits, manifest, companions = [], [], {}, {}
    ui_ids = set()
    for tenant, (xls_sha, stage_sha, count, ui_sha) in SOURCES.items():
        xls_path, stage_path, visit_path, ui_path = source_paths(root, tenant)
        parsed = parse_clients(base.load_pinned_xls_rows(checked(xls_path, xls_sha)), xls_sha, tenant)
        raw_stage = checked(stage_path, stage_sha)
        staged = [json.loads(line) for line in raw_stage.splitlines() if line.strip()]
        if len(parsed) != count or staged != parsed or any(
                row["sourceKey"] != source_key("client", xls_sha, row["excelRow"], tenant)
                for row in parsed):
            raise ValueError("CLIENT_XLS_STAGE_DRIFT")
        clients.extend(parsed)
        raw_visits = checked(visit_path, VISIT_STAGE[tenant][1])
        staged_visits = [json.loads(line) for line in raw_visits.splitlines() if line.strip()]
        if any(row.get("sourceBranchYclientsId") != tenant or
               row.get("sourceKind") != "yclients_visit_report" for row in staged_visits):
            raise ValueError("VISIT_STAGE_CONTEXT_INVALID")
        visits.extend(staged_visits)
        raw_ui = checked(ui_path, ui_sha)
        ui = json.loads(raw_ui)
        if (str(ui.get("branch_yclients_id")) != tenant or
                type(ui.get("records")) is not list or ui.get("count") != len(ui["records"])):
            raise ValueError("UI_SNAPSHOT_CONTEXT_INVALID")
        for row in ui["records"]:
            source_id = str(row.get("source_id", ""))
            if not re.fullmatch(r"[1-9][0-9]*", source_id) or source_id in ui_ids:
                raise ValueError("UI_SOURCE_ID_INVALID_OR_DUPLICATE")
            ui_ids.add(source_id)
            companions.setdefault("uiRecords", []).append((tenant, row))
        companions[f"ui/{tenant}.json"] = raw_ui
        manifest[tenant] = {"xlsSha256": xls_sha, "stageSha256": stage_sha,
                            "uiSnapshotSha256": ui_sha}
        if tenant == "710247":
            companions["stages/710247.jsonl"] = raw_stage
    if len({row["sourceKey"] for row in clients}) != len(clients) or len(
            {row["sourceKey"] for row in visits}) != len(visits):
        raise ValueError("SOURCE_KEY_DUPLICATE")
    return clients, visits, manifest, companions


def verify_prior_plans(root: Path, live_by_key: dict[str, dict]) -> None:
    seen_keys, seen_ids = set(), set()
    for relative, expected in PRIOR_PLANS.items():
        plan = json.loads(checked(root / relative, expected))
        if plan.get("networkId") != NETWORK or type(plan.get("rows")) is not list:
            raise ValueError("PRIOR_PLAN_CONTEXT_INVALID")
        for row in plan["rows"]:
            key, visit_id = row["sourceKey"], row["visitId"]
            live = live_by_key.get(key)
            if key in seen_keys or visit_id in seen_ids or not live or any((
                    live["id"] != visit_id, live["branchId"] != row["branchId"],
                    live["correctedClientId"] != row["clientId"],
                    live["revision"] != row["expectedRevision"] + 1)):
                raise ValueError("PRIOR_LINK_PLAN_READBACK_DRIFT")
            seen_keys.add(key)
            seen_ids.add(visit_id)
    if seen_keys != {key for key, row in live_by_key.items() if row["correctedClientId"] is not None}:
        raise ValueError("PRIOR_LINK_COVERAGE_DRIFT")


def select(clients: list[dict], visits: list[dict], ui_rows: list[tuple[str, dict]],
           crm: dict, revisions: dict, live: dict) -> tuple[list[dict], list[dict]]:
    if (crm.get("format") != "epilaniya.amocrm-reconciliation-snapshot.v1" or
            crm.get("networkId") != NETWORK or crm.get("atomic") is not False or
            revisions.get("networkId") != NETWORK or
            live.get("format") != "epilaniya.yclients-visit-link-snapshot.v1" or
            live.get("networkId") != NETWORK or live.get("atomic") is not False or
            len(live.get("visits", [])) != live.get("count")):
        raise ValueError("CURRENT_SNAPSHOT_CONTEXT_INVALID")
    crm_clients = {row["id"]: row for row in crm["clients"]}
    if (len(crm_clients) != len(crm["clients"]) or
            set(revisions["revisions"]) != set(crm_clients) or
            any(type(v) is not int or v < 1 for v in revisions["revisions"].values())):
        raise ValueError("CURRENT_CLIENT_REVISIONS_INVALID")
    for tenant, branch_id in BRANCHES.items():
        if len([row for row in crm["branches"] if row["code"] == f"YC-{tenant}" and
                row["id"] == branch_id and row["active"] is True]) != 1:
            raise ValueError("CURRENT_BRANCH_MAPPING_DRIFT")
    live_by_key = {row["sourceKey"]: row for row in live["visits"]}
    if len(live_by_key) != live["count"] or len({row["id"] for row in live["visits"]}) != live["count"]:
        raise ValueError("CURRENT_VISIT_IDENTITY_DUPLICATE")
    source_visits = {row["sourceKey"]: row for row in visits}
    by_primary, all_source_phone, all_source_email = defaultdict(list), defaultdict(set), defaultdict(set)
    for row in clients:
        key, fields = row["sourceKey"], row["fields"]
        primary, secondary = phone(fields.get("phone")), phone(fields.get("additional_phone"))
        address = email(fields.get("email"))
        if primary:
            by_primary[primary].append(row)
            all_source_phone[primary].add(key)
        if secondary:
            all_source_phone[secondary].add(key)
        if address:
            all_source_email[address].add(key)
    by_ui = defaultdict(list)
    for tenant, row in ui_rows:
        number = ui_phone(row)
        if number:
            by_ui[number].append((tenant, row))
    active_owners, all_owners = defaultdict(set), defaultdict(set)
    for row in crm["clientContacts"]:
        if row["active"] not in (True, "1", "true"):
            continue
        kind = row["kind"]
        value = phone(row["normalizedValue"]) if kind == "phone" else email(row["normalizedValue"])
        if value:
            all_owners[(kind, value)].add(row["clientId"])
            if kind == "phone":
                active_owners[value].add(row["clientId"])
    mapped = {(row["sourceTenant"], row["externalId"]) for row in crm["clientExternalIds"]
              if row["sourceSystem"] == "yclients" and row["entityKind"] == "clients"}
    by_visit = defaultdict(list)
    for live_row in live["visits"]:
        if live_row["correctedClientId"] is not None or live_row["reviewState"] != "client_candidate":
            continue
        staged = source_visits.get(live_row["sourceKey"])
        if staged is None:
            raise ValueError("UNLINKED_VISIT_SOURCE_MISSING")
        number = phone(staged["visit"].get("phone"))
        if number:
            by_visit[number].append((staged, live_row))
    all_visit_phone = defaultdict(set)
    for row in visits:
        number = phone(row["visit"].get("phone"))
        if number:
            all_visit_phone[number].add(row["sourceKey"])
    matches, links = [], []
    for number, group in by_visit.items():
        if (len(by_primary[number]) != 1 or len(by_ui[number]) != 1 or
                len(active_owners[number]) != 1):
            continue
        source = by_primary[number][0]
        tenant, source_id = source["sourceBranchYclientsId"], source["sourceKey"]
        if (all_source_phone[number] != {source_id} or
                (tenant, source_id) in mapped or
                all_visit_phone[number] != {row[0]["sourceKey"] for row in group}):
            continue
        ui_tenant, ui = by_ui[number][0]
        target_id = next(iter(active_owners[number]))
        target = crm_clients.get(target_id)
        name = full_name(source)
        if (ui_tenant != tenant or not target or target["active"] not in (True, "1", "true") or
                target["mergedIntoId"] is not None or
                not compatible_display_name(ui["name"], name) or
                not subset_2_3(name, target["fullName"])):
            continue
        fields = source["fields"]
        address, additional = email(fields.get("email")), phone(fields.get("additional_phone"))
        if ((str(fields.get("email") or "").strip() and not address) or
                (str(fields.get("additional_phone") or "").strip() and not additional) or
                (address and (all_source_email[address] != {source_id} or
                              all_owners[("email", address)] - {target_id})) or
                (additional and (all_source_phone[additional] != {source_id} or
                                 all_owners[("phone", additional)] - {target_id}))):
            continue
        if tenant == "710247":
            raise ValueError("UNSUPPORTED_LEGACY_TENANT_SELECTED")
        if not all(staged["sourceBranchYclientsId"] == tenant and
                   live_row["branchId"] == BRANCHES[tenant] and
                   live_row["clientSourceKey"] == source_id and
                   live_row["correctedClientId"] is None and
                   name_tokens(staged["visit"].get("client_name")) == name_tokens(name)
                   for staged, live_row in group):
            continue
        matches.append({"sourceTenant": tenant, "sourceKey": source_id,
                        "sourceFileSha256": source["sourceFileSha256"],
                        "excelRow": source["excelRow"], "contentHash": source["contentHash"],
                        "sourceFullName": name, "normalizedPhone": "+" + number,
                        "sourceUiId": str(ui["source_id"]), "targetClientId": target_id,
                        "expectedRevision": revisions["revisions"][target_id],
                        "targetFullName": target["fullName"]})
        for staged, live_row in group:
            links.append({"visitId": live_row["id"], "sourceKey": staged["sourceKey"],
                          "sourceTenant": tenant, "clientSourceKey": source_id,
                          "targetClientId": target_id, "expectedRevision": live_row["revision"],
                          "branchId": BRANCHES[tenant]})
    matches.sort(key=lambda row: (row["sourceTenant"], row["excelRow"], row["sourceKey"]))
    links.sort(key=lambda row: int(row["visitId"]))
    if len({row["sourceKey"] for row in matches}) != len(matches) or len(
            {row["visitId"] for row in links}) != len(links):
        raise ValueError("SELECTED_IDENTITY_DUPLICATE")
    return matches, links


def create(root: Path, output: Path) -> dict:
    clients, visits, source_manifest, companions = load_sources(root)
    snapshot_dir = root / "yclients-phone-subset-20260927"
    crm = json.loads(checked(snapshot_dir / "crm-snapshot-current.json", SNAPSHOTS["crm-snapshot-current.json"]))
    revisions = json.loads(checked(snapshot_dir / "crm-client-revisions-current.json", SNAPSHOTS["crm-client-revisions-current.json"]))
    live = json.loads(checked(snapshot_dir / "visits-snapshot-current.json", SNAPSHOTS["visits-snapshot-current.json"]))
    verify_prior_plans(root, {row["sourceKey"]: row for row in live["visits"]})
    matches, links = select(clients, visits, companions.pop("uiRecords"), crm, revisions, live)
    proof = {"format": PROOF_FORMAT, "networkId": NETWORK,
             "sourceManifest": source_manifest, "matches": matches}
    proof_raw = encoded(proof)
    files = {"proof.json": proof_raw, **companions}
    packet_tenants = {}
    for tenant in ("1039752", "641454", "705004"):
        rows = [row for row in matches if row["sourceTenant"] == tenant]
        by_key = {row["sourceKey"]: row for row in clients}
        records = [{"module": "yclients_client_links", "externalId": row["sourceKey"],
                    "data": {"branch_id": BRANCHES[tenant],
                             "source_file_sha256": row["sourceFileSha256"],
                             "source_row_start": str(row["excelRow"]),
                             "content_hash": row["contentHash"],
                             "full_name": row["sourceFullName"],
                             "phone": str(by_key[row["sourceKey"]]["fields"]["phone"]),
                             "decision": "link", "target_client_id": row["targetClientId"],
                             "expected_revision": row["expectedRevision"]}}
                   for row in rows]
        packets = []
        for ordinal, payload in enumerate(base.packet_batches(records), 1):
            name = f"{tenant}/client-phone-subset-{ordinal:03d}.json"
            files[f"packets/{name}"] = payload
            packets.append({"name": name, "sha256": sha(payload), "bytes": len(payload),
                            "rows": len(json.loads(payload))})
        packet_tenants[tenant] = {"branchId": BRANCHES[tenant],
                                  "source": {"xlsSha256": SOURCES[tenant][0],
                                             "stageSha256": SOURCES[tenant][1],
                                             "rows": SOURCES[tenant][2]},
                                  "mappingVersion": f"yclients-clients-{tenant}-20260927-phone-subset-v3",
                                  "candidateRows": len(rows), "packets": packets}
    packet_manifest = {"format": PACKET_FORMAT, "networkId": NETWORK,
                       "proofSha256": sha(proof_raw),
                       "crmSnapshotSha256": SNAPSHOTS["crm-snapshot-current.json"],
                       "revisionsSha256": SNAPSHOTS["crm-client-revisions-current.json"],
                       "visitSnapshotSha256": SNAPSHOTS["visits-snapshot-current.json"],
                       "candidateRows": len(matches), "tenants": packet_tenants}
    files["packets/manifest.json"] = encoded(packet_manifest)
    visit_plan = {"format": "epilaniya.yclients-phone-subset-visit-plan.v1",
                  "networkId": NETWORK, "proofSha256": sha(proof_raw),
                  "visitSnapshotSha256": SNAPSHOTS["visits-snapshot-current.json"], "rows": links}
    files["visit-link-plan.json"] = encoded(visit_plan)
    review = {"format": "epilaniya.yclients-phone-subset-offline-review.v1",
              "networkId": NETWORK, "liveApplyAuthorized": False,
              "snapshotAtomic": False,
              "counts": {"clientMatches": len(matches), "visitLinks": len(links),
                         "clientsByTenant": dict(sorted(Counter(row["sourceTenant"] for row in matches).items())),
                         "visitsByTenant": dict(sorted(Counter(row["sourceTenant"] for row in links).items()))},
              "inputs": {"snapshots": SNAPSHOTS, "priorPlans": PRIOR_PLANS,
                         "visitStages": {tenant: value[1] for tenant, value in VISIT_STAGE.items()}},
              "files": {name: {"sha256": sha(payload), "bytes": len(payload)}
                        for name, payload in sorted(files.items())}}
    files["manifest.json"] = encoded(review)
    if output.exists() or output.is_symlink() or not output.parent.is_dir():
        raise ValueError("OUTPUT_ALREADY_EXISTS_OR_PARENT_MISSING")
    temp = Path(tempfile.mkdtemp(prefix=".phone-subset-", dir=output.parent))
    try:
        for name, payload in files.items():
            base._private_write(temp / name, payload)
        os.rename(temp, output)
    except BaseException:
        shutil.rmtree(temp)
        raise
    return {**review["counts"], "proofSha256": sha(proof_raw),
            "packetManifestSha256": sha(files["packets/manifest.json"]),
            "visitPlanSha256": sha(files["visit-link-plan.json"])}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runtime-root", type=Path, default=ROOT / ".runtime")
    parser.add_argument("--output-dir", type=Path)
    args = parser.parse_args()
    output = args.output_dir or args.runtime_root / "yclients-client-phone-subset-20260927"
    print(json.dumps(create(args.runtime_root, output), sort_keys=True))


if __name__ == "__main__":
    main()
