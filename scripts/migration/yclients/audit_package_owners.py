#!/usr/bin/env python3
"""Read-only private audit of native YCLIENTS client IDs and CRM import provenance.

Exact UI/XLS name+phone matches are reconstructed candidates. Only the original
production-pinned cohort proves a historical native UI ID was used by importer.
Fresh package rows without an owner ID never become proof from display text.
"""
from __future__ import annotations
import argparse
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.stage_legacy_xls import _load_sheet, parse_clients, parse_visits, digest
from scripts.migration.yclients.resolve_legacy_visits import name_tokens

FOLDERS = {"641454": "voroshilovski", "705004": "kirovskii",
           "710247": "kransoarmeiski", "1039752": "dzerjinskii"}
PINNED_PROOF_SHA = "5709ac12e26856b04202387539f1ea8dcd7bd2ba72e8bfc32334b20b12f2dfba"


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def source_phone(value):
    value = str(value) if isinstance(value, int) and not isinstance(value, bool) else value
    if not isinstance(value, str) or not re.fullmatch(r"\+?[0-9\s().-]+", value.strip()):
        return None
    digits = re.sub(r"\D", "", value)
    return "7" + digits[1:] if len(digits) == 11 and digits[0] in "78" and len(set(digits[1:])) > 1 else None


def ui_identity(row):
    # Mirror the production proof reader: entire TAB fields, not substrings.
    phones = {p for field in row["row_text"].split("\t") if (p := source_phone(field))}
    name = name_tokens(row["name"])
    return (next(iter(phones)) if len(phones) == 1 else None), name, len(phones)


def complete_name(value):
    tokens = name_tokens(value)
    return len(tokens) >= 2 and all(len(t) > 1 for t in tokens) and "..." not in value and "…" not in value


def full_name(row):
    return " ".join(str(row["fields"].get(k) or "").strip() for k in ["last_name", "first_name", "middle_name"]).strip()


def run_provenance(link, row, runs):
    run = runs.get(str(link.get("import_run_id")))
    if run is None:
        return "import_run_missing"
    checksums = run.get("source_checksums_json")
    if (run.get("source_system") != "yclients" or run.get("mode") != "apply" or
        run.get("state") != "succeeded" or not isinstance(checksums, dict) or
        row["sourceFileSha256"] not in checksums.values() or not run.get("backup_reference")):
        return "import_run_source_conflict"
    return "succeeded_run_has_exact_xls_sha"


def mapping_check(branch, row, mappings, clients, contacts, runs, target_name=None):
    links = mappings.get((branch, row["sourceKey"]), [])
    if len(links) != 1:
        return "native_mapping_missing" if not links else "native_mapping_ambiguous", None
    link = links[0]
    client = clients.get(str(link.get("target_record_id")))
    if link.get("target_module") != "clients" or client is None:
        return "native_target_unavailable", None
    target = str(client["recordID"])
    source_name = target_name if target_name is not None else full_name(row)
    if name_tokens(client.get("full_name")) != name_tokens(source_name):
        return "native_target_name_changed", None
    number = source_phone(row["fields"].get("phone"))
    if not number or contacts.get(number, set()) != {target}:
        return "native_contact_ownership_conflict", None
    run_status = run_provenance(link, row, runs)
    if run_status != "succeeded_run_has_exact_xls_sha":
        return run_status, None
    return "mapped_with_import_provenance", {"clientId": target, "clientRevision": client.get("revision"),
        "externalMappingId": link["recordID"], "externalMappingRevision": link.get("revision"),
        "importRunId": str(link["import_run_id"]), "mappingVersion": runs[str(link["import_run_id"])].get("mapping_version")}


def audit_ui_rows(branch, ui_rows, source_rows, mappings, clients, contacts, runs, original_proof=None):
    by_identity, by_key = defaultdict(list), {}
    for r in source_rows:
        by_key[r["sourceKey"]] = r
        by_identity[(source_phone(r["fields"].get("phone")), name_tokens(full_name(r)))].append(r)
    ui_counts = Counter((ui_identity(r)[0], ui_identity(r)[1]) for r in ui_rows)
    results = []
    for ui in ui_rows:
        number, tokens, phone_count = ui_identity(ui)
        record = {"sourceTenant": branch, "sourceNativeClientId": str(ui["source_id"]),
            "rawUiRow": ui, "originalUiIdProofVerified": False, "currentPackageOwnerProven": False,
            "sourcePhone": number, "sourceNameTokens": tokens, "crmClientId": None}
        proof = (original_proof or {}).get((branch, str(ui["source_id"])))
        if proof is not None:
            candidate = by_key.get(proof["sourceKey"])
            if (candidate is None or candidate["excelRow"] != proof["excelRow"] or
                candidate["contentHash"] != proof["contentHash"] or
                candidate["sourceFileSha256"] != proof["sourceFileSha256"] or
                full_name(candidate) != proof["sourceFullName"] or number != source_phone(proof["normalizedPhone"])):
                raise ValueError("ORIGINAL_PROOF_SOURCE_ROW_CONFLICT")
            reason, mapping = mapping_check(branch, candidate, mappings, clients, contacts, runs, proof["targetFullName"])
            if mapping and mapping["clientId"] != proof["targetClientId"]:
                raise ValueError("ORIGINAL_PROOF_NATIVE_TARGET_CONFLICT")
            if mapping and mapping["mappingVersion"] != f"yclients-clients-{branch}-20260927-phone-subset-v3":
                reason, mapping = "original_proof_import_version_conflict", None
            record["status"] = "original_import_ui_id_proven" if mapping else reason
            record["originalUiIdProofVerified"] = bool(mapping)
        elif phone_count != 1:
            record["status"] = "ui_phone_missing_or_ambiguous"
            results.append(record); continue
        elif not complete_name(ui["name"]):
            record["status"] = "ui_full_name_incomplete"
            results.append(record); continue
        elif ui_counts[(number, tokens)] != 1:
            record["status"] = "ui_identity_multiple_native_ids"
            results.append(record); continue
        else:
            candidates = by_identity.get((number, tokens), [])
            if len(candidates) != 1:
                record["status"] = "xls_identity_missing" if not candidates else "xls_identity_multiple_rows"
                results.append(record); continue
            candidate = candidates[0]
            reason, mapping = mapping_check(branch, candidate, mappings, clients, contacts, runs)
            record["status"] = "exact_reconstructed_crosswalk_candidate" if mapping else reason
        record["sourceProvenance"] = {k: candidate[k] for k in ["sourceKey", "sourceFileSha256", "excelRow", "contentHash"]}
        record["sourceFullName"] = full_name(candidate)
        if mapping:
            record["crmClientId"] = mapping["clientId"]
            record["nativeProvenance"] = mapping
        results.append(record)
    return results


def package_owner_candidate(row, identity_index):
    attrs = row.get("ownerAttributes", [])
    pairs = attrs.items() if isinstance(attrs, dict) else attrs
    phones = [source_phone(v) for k, v in pairs if k == "data-client_phone"]
    number = phones[0] if len(phones) == 1 else None
    lines = row["cells"][5].splitlines()
    result = {"sourceHref": row["sourceHref"], "sourceOwnerId": None, "identityProven": False,
              "candidate": None}
    if not number or len(lines) != 2 or source_phone(lines[0]) != number:
        result["status"] = "owner_phone_or_display_conflict"; return result
    match = re.fullmatch(r"\((.*)\)", lines[1].strip())
    display = match[1] if match else ""
    if not complete_name(display):
        result["status"] = "fresh_owner_name_truncated_or_incomplete"; return result
    candidates = identity_index.get((number, name_tokens(display)), [])
    if len(candidates) != 1:
        result["status"] = "fresh_owner_identity_missing" if not candidates else "fresh_owner_identity_multiple_source_ids"
        return result
    candidate = candidates[0]
    if not candidate["crmClientId"]:
        result["status"] = "historical_identity_chain_blocked"; return result
    result.update(status="historical_crosswalk_candidate_requires_current_owner_id",
        candidate={"sourceTenant": candidate["sourceTenant"], "sourceNativeClientId": candidate["sourceNativeClientId"],
                   "crmClientId": candidate["crmClientId"], "originalUiIdProofVerified": candidate["originalUiIdProofVerified"]})
    return result


def private_write(path, value):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
        f.write(value)


def prepare(crm_path, ui_dir, archive, output, proof_path=None, packages_path=None):
    crm_bytes = crm_path.read_bytes(); crm = json.loads(crm_bytes); network = str(crm["networkId"])
    entities = crm["records"]
    clients = {str(c["recordID"]): c for c in entities["clients"] if c.get("active") is True and
               not c.get("merged_into_id") and str(c.get("network_id")) == network}
    contacts, mappings = defaultdict(set), defaultdict(list)
    for c in entities["client_contacts"]:
        number = source_phone(c.get("normalized_value"))
        if number and c.get("active") is True and c.get("kind") == "phone" and str(c.get("network_id")) == network and str(c.get("client_id")) in clients:
            contacts[number].add(str(c["client_id"]))
    for r in entities["external_ids"]:
        if r.get("source_system") == "yclients" and r.get("entity_kind") == "clients" and str(r.get("network_id")) == network:
            mappings[(r["source_tenant"], r["external_id"])].append(r)
    runs = {str(r["recordID"]): r for r in entities.get("import_runs", []) if str(r.get("network_id")) == network}
    proof = None
    if proof_path:
        raw = proof_path.read_bytes()
        if sha(raw) != PINNED_PROOF_SHA:
            raise ValueError("ORIGINAL_PRODUCTION_PROOF_SHA_MISMATCH")
        proof = json.loads(raw)
        if proof["networkId"] != network:
            raise ValueError("ORIGINAL_PROOF_NETWORK_MISMATCH")
    proof_by_ui = {(m["sourceTenant"], m["sourceUiId"]): m for m in proof["matches"]} if proof else {}
    crosswalk, source_evidence, source_link_rows = [], [], []
    known_source_keys, source_ids = set(), set()
    for branch, folder in FOLDERS.items():
        xls_path, = (archive / folder).glob("Клиенты*.xls")
        file_sha = sha(xls_path.read_bytes())
        source_rows = parse_clients(_load_sheet(xls_path, "clients"), file_sha, branch)
        ui_path = ui_dir / f"clients-{branch}-ui-2026-09-24.json"
        ui_bytes = ui_path.read_bytes(); ui = json.loads(ui_bytes)
        if str(ui["branch_yclients_id"]) != branch or len(ui["records"]) != ui["count"]:
            raise ValueError("UI_CLIENT_CAPTURE_IDENTITY_INVALID")
        if proof and (proof["sourceManifest"][branch]["xlsSha256"] != file_sha or
                      proof["sourceManifest"][branch]["uiSnapshotSha256"] != sha(ui_bytes)):
            raise ValueError("ORIGINAL_PROOF_PINNED_UI_OR_XLS_MISMATCH")
        for u in ui["records"]:
            if not re.fullmatch(r"[1-9][0-9]*", str(u.get("source_id", ""))) or str(u["source_id"]) in source_ids:
                raise ValueError("UI_NATIVE_CLIENT_ID_INVALID_OR_DUPLICATE")
            source_ids.add(str(u["source_id"]))
        results = audit_ui_rows(branch, ui["records"], source_rows, mappings, clients, contacts, runs, proof_by_ui)
        crosswalk.extend(results)
        source_evidence.append({"sourceTenant": branch, "xlsSha256": file_sha, "xlsRows": len(source_rows),
            "uiSha256": sha(ui_bytes), "uiCapturedAt": ui.get("captured_at"), "uiRows": len(ui["records"]),
            "crosswalkStatusCounts": dict(Counter(r["status"] for r in results))})
        for r in source_rows:
            known_source_keys.add((branch, r["sourceKey"]))
            links = mappings.get((branch, r["sourceKey"]), [])
            source_link_rows.append({"sourceTenant": branch, "sourceKey": r["sourceKey"],
                "sourceFileSha256": file_sha, "excelRow": r["excelRow"], "contentHash": r["contentHash"],
                "mappingCount": len(links), "runProvenance": run_provenance(links[0], r, runs) if len(links) == 1 else None})
    visit_only_rows = []
    unresolved_mapping_keys = set(mappings) - known_source_keys
    for path in sorted((archive / FOLDERS["710247"]).glob("Отчет*запис*.xls")):
        file_sha = sha(path.read_bytes())
        for visit in parse_visits(_load_sheet(path, "visits"), file_sha, "710247"):
            synthetic = digest(["yclients-visit-only-client-v1", "710247", visit["sourceKey"]])
            if ("710247", synthetic) in unresolved_mapping_keys:
                links = mappings[("710247", synthetic)]
                visit_only_rows.append({"sourceTenant": "710247", "externalId": synthetic,
                    "origin": "importer_visit_only_client", "sourceVisitKey": visit["sourceKey"],
                    "sourceFileSha256": file_sha, "excelRowStart": visit["excelRowStart"],
                    "nativeMappings": [{"mappingId": l["recordID"], "clientId": l["target_record_id"],
                        "importRunId": l.get("import_run_id")} for l in links],
                    "sourceNativeClientId": None})
    summary = {"format": "epilaniya.package-owner-audit.v1", "crmSnapshotSha256": sha(crm_bytes),
        "crmCapturedAt": crm["capturedAt"], "sources": source_evidence, "uiNativeClientIds": len(crosswalk),
        "sourceXlsRows": len(source_link_rows), "sourceXlsRowsWithOneNativeMapping": sum(r["mappingCount"] == 1 for r in source_link_rows),
        "nativeMappingsNotInTheseXls": sum(len(v) for k, v in mappings.items() if k not in known_source_keys),
        "nativeMappingsReconstructedFromVisitOnlyImporter": len(visit_only_rows),
        "originalPinnedProofSupplied": bool(proof), "originalPinnedProofSha256": PINNED_PROOF_SHA if proof else None,
        "originalPinnedProofRows": len(proof_by_ui), "crosswalkStatusCounts": dict(Counter(r["status"] for r in crosswalk)),
        "sourceLineRunProvenanceCounts": dict(Counter(r["runProvenance"] or "not_single_mapped" for r in source_link_rows)),
        "currentPackageIdentityProven": 0, "importPerformed": False}
    package_results = []
    if packages_path:
        identity_index = defaultdict(list)
        for r in crosswalk:
            if r["sourcePhone"] and complete_name(r["rawUiRow"]["name"]):
                identity_index[(r["sourcePhone"], name_tokens(r["rawUiRow"]["name"]))].append(r)
        package_bytes = packages_path.read_bytes(); packages = json.loads(package_bytes)
        package_results = [package_owner_candidate(row, identity_index) for page in packages["pages"] for row in page["rows"]]
        summary.update(packageSnapshotSha256=sha(package_bytes), packageRows=len(package_results),
                       packageOwnerStatusCounts=dict(Counter(r["status"] for r in package_results)))
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    if output.is_symlink() or output.stat().st_mode & 0o077:
        raise ValueError("OUTPUT_NOT_PRIVATE")
    for name, rows in [("native-client-id-crosswalk.jsonl", crosswalk), ("xls-native-provenance.jsonl", source_link_rows),
                       ("visit-only-client-provenance.jsonl", visit_only_rows),
                       ("package-owner-candidates.jsonl", package_results)]:
        private_write(output / name, "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
    private_write(output / "summary.json", json.dumps(summary, ensure_ascii=False, indent=2) + "\n")
    return summary


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--crm-snapshot", type=Path, required=True)
    p.add_argument("--ui-dir", type=Path, required=True)
    p.add_argument("--archive-root", type=Path, required=True)
    p.add_argument("--output-dir", type=Path, required=True)
    p.add_argument("--phone-proof", type=Path)
    p.add_argument("--packages", type=Path)
    a = p.parse_args()
    try:
        print(json.dumps(prepare(a.crm_snapshot, a.ui_dir, a.archive_root, a.output_dir, a.phone_proof, a.packages), ensure_ascii=False, indent=2))
    except (ValueError, OSError, KeyError, TypeError) as e:
        code = str(e) if isinstance(e, ValueError) and re.fullmatch(r"[A-Z_]+", str(e)) else "OWNER_AUDIT_SOURCE_INVALID"
        print(json.dumps({"ok": False, "error": code}), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
