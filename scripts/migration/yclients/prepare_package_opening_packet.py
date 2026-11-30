#!/usr/bin/env python3
"""Prepare private, attachment-free WF-27 source openings; never contact CRM.

Every source instance remains in the packet. Only complete owner/type/rule/expiry
proofs are classified ready; review and archive records remain snapshot-only.
Native attachment IDs, operation keys, preview hashes and apply are deferred.
"""
from __future__ import annotations

import argparse
from collections import Counter
from copy import deepcopy
from datetime import datetime, time, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import unicodedata
from urllib.parse import parse_qs, urlsplit
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.migration.yclients.prepare_live_package_snapshot import parse_snapshot, parse_balance, capture_instant
from scripts.migration.yclients.prepare_package_owner_plan import active, crm_indexes, match_package, POLICY_VERSION
from scripts.migration.yclients.package_owner_aliases import load_aliases
from scripts.migration.yclients.stage_legacy_xls import _write_private

SOURCE_SHA = "ce51472ca35ab36644425cc2ce4e1317b1c728e7f39c9875c671d87747ca18b6"
TENANT = "624783"
ID = re.compile(r"[1-9][0-9]*\Z")
WORKING = {"Выпущен", "Активирован", "Активирован (Заморожен)", "Заморожен"}
BRANCH_LABELS = {"ворошиловский": "641454", "кировский": "705004", "красноармейский": "710247", "дзержинский": "1039752"}


def normalize(value):
    # Match receiving JavaScript NFKC/toLowerCase normalization exactly.
    return " ".join(unicodedata.normalize("NFKC", str(value or "")).lower().replace("ё", "е").split())


def require(ok, code):
    if not ok:
        raise ValueError(code)


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def type_id(url):
    parsed = urlsplit(str(url))
    match = re.fullmatch(r"/group_loyalty_abonement_types/edit/624783/([1-9][0-9]*)", parsed.path)
    require(parsed.scheme == "https" and parsed.netloc == "yclients.ru" and match, "TYPE_CATALOG_URL_INVALID")
    return match[1]


def derive_types(document, pinned_ids):
    require(document.get("sourceTenant") == TENANT, "TYPE_EVIDENCE_TENANT_INVALID")
    pages = document.get("instanceTypeEvidence")
    require(isinstance(pages, list), "TYPE_EVIDENCE_PAGES_INVALID")
    observed, keys, counts, derived = set(), set(), {}, {}
    for page in pages:
        url = urlsplit(str(page.get("url", "")))
        query = parse_qs(url.query, keep_blank_values=True)
        source_type = page.get("sourceTypeId")
        page_values = query.get("page", [])
        number = "1" if not page_values or page_values == [""] else page_values[0]
        count = str(page.get("count", ""))
        type_values = query.get("type[0]", []) + query.get("type[]", [])
        ids = page.get("ids")
        require(isinstance(source_type, str) and ID.fullmatch(source_type) and url.scheme == "https" and url.netloc == "yclients.ru"
                and url.path == "/group_loyalty_abonements/624783" and type_values == [source_type]
                and not any(k.startswith("type[") and k not in {"type[0]", "type[]"} for k in query)
                and len(page_values) <= 1 and ID.fullmatch(number) and query.get("editable_length") == ["100"]
                and re.fullmatch(r"\d+", count) and isinstance(ids, list)
                and all(isinstance(i, str) and ID.fullmatch(i) for i in ids) and len(ids) == len(set(ids)), "TYPE_EVIDENCE_PAGE_INVALID")
        capture_instant(page.get("capturedAt"))
        total, offset, key = int(count), (int(number) - 1) * 100, (source_type, number)
        require(total <= 2**53-1 and offset <= 2**53-1 and key not in keys and offset < max(total, 1)
                and len(ids) == min(100, max(0, total-offset)) and counts.get(source_type, total) == total, "TYPE_EVIDENCE_PAGE_COUNT_OR_DUPLICATE")
        keys.add(key)
        counts[source_type] = total
        for instance in ids:
            require(instance not in observed, "TYPE_EVIDENCE_INSTANCE_DUPLICATE")
            observed.add(instance)
            if instance in pinned_ids:
                derived[instance] = source_type
    return derived, {"pageCount": len(pages), "observedIds": len(observed), "pinnedMappedIds": len(derived),
                     "laterObservedIdsExcluded": len(observed - set(pinned_ids)), "typeCounts": dict(sorted(counts.items()))}


def native_catalog(snapshot):
    network, records = str(snapshot.get("networkId", "")), snapshot.get("records", {})
    require(ID.fullmatch(network) is not None, "CRM_NETWORK_INVALID")
    branches, services = {}, {}
    for row in records.get("branches", []):
        if str(row.get("network_id")) == network and active(row) and not row.get("deletedAt"):
            code = row.get("code")
            zone = row.get("timezone")
            offset = capture_instant(snapshot["capturedAt"]).astimezone(ZoneInfo(zone)).utcoffset().total_seconds() if zone in {"Europe/Moscow", "Europe/Volgograd"} else None
            require(code not in branches and ID.fullmatch(str(row.get("recordID", ""))) and offset == 10800, "CRM_BRANCH_CODE_OR_TIMEZONE_INVALID")
            branches[code] = row
    for row in records.get("services", []):
        if str(row.get("network_id")) == network and active(row) and not row.get("deletedAt"):
            services.setdefault((normalize(row.get("category")), normalize(row.get("name"))), []).append(row)
    return branches, services


EMPTY_CONDITIONS = "Время действия\nПо умолчанию абонемент действует в любой день и в любое время. Вы можете это изменить. Например, разрешить только вечерние посещения\nДобавить условие"
DOM_KEYS = {"sourceTenant", "sourceTypeId", "url", "capturedAt", "title", "heading", "chips", "conditionsRaw", "controls", "formRawText", "sections", "selectServices", "periodUnit"}
DOM_CONTROL_KEYS = {"ariaChecked", "ariaLabel", "checked", "classes", "disabled", "labels", "locator", "renderedSelectText", "role", "selectedValues", "shadowRoles", "tag", "text", "type", "value"}


def rendered_core(raw):
    """Extract collected DOM choices, without manufacturing missing selections.

    Native checked is false on YCLIENTS DIV widgets even when selected. Their
    explicit ariaChecked is the source fact. The original capture is retained
    separately in the manifest and, for supported rules, beside this core.
    """
    if "chips" not in raw:
        return deepcopy(raw)
    require(set(raw) <= DOM_KEYS and raw.get("sourceTenant") == TENANT, "RULE_FIELD_UNSUPPORTED")
    require(all(isinstance(raw.get(k), list) for k in ("controls", "chips", "sections", "selectServices")), "RULE_RAW_FIELDS_INVALID")
    core = {k: deepcopy(raw.get(k)) for k in ("sourceTypeId", "url", "capturedAt", "title", "conditionsRaw")}
    if normalize(core["conditionsRaw"]) == normalize(EMPTY_CONDITIONS):
        core["conditionsRaw"] = "Добавить условие"
    chips = raw["chips"]
    require(all(isinstance(c, dict) and set(c) <= {"active", "classes", "locator", "text"}
                and type(c.get("active")) is bool for c in chips), "RULE_CHIP_INVALID")
    balance = [c for c in chips if c["active"] and c.get("text") in {"Ограниченное", "Безлимитное", "Разбить по услугам"}]
    require(len(balance) == 1, "RULE_BALANCE_MODE_UNSUPPORTED")
    core["balanceMode"] = balance[0]["text"]
    core["period"] = [{"locator": c.get("locator"), "text": c.get("text")} for c in chips
                      if c["active"] and str(c.get("locator", "")).startswith("chip_period_")]
    core["services"] = deepcopy(raw["selectServices"])
    controls, roles = [], []
    for c in raw["controls"]:
        require(isinstance(c, dict) and set(c) <= DOM_CONTROL_KEYS, "RULE_FIELD_UNSUPPORTED")
        locator, role = c.get("locator"), c.get("role")
        if role in {"checkbox", "radio"}:
            require(c.get("ariaChecked") in {"true", "false"}, "RULE_CHECKED_INVALID")
            roles.append({"locator": locator, "role": role, "checked": c["ariaChecked"], "text": c.get("text")})
        elif locator == "select_salon":
            selected = c.get("selectedValues")
            require(isinstance(selected, list) and all(isinstance(x, dict) and set(x) <= {"text", "value"} for x in selected), "RULE_BRANCH_IDS_INVALID")
            controls.append({"locator": locator, "value": c.get("value")})
            controls.append({"locator": None, "tag": "SELECT", "type": "select-multiple", "selectedOptions": deepcopy(selected)})
        elif locator in {"y-core-card-select", "y-core-toggle", "input_online_sale_title", "input_online_sale_price"}:
            # Sales presentation and eligibility cards are not a duration,
            # service, branch or activation selection. Preserve in raw proof.
            continue
        else:
            controls.append({k: c[k] for k in ("locator", "tag", "type", "value") if k in c})
    core.update(controls=controls, roles=roles)
    period_unit = raw.get("periodUnit")
    if period_unit is not None:
        require(isinstance(period_unit, dict) and set(period_unit) <= {"sectionText", "selects", "value", "unitControl"}
                and ("selects" in period_unit and "sectionText" in period_unit or period_unit.get("unitControl") is not None), "RULE_PERIOD_UNIT_INVALID")
        legacy_selectors = "selects" in period_unit or "sectionText" in period_unit
        require(not legacy_selectors or "sectionText" in period_unit and isinstance(period_unit.get("selects"), list), "RULE_PERIOD_UNIT_INVALID")
        duration_controls = [c for c in controls if c.get("locator") == "input_period_of_use"]
        require(len(duration_controls) == 1 and period_unit.get("value") == duration_controls[0].get("value"), "RULE_PERIOD_UNIT_VALUE_MISMATCH")
        require(all(isinstance(s, dict) and set(s) <= {"selected", "text", "renderedValue"} and isinstance(s.get("selected"), list)
                    and len(s["selected"]) <= 1 and isinstance(s.get("text"), str)
                    and ("renderedValue" not in s or isinstance(s["renderedValue"], str)) for s in period_unit.get("selects", [])), "RULE_PERIOD_UNIT_INVALID")
        sections = [s.get("text") for s in raw["sections"] if isinstance(s, dict) and "Срок действия" in str(s.get("text", ""))]
        require(len(sections) == 1 and (not legacy_selectors or normalize(period_unit.get("sectionText")) == normalize(sections[0])), "RULE_PERIOD_UNIT_SECTION_MISMATCH")
        unit_tokens = [line.strip() for line in sections[0].splitlines() if line.strip() in {"д.", "мес.", "г."}]
        rendered_units = [normalize(s["text"]) for s in period_unit.get("selects", [])]
        freeze = any(r.get("locator") == "checkbox_allow_freeze" and r.get("checked") == "true" for r in roles)
        require(not legacy_selectors or 0 < len(rendered_units) <= 2 and (len(rendered_units) == 1 or freeze)
                and len(rendered_units) <= len(unit_tokens)
                and rendered_units == [normalize(u) for u in unit_tokens[:len(rendered_units)]], "RULE_PERIOD_UNIT_CONTRADICTION")
        for index, unit_select in enumerate(period_unit.get("selects", [])):
            for selected in unit_select["selected"]:
                require(isinstance(selected, dict) and set(selected) <= {"value", "text"}
                        and isinstance(selected.get("value"), str) and ID.fullmatch(selected["value"])
                        and isinstance(selected.get("text"), str)
                        and (selected["text"] == "" or normalize(selected["text"]) == normalize(unit_tokens[index])), "RULE_PERIOD_UNIT_CONTRADICTION")
        direct = period_unit.get("unitControl")
        if direct is not None:
            require(isinstance(direct, dict) and set(direct) <= {"locator", "text", "capturedAt", "disabled", "selected"}
                    and direct.get("locator") == "select_unit_of_period" and unit_tokens and direct.get("text") == unit_tokens[0]
                    and type(direct.get("disabled")) in {str, bool} and str(direct["disabled"]).lower() in {"true", "false"}
                    and isinstance(direct.get("selected"), list) and len(direct["selected"]) <= 1, "RULE_DIRECT_PERIOD_UNIT_INVALID")
            require(capture_instant(direct.get("capturedAt")) >= capture_instant(raw.get("capturedAt")), "RULE_DIRECT_PERIOD_UNIT_STALE")
            for selected in direct["selected"]:
                require(isinstance(selected, dict) and set(selected) <= {"value", "text"}
                        and isinstance(selected.get("value"), str) and ID.fullmatch(selected["value"])
                        and isinstance(selected.get("text"), str)
                        and (selected["text"] == "" or selected["text"] == direct["text"]), "RULE_DIRECT_PERIOD_UNIT_INVALID")
        core["periodUnit"] = deepcopy(period_unit)
        # Retain the selector itself in rawRenderedRule. A rendered month/year
        # label is not silently converted into a number of days.
    if any(r.get("locator") in {"checkbox_custom_period", "checkbox_allow_freeze"} and r["checked"] == "true" for r in roles):
        # Visible unit tokens are retained for conflict detection only. They do
        # not prove a calendar duration or license a days conversion.
        core["unsupportedPeriodUnits"] = [line.strip() for s in raw["sections"]
            if isinstance(s, dict) and "Срок действия" in str(s.get("text", ""))
            for line in s["text"].splitlines() if line.strip() in {"д.", "мес.", "г."}]
    return core


def rule_fingerprint(raw):
    """Compare source choices, retaining unknown substantive fields fail-closed."""
    try:
        raw = rendered_core(raw)
    except ValueError:
        return encoded({k: v for k, v in raw.items() if k not in {"capturedAt", "bodyText", "formRawText", "heading", "url"}})
    ignored = {"capturedAt", "bodyText", "url", "controls", "roles", "period", "services", "title", "conditionsRaw", "balanceMode", "periodUnit"}
    fingerprint = {k: v for k, v in raw.items() if k not in ignored}
    fingerprint.update(title=normalize(raw.get("title")), conditionsRaw=normalize(raw.get("conditionsRaw")), balanceMode=normalize(raw.get("balanceMode")))
    if raw.get("periodUnit"):
        unit = raw["periodUnit"]
        fingerprint["periodUnit"] = {"value": unit["value"], "renderedUnits": [s["text"] for s in unit.get("selects", [])],
            "directUnit": {k: unit["unitControl"].get(k) for k in ["locator", "text"]} if unit.get("unitControl") else None}
    controls, service_pairs, category = [], [], None
    for c in raw.get("controls", []):
        require(isinstance(c, dict), "RULE_MALFORMED")
        locator = c.get("locator") or None
        if locator == "select_category":
            category = normalize(c.get("value"))
        elif locator == "select_service":
            service_pairs.append([category, normalize(c.get("value"))])
        if not locator and c.get("tag") == "INPUT" and c.get("value") == "":
            continue
        if locator == "select_salon" and c.get("value") in {"", None}:
            continue
        if not locator and c.get("tag") == "SELECT" and c.get("type") == "select-one" and c.get("value") in {"0", "2"}:
            continue
        # Text attached to options and input widget types are presentation;
        # selected option values and named control values carry the rule.
        value = {"locator": locator, "value": normalize(c.get("value"))}
        if not locator:
            value.update(tag=c.get("tag"), type=c.get("type"))
        if "selectedOptions" in c:
            value["selectedValues"] = sorted(str(o.get("value")) for o in c["selectedOptions"])
            if c.get("type") == "select-multiple":
                value.pop("value", None)  # first-selected native value is redundant
        value.update({k: v for k, v in c.items() if k not in {"locator", "tag", "type", "value", "selectedOptions"}})
        controls.append(value)
    fingerprint["controls"] = sorted(controls, key=lambda x: encoded(x))
    fingerprint["serviceCategoryPairs"] = sorted(service_pairs, key=lambda x: encoded(x))
    roles = []
    for r in raw.get("roles", []):
        require(isinstance(r, dict), "RULE_MALFORMED")
        role = {"role": r.get("role"), "locator": None if r.get("role") == "radio" else r.get("locator") or None, "checked": str(r.get("checked")).lower()}
        if r.get("role") == "radio" or not role["locator"]:
            role["text"] = normalize(r.get("text"))
        role.update({k: v for k, v in r.items() if k not in {"role", "locator", "checked", "text"}})
        roles.append(role)
    fingerprint["roles"] = sorted(roles, key=lambda x: encoded(x))
    fingerprint["period"] = sorted([{**p, "text": normalize(p.get("text"))} for p in raw.get("period", [])], key=lambda x: encoded(x))
    fingerprint["services"] = sorted(normalize(x) for x in raw.get("services", []))
    return encoded(fingerprint)


def merge_rendered_rules(embedded, separate=None):
    require(isinstance(embedded, list), "RENDERED_RULES_INVALID")
    external = []
    if separate is not None:
        if isinstance(separate, list):
            external = separate
        else:
            require(isinstance(separate, dict) and separate.get("sourceTenant") == TENANT
                    and separate.get("sourceSystem", "yclients") == "yclients", "RENDERED_RULES_SOURCE_INVALID")
            external = separate.get("renderedRules", separate.get("rules"))
        require(isinstance(external, list), "RENDERED_RULES_INVALID")
    unique, captures, seen = {}, [], {}
    for raw in [*embedded, *external]:
        require(isinstance(raw, dict) and isinstance(raw.get("sourceTypeId"), str) and ID.fullmatch(raw["sourceTypeId"]), "RENDERED_RULE_ID_INVALID")
        require(type_id(raw.get("url")) == raw["sourceTypeId"], "RULE_TYPE_URL_INVALID")
        capture_instant(raw.get("capturedAt"))
        key, fingerprint = raw["sourceTypeId"], rule_fingerprint(raw)
        require(key not in seen or seen[key] == fingerprint, "RULE_DUPLICATE_CONFLICT")
        seen[key] = fingerprint
        unique[key] = deepcopy(raw)  # later equivalent capture may contain richer proof
        captures.append(deepcopy(raw))
    return list(unique.values()), captures, {"embeddedCaptures": len(embedded), "separateCaptures": len(external),
        "uniqueTypeRules": len(unique), "equivalentDuplicateCaptures": len(captures)-len(unique)}


CATEGORY_PROOF_FORMAT = "epilaniya.package-category-services-proof.v1"


def validate_category_service_proof(document, snapshot, source_as_of=None):
    """Validate complete source category membership, never infer it from CRM.

    Rows are source observations, not a hand-selected native member list. A
    source header count and all pages are mandatory. Raw rendered/export rows
    stay in the attachment. Native ID, name, category and activity all agree.
    """
    if document is None:
        return {}, {}
    require(isinstance(document, dict) and set(document) <= {"format", "sourceSystem", "sourceTenant", "categories"}
            and document.get("format") == CATEGORY_PROOF_FORMAT and document.get("sourceSystem") == "yclients"
            and document.get("sourceTenant") == TENANT and isinstance(document.get("categories"), list), "CATEGORY_SERVICE_PROOF_SOURCE_INVALID")
    records, network = snapshot["records"], str(snapshot["networkId"])
    indexes, errors = {}, {}
    for category in document["categories"]:
        require(isinstance(category, dict) and isinstance(category.get("categoryName"), str) and normalize(category["categoryName"]), "CATEGORY_SERVICE_PROOF_CATEGORY_INVALID")
        key = normalize(category["categoryName"])
        require(key not in indexes and key not in errors, "CATEGORY_SERVICE_PROOF_CATEGORY_DUPLICATE")
        try:
            require(set(category) <= {"sourceCategoryId", "categoryName", "capturedAt", "sourceBranchIds", "complete", "pages", "rawSourceJson", "branchEligibilityBasis"}
                    and category.get("complete") is True, "CATEGORY_SERVICE_PROOF_INCOMPLETE")
            require(category.get("branchEligibilityBasis") == "exactpresent_currentbranchcatalog", "CATEGORY_SERVICE_PROOF_ELIGIBILITY_BASIS_UNSUPPORTED")
            category_id = category.get("sourceCategoryId")
            branch_ids = category.get("sourceBranchIds")
            require(isinstance(category_id, str) and ID.fullmatch(category_id) and isinstance(branch_ids, list) and branch_ids
                    and all(isinstance(i, str) and ID.fullmatch(i) for i in branch_ids) and len(set(branch_ids)) == len(branch_ids), "CATEGORY_SERVICE_PROOF_SCOPE_INVALID")
            captured = capture_instant(category.get("capturedAt"))
            pages = category.get("pages")
            require(isinstance(pages, list) and pages, "CATEGORY_SERVICE_PROOF_INCOMPLETE")
            total, size, members, page_numbers, capture_times = None, None, [], [], []
            def observed_capture(value):
                instant = capture_instant(value)
                require(instant <= captured and (captured-instant).total_seconds() <= 86400
                        and (source_as_of is None or abs((instant-source_as_of).total_seconds()) <= 86400), "CATEGORY_SERVICE_PROOF_CHANGED_OR_STALE")
                capture_times.append(instant)
                return instant
            for page in pages:
                require(isinstance(page, dict) and set(page) <= {"page", "pageSize", "totalCount", "url", "capturedAt", "rows", "rawSourceJson", "headerText", "paginationObserved"}, "CATEGORY_SERVICE_PROOF_PAGE_INVALID")
                number, page_size, count = page.get("page"), page.get("pageSize"), page.get("totalCount")
                require(type(number) is int and type(page_size) is int and type(count) is int and number >= 1 and 1 <= page_size <= 100
                        and 1 <= count <= 2**53-1 and isinstance(page.get("rows"), list), "CATEGORY_SERVICE_PROOF_PAGE_INVALID")
                parsed = urlsplit(str(page.get("url", "")))
                require(parsed.scheme == "https" and parsed.netloc == "yclients.ru"
                        and parsed.path == f"/group_services/services_in_category/{TENANT}/{category_id}", "CATEGORY_SERVICE_PROOF_URL_INVALID")
                observed_capture(page.get("capturedAt"))
                require((total is None or total == count)
                        and (size is None or size == page_size), "CATEGORY_SERVICE_PROOF_CHANGED_OR_STALE")
                require(isinstance(page.get("rawSourceJson"), dict) and page["rawSourceJson"], "CATEGORY_SERVICE_PROOF_RAW_MISSING")
                header = re.fullmatch(r"услуги\s*:?\s*(\d+)", normalize(page.get("headerText")))
                require(header is not None and int(header[1]) == count, "CATEGORY_SERVICE_PROOF_HEADER_COUNT_MISMATCH")
                total, size = count, page_size
                page_numbers.append(number)
                offset = (number-1)*size
                require(offset < total and len(page["rows"]) == min(size, total-offset), "CATEGORY_SERVICE_PROOF_INCOMPLETE")
                raw_page = page["rawSourceJson"]
                raw_network, raw_catalogs = raw_page.get("networkCategoryPage"), raw_page.get("branchCatalogs")
                require(isinstance(raw_network, dict) and raw_network.get("url") == page["url"]
                        and raw_network.get("capturedAt") == page["capturedAt"] and isinstance(raw_network.get("rows"), list)
                        and len(raw_network["rows"]) == len(page["rows"]), "CATEGORY_SERVICE_PROOF_NETWORK_RAW_MISMATCH")
                count_page = raw_page.get("networkCategoryCountPage")
                require(isinstance(count_page, dict) and count_page.get("url") == f"https://yclients.ru/group_services/{TENANT}"
                        and isinstance(count_page.get("dom"), str) and category["categoryName"] in count_page["dom"]
                        and re.search(re.escape(category["categoryName"])+r".{0,80}Услуги\s*:?\s*"+str(count)+r"\b", count_page["dom"], re.S), "CATEGORY_SERVICE_PROOF_HEADER_COUNT_MISMATCH")
                observed_capture(count_page.get("capturedAt"))
                require(isinstance(raw_catalogs, list) and len(raw_catalogs) == len(branch_ids)
                        and {x.get("sourceBranchId") for x in raw_catalogs if isinstance(x, dict)} == set(branch_ids), "CATEGORY_SERVICE_PROOF_BRANCH_RAW_MISMATCH")
                for raw_catalog in raw_catalogs:
                    require(raw_catalog.get("url") == f"https://yclients.ru/settings/service_categories/{raw_catalog['sourceBranchId']}/"
                            and raw_catalog.get("sourceCategoryId") == category_id and normalize(raw_catalog.get("categoryName")) == key
                            and raw_catalog.get("paginator") in (None, [], "none") and isinstance(raw_catalog.get("rows"), list)
                            and isinstance(raw_catalog.get("dom"), str), "CATEGORY_SERVICE_PROOF_BRANCH_RAW_MISMATCH")
                    branch_count = re.search(re.escape(category["categoryName"])+r".{0,100}Содержит услуг:\s*(\d+)", raw_catalog["dom"], re.S)
                    require(branch_count is not None and int(branch_count[1]) == len(raw_catalog["rows"])
                            and len(raw_catalog["rows"]) <= count, "CATEGORY_SERVICE_PROOF_BRANCH_COUNT_MISMATCH")
                    observed_capture(raw_catalog.get("capturedAt"))
                for row in page["rows"]:
                    require(isinstance(row, dict) and set(row) <= {"sourceServiceId", "name", "categoryName", "eligibleSourceBranchIds", "rawSourceJson"}
                            and isinstance(row.get("sourceServiceId"), str) and ID.fullmatch(row["sourceServiceId"])
                            and isinstance(row.get("name"), str) and normalize(row["name"]) and row["name"] != "Все услуги"
                            and normalize(row.get("categoryName")) == key, "CATEGORY_SERVICE_PROOF_MEMBER_INVALID")
                    eligible = row.get("eligibleSourceBranchIds")
                    require(isinstance(eligible, list) and all(isinstance(i, str) and ID.fullmatch(i) for i in eligible)
                            and len(set(eligible)) == len(eligible) and set(eligible) <= set(branch_ids), "CATEGORY_SERVICE_PROOF_ELIGIBILITY_INVALID")
                    require(isinstance(row.get("rawSourceJson"), dict) and row["rawSourceJson"], "CATEGORY_SERVICE_PROOF_RAW_MISSING")
                    raw_row = row["rawSourceJson"]
                    network_row, branch_rows = raw_row.get("networkRow"), raw_row.get("branchRows")
                    network_href = f"/group_services/service_edit/{TENANT}/{category_id}/{row['sourceServiceId']}"
                    require(isinstance(network_row, dict) and network_row in raw_network["rows"]
                            and any(link.get("href") == network_href and normalize(link.get("text")) == normalize(row["name"])
                                    for link in network_row.get("links", []) if isinstance(link, dict)), "CATEGORY_SERVICE_PROOF_NETWORK_RAW_MISMATCH")
                    require(isinstance(branch_rows, list) and len(branch_rows) == len(eligible)
                            and {x.get("sourceBranchId") for x in branch_rows if isinstance(x, dict)} == set(eligible), "CATEGORY_SERVICE_PROOF_BRANCH_RAW_MISMATCH")
                    for observed in branch_rows:
                        raw_branch = observed.get("row")
                        branch_id = observed["sourceBranchId"]
                        require(observed.get("url") == f"https://yclients.ru/settings/service_categories/{branch_id}/"
                                and isinstance(raw_branch, dict) and raw_branch.get("href") == f"/settings/services_edit/basic/{branch_id}/{category_id}/{row['sourceServiceId']}"
                                and normalize(raw_branch.get("name")) == normalize(row["name"])
                                and isinstance(raw_branch.get("html"), str) and 'class="service-table-row"' in raw_branch["html"]
                                and f'data-locator="service_item_{row["sourceServiceId"]}"' in raw_branch["html"]
                                and raw_branch in next(x["rows"] for x in raw_catalogs if x["sourceBranchId"] == branch_id), "CATEGORY_SERVICE_PROOF_BRANCH_RAW_MISMATCH")
                        observed_capture(observed.get("capturedAt"))
                    links = [e for e in records.get("external_ids", []) if str(e.get("network_id")) == network
                        and e.get("source_system") == "yclients" and e.get("entity_kind") == "services"
                        and e.get("target_module") == "services" and e.get("external_id") == row["sourceServiceId"] and not e.get("deletedAt")]
                    targets = {links[0].get("target_record_id")} if len(links) == 1 else set()
                    matches = [s for s in records.get("services", []) if str(s.get("network_id")) == network and active(s) and not s.get("deletedAt")
                        and normalize(s.get("name")) == normalize(row["name"]) and normalize(s.get("category")) == key]
                    native_error = "CATEGORY_SERVICE_PROOF_NATIVE_MAPPING_NOT_UNIQUE" if len(links) != 1 else "CATEGORY_SERVICE_PROOF_NATIVE_EXACT_MATCH_FAILED" if len(matches) != 1 or matches[0]["recordID"] not in targets else None
                    members.append({"sourceServiceId": row["sourceServiceId"], "targetServiceId": str(matches[0]["recordID"]) if native_error is None else None,
                        "nativeMappingError": native_error, "eligibleSourceBranchIds": eligible, "name": row["name"]})
            require(page_numbers == list(range(1, (total+size-1)//size+1)) and len(members) == total
                    and len({m["sourceServiceId"] for m in members}) == total, "CATEGORY_SERVICE_PROOF_INCOMPLETE_OR_DUPLICATE")
            source_members = {member["sourceServiceId"] for member in members}
            for page in pages:
                for raw_catalog in page["rawSourceJson"]["branchCatalogs"]:
                    observed_ids = []
                    for raw_branch in raw_catalog["rows"]:
                        match = re.fullmatch(r"/settings/services_edit/basic/"+raw_catalog["sourceBranchId"]+"/"+category_id+r"/([1-9][0-9]*)", str(raw_branch.get("href", "")))
                        require(match is not None and match[1] in source_members, "CATEGORY_SERVICE_PROOF_BRANCH_RAW_MISMATCH")
                        observed_ids.append(match[1])
                    expected_ids = {member["sourceServiceId"] for member in members if raw_catalog["sourceBranchId"] in member["eligibleSourceBranchIds"]}
                    require(len(set(observed_ids)) == len(observed_ids) and set(observed_ids) == expected_ids, "CATEGORY_SERVICE_PROOF_BRANCH_MEMBERSHIP_MISMATCH")
            indexes[key] = {"sourceCategoryId": category_id, "categoryName": category["categoryName"], "capturedAt": captured,
                            "oldestCatalogCaptureAt": min(capture_times), "newestCatalogCaptureAt": max(capture_times),
                            "sourceBranchIds": branch_ids, "members": sorted(members, key=lambda m: int(m["sourceServiceId"]))}
        except (ValueError, KeyError, TypeError) as exc:
            errors[key] = str(exc) if isinstance(exc, ValueError) else "CATEGORY_SERVICE_PROOF_MALFORMED"
    return indexes, errors


def normalize_rule(raw, branches, services, titles, category_proofs=None, category_errors=None):
    """Limited/common-pool only, preserving the full collected rendered object."""
    original = raw
    raw = rendered_core(raw)
    rule = deepcopy(raw)
    if "chips" in original:
        rule["rawRenderedRule"] = deepcopy(original)
    require(set(raw) <= {"sourceTypeId", "url", "capturedAt", "title", "balanceMode", "conditionsRaw", "controls", "roles", "period", "services", "bodyText", "unsupportedPeriodUnits", "periodUnit"}, "RULE_FIELD_UNSUPPORTED")
    source_type = str(raw.get("sourceTypeId", ""))
    require(ID.fullmatch(source_type) and type_id(raw.get("url")) == source_type, "RULE_TYPE_URL_INVALID")
    capture_instant(raw.get("capturedAt"))
    require(source_type in titles and normalize(raw.get("title")) == normalize(titles[source_type]), "RULE_CATALOG_TITLE_MISMATCH")
    require(raw.get("balanceMode") in {"Ограниченное", "Разбить по услугам"}, "RULE_BALANCE_MODE_UNSUPPORTED")
    split = raw["balanceMode"] == "Разбить по услугам"
    require(isinstance(raw.get("conditionsRaw"), str) and normalize(raw["conditionsRaw"]) in {"", "добавить условие"}, "RULE_CONDITIONS_UNSUPPORTED")
    controls, roles, periods = raw.get("controls"), raw.get("roles"), raw.get("period")
    require(all(isinstance(x, list) for x in [controls, roles, periods]), "RULE_RAW_FIELDS_INVALID")
    require(all(isinstance(c, dict) and set(c) <= {"locator", "tag", "type", "value", "selectedOptions"} for c in controls)
            and all(isinstance(r, dict) and set(r) <= {"locator", "role", "checked", "text"} for r in roles)
            and all(isinstance(p, dict) and set(p) <= {"locator", "text"} for p in periods), "RULE_FIELD_UNSUPPORTED")
    checkbox_ids = [r.get("locator") for r in roles if r.get("role") == "checkbox"]
    require(len(checkbox_ids) == len(set(checkbox_ids)), "RULE_CHECKBOX_DUPLICATE")
    select = lambda locator: [c for c in controls if c.get("locator") == locator]
    title, common = select("input_title"), select("input_united_balance_services_count")
    require(len(title) == 1 and title[0].get("value") == raw.get("title"), "RULE_TITLE_MISMATCH")
    split_counts = [c for c in controls if re.fullmatch(r"input_count_[1-9][0-9]*", str(c.get("locator", "")))]
    require(not common and len(split_counts) == 1 and re.fullmatch(r"[1-9][0-9]*", str(split_counts[0].get("value", "")))
            and int(split_counts[0]["value"]) <= 2**53-1 if split
            else len(common) == 1 and not split_counts and re.fullmatch(r"\d+", str(common[0].get("value", ""))), "RULE_SINGLE_SPLIT_POOL_UNSUPPORTED" if split else "RULE_COMMON_POOL_UNSUPPORTED")
    branch_selectors = [c for c in controls if c.get("tag") == "SELECT" and c.get("type") == "select-multiple"]
    require(len(branch_selectors) == 1, "RULE_BRANCH_SELECTOR_INVALID")
    selected = branch_selectors[0].get("selectedOptions", [])
    tenants = [x.get("value") for x in selected]
    require(tenants and all(isinstance(t, str) and ID.fullmatch(t) for t in tenants) and len(set(tenants)) == len(tenants), "RULE_BRANCH_IDS_INVALID")
    mapped_tenants = [t for t in tenants if "YC-"+t in branches]
    require(mapped_tenants, "RULE_NATIVE_BRANCH_NOT_FOUND")
    known_controls = {"input_title", "input_cost", "input_united_balance_services_count", "select_category", "select_service", "select_salon", "input_period_of_use", "input_freeze_limit"}
    category, service_ids, service_names, category_selections = None, [], [], []
    services_by_branch = {str(branches["YC-"+tenant]["recordID"]): [] for tenant in mapped_tenants}
    for c in controls:
        locator = c.get("locator")
        if locator == "select_category":
            category = c.get("value")
        elif locator == "select_service":
            if c.get("value") == "Все услуги":
                require(not split and category, "RULE_SINGLE_SPLIT_POOL_UNSUPPORTED")
                proof = (category_proofs or {}).get(normalize(category))
                require(proof is not None, (category_errors or {}).get(normalize(category), "CATEGORY_WILDCARD_ELIGIBLE_SET_UNPROVEN"))
                require(set(mapped_tenants) <= set(proof["sourceBranchIds"]), "CATEGORY_SERVICE_PROOF_BRANCH_ELIGIBILITY_UNPROVEN")
                eligible_members = [member for member in proof["members"] if set(mapped_tenants) & set(member["eligibleSourceBranchIds"])]
                for member in eligible_members:
                    require(member["nativeMappingError"] is None, member["nativeMappingError"])
                targets = [member["targetServiceId"] for member in eligible_members]
                require(len(set(targets)) == len(targets), "CATEGORY_SERVICE_PROOF_NATIVE_TARGET_DUPLICATE")
                source_matrix = {}
                for tenant in mapped_tenants:
                    eligible = [member for member in proof["members"] if tenant in member["eligibleSourceBranchIds"]]
                    require(eligible, "CATEGORY_SERVICE_PROOF_BRANCH_ELIGIBILITY_UNPROVEN")
                    source_matrix[tenant] = [member["sourceServiceId"] for member in eligible]
                    services_by_branch[str(branches["YC-"+tenant]["recordID"])].extend(member["targetServiceId"] for member in eligible)
                service_ids.extend(targets)
                category_selections.append({"categoryName": category, "sourceCategoryId": proof["sourceCategoryId"], "selector": "Все услуги",
                    "sourceServiceIds": [member["sourceServiceId"] for member in proof["members"]], "targetServiceIds": targets,
                    "sourceEligibleIdsByBranch": source_matrix})
            else:
                matches = services.get((normalize(category), normalize(c.get("value"))), [])
                require(category and c.get("value") and len(matches) == 1, "RULE_SERVICE_CATEGORY_NOT_UNIQUE_ACTIVE")
                service_ids.append(str(matches[0]["recordID"]))
                for branch_services in services_by_branch.values():
                    branch_services.append(str(matches[0]["recordID"]))
            service_names.append(c["value"])
        elif locator == "select_salon":
            require(c.get("value") in ("", None), "RULE_EXTRA_SALON_CONDITION_UNSUPPORTED")
        elif locator not in known_controls:
            require(c in branch_selectors or split and c in split_counts or (not locator and c.get("tag") == "INPUT" and c.get("value") == "")
                    or (not locator and c.get("tag") == "SELECT" and c.get("type") == "select-one" and c.get("value") in {"0", "2"}), "RULE_CONTROL_UNSUPPORTED")
    require(service_ids and len(set(service_ids)) == len(service_ids), "RULE_SERVICES_DUPLICATE_OR_EMPTY")
    require(not split or len(service_ids) == len(service_names) == 1 and service_names[0] != "Все услуги", "RULE_SINGLE_SPLIT_POOL_UNSUPPORTED")
    require(raw.get("services") == service_names, "RULE_SERVICE_LIST_MISMATCH")
    custom = any(r.get("locator") == "checkbox_custom_period" and r.get("checked") in (True, "true") for r in roles)
    match = re.fullmatch(r"chip_period_(\d+)", str(periods[0].get("locator", ""))) if len(periods) == 1 else None
    if custom:
        values = select("input_period_of_use")
        require(not periods and len(values) == 1 and re.fullmatch(r"[1-9][0-9]*", str(values[0].get("value", ""))), "RULE_CUSTOM_DURATION_INVALID")
    else:
        require(match and 0 < int(match[1]) <= 2**53-1 and periods[0].get("text") == f"{int(match[1])} дней", "RULE_DURATION_UNSUPPORTED")
    known_roles = {"checkbox_custom_period", "checkbox_allow_freeze", "checkbox_auto_activate_enabled", "checkbox_allow_abonement_sale_without_code", "checkbox_select_all_salons", "checkbox_is_unlimited_freeze_period", "checkbox_online_booking_when_frozen"}
    for r in roles:
        require(type(r.get("checked")) is bool or type(r.get("checked")) is str and r["checked"] in {"true", "false"}, "RULE_CHECKED_INVALID")
        require(r.get("role") == "radio" and r.get("text") in {"При продаже", "При первом посещении", "С конкретной даты"}
                or r.get("role") == "checkbox" and r.get("locator") in known_roles, "RULE_ROLE_UNSUPPORTED")
    selected_roles = [r for r in roles if r.get("role") == "radio" and r.get("checked") in (True, "true")]
    require(len(selected_roles) == 1 and selected_roles[0].get("text") in {"При продаже", "При первом посещении"}, "RULE_ACTIVATION_UNSUPPORTED")
    auto = [r for r in roles if r.get("locator") == "checkbox_auto_activate_enabled"]
    sale = selected_roles[0]["text"] == "При продаже"
    require(len(auto) == 1 or sale and not auto, "RULE_AUTO_ACTIVATION_MISSING")
    rule["validatedRule"] = {"allowedBranchIds": [str(branches["YC-"+t]["recordID"]) for t in mapped_tenants],
        "unmappedSourceBranchIds": [t for t in tenants if t not in mapped_tenants],
        "expiryMode": "sale" if selected_roles[0]["text"] == "При продаже" else "first_use",
        "balanceMode": "separate_pools" if split else "shared_pool", "pools": [{"poolKey": "p0", "allowedServiceIds": service_ids}]}
    if category_selections:
        rule["validatedRule"]["categorySelections"] = category_selections
        rule["validatedRule"]["pools"][0]["allowedServiceIdsByBranch"] = services_by_branch
    if custom:
        direct = raw.get("periodUnit", {}).get("unitControl")
        days = bool("chips" in original and direct and direct["text"] == "д.")
        months = bool("chips" in original and direct and direct["text"] == "мес.")
        if months:
            require(1 <= int(values[0]["value"]) <= 99, "RULE_CUSTOM_MONTHS_RANGE_UNSUPPORTED")
        rule["validatedRule"]["sourceDuration"] = {"kind": "custom_days" if days else "custom_months" if months else "custom_unresolved", "value": values[0]["value"],
            "observedUnitTokens": raw.get("unsupportedPeriodUnits", [])}
        if days:
            require(0 < int(values[0]["value"]) <= 2**53-1, "RULE_CUSTOM_DURATION_INVALID")
            rule["validatedRule"]["validityDays"] = int(values[0]["value"])
    else:
        rule["validatedRule"]["validityDays"] = int(match[1])
    return rule, bool(auto and auto[0]["checked"] in (True, "true"))


def rule_diagnostics(raw, branches, services):
    """Independent limitations; primary review reason must not hide the rest."""
    core = rendered_core(raw)
    roles, controls = core.get("roles", []), core.get("controls", [])
    checked = lambda loc: any(r.get("locator") == loc and r.get("checked") in (True, "true") for r in roles)
    selectors = [c for c in controls if c.get("tag") == "SELECT" and c.get("type") == "select-multiple"]
    branch_codes = [o.get("value") for c in selectors for o in c.get("selectedOptions", [])]
    category, missing_services = None, 0
    for c in controls:
        if c.get("locator") == "select_category":
            category = c.get("value")
        elif c.get("locator") == "select_service":
            missing_services += len(services.get((normalize(category), normalize(c.get("value"))), [])) != 1
    return {"sourceTypeId": raw["sourceTypeId"], "customPeriod": checked("checkbox_custom_period"),
        "freezeEnabled": checked("checkbox_allow_freeze"), "observedPeriodUnitTokens": core.get("unsupportedPeriodUnits", []),
        "customPeriodValues": [c.get("value") for c in controls if c.get("locator") == "input_period_of_use"],
        "explicitPeriodUnit": deepcopy(raw.get("periodUnit")),
        "missingNativeBranchCodes": [c for c in branch_codes if "YC-"+str(c) not in branches],
        "serviceSelectionsNotUniqueActive": missing_services}


def fixed_expiry(text):
    require(re.fullmatch(r"\d{2}\.\d{2}\.\d{4}", text) is not None, "INSTANCE_EXPIRY_UNRESOLVED")
    try:
        date = datetime.strptime(text, "%d.%m.%Y").date()
    except ValueError:
        raise ValueError("INSTANCE_EXPIRY_INVALID") from None
    return datetime.combine(date, time(23, 59, 59, 999000), ZoneInfo("Europe/Moscow")).astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def owner_proof(package, planned, snapshot, indexes, owner_aliases=None):
    require(planned.get("sourceKey") == package["sourceKey"] and str(planned.get("sourceInstanceId")) == package["sourceInstanceId"], "OWNER_PLAN_SOURCE_MISMATCH")
    current = match_package(package, snapshot, *indexes, owner_aliases=owner_aliases)
    if planned.get("status") != "matched":
        return None, planned.get("reviewReason") or "OWNER_UNMATCHED"
    fields = ("targetClientId", "targetClientRevision", "matchingPolicy", "owner")
    if current["status"] != "matched" or any(current[k] != planned[k] for k in fields) or current["evidence"]["contacts"] != planned["evidence"].get("contacts"):
        return None, "OWNER_PLAN_STALE_OR_CHANGED"
    require(planned["matchingPolicy"].get("version") == POLICY_VERSION, "OWNER_PLAN_POLICY_INVALID")
    proof = {"clientId": current["targetClientId"], "clientRevision": current["targetClientRevision"],
             "method": current["matchingPolicy"]["method"], "fullName": current["owner"]["buyerDisplayName"]}
    if current["evidence"].get("aliasSource"):
        if current["evidence"]["aliasSource"] != planned["evidence"].get("aliasSource"):
            return None, "OWNER_ALIAS_PROOF_STALE_OR_CHANGED"
        proof["aliasSource"] = current["evidence"]["aliasSource"]
    if type(proof["clientRevision"]) is not int or not 0 <= proof["clientRevision"] <= 2**53-1:
        return None, "OWNER_REVISION_INVALID"
    if proof["method"] != "full_name_exact":
        contact = current["evidence"]["contacts"][0]
        proof.update(contactId=contact["contactId"], contactRevision=contact["contactRevision"])
        if type(proof["contactRevision"]) is not int or not 0 <= proof["contactRevision"] <= 2**53-1:
            return None, "OWNER_REVISION_INVALID"
        field = "normalizedPhone" if proof["method"] == "phone_unique_active" else "normalizedEmail"
        proof[field] = current["owner"][field]
    return proof, None


def build_packet(packages, owner_rows, snapshot, catalog, type_evidence, source_sha=SOURCE_SHA, rendered_rules=None, category_service_proof=None, owner_aliases=None):
    require(source_sha == SOURCE_SHA, "PINNED_SOURCE_SHA_MISMATCH")
    require(len({p["sourceInstanceId"] for p in packages}) == len(packages), "PACKAGES_DUPLICATE")
    require(len(owner_rows) == len(packages), "OWNER_PLAN_INCOMPLETE")
    owners = {str(r["sourceInstanceId"]): r for r in owner_rows}
    require(len(owners) == len(owner_rows) and set(owners) == {p["sourceInstanceId"] for p in packages}, "OWNER_PLAN_DUPLICATE_OR_IDS_MISMATCH")
    require(catalog.get("sourceTenant") == TENANT, "TYPE_CATALOG_TENANT_INVALID")
    titles, ignored_create_links = {}, 0
    for item in catalog.get("types", []):
        if item.get("href") == "https://yclients.ru/group_loyalty_abonement_types/edit/624783/0":
            ignored_create_links += 1
            continue
        key = type_id(item.get("href"))
        require(key not in titles, "TYPE_CATALOG_DUPLICATE")
        titles[key] = item.get("title")
    mappings, scan = derive_types(type_evidence, {p["sourceInstanceId"] for p in packages})
    require(all(t in titles for t in mappings.values()), "TYPE_EVIDENCE_NOT_IN_CATALOG")
    branches, services = native_catalog(snapshot)
    category_proofs, category_errors = validate_category_service_proof(category_service_proof, snapshot,
        max(capture_instant(p["provenance"]["pageCapturedAt"]) for p in packages))
    rules, auto_flags, rule_issues, diagnostics = {}, {}, {}, []
    merged, captures, merge_summary = merge_rendered_rules(type_evidence.get("renderedRules", []), rendered_rules)
    for raw in merged:
        key = str(raw.get("sourceTypeId", ""))
        require(key not in rules and key not in rule_issues, "RULE_DUPLICATE")
        try:
            diagnostics.append(rule_diagnostics(raw, branches, services))
            rules[key], auto_flags[key] = normalize_rule(raw, branches, services, titles, category_proofs, category_errors)
        except (ValueError, KeyError, TypeError) as exc:
            rule_issues[key] = str(exc) if isinstance(exc, ValueError) else "RULE_MALFORMED"
    manifest = {"sourceSystem": "yclients", "sourceTenant": TENANT, "rules": [rules[k] for k in sorted(rules)],
        "instanceTypeEvidence": deepcopy(type_evidence["instanceTypeEvidence"]),
        "instanceTypes": [{"sourceInstanceId": i, "sourceTypeId": mappings[i]} for i in sorted(mappings, key=int)]}
    if rendered_rules is not None:
        manifest["ruleCaptures"] = captures
    if category_service_proof is not None:
        manifest["categoryServiceProof"] = deepcopy(category_service_proof)
    manifest_bytes = encoded(manifest)
    manifest_sha = sha(manifest_bytes)
    indexes = crm_indexes(snapshot)
    records, review, cohorts, reasons = [], [], Counter(), Counter()
    totals = {"remainingUnits": 0, "costMinorDiagnosticOnly": 0, "writeoffSumMinorDiagnosticOnly": 0}
    for package in packages:
        raw, instance = package["raw"], package["sourceInstanceId"]
        require(package["sourceKey"] == f"yclients:{TENANT}:package:{instance}" and package["provenance"]["sourceSnapshotSha256"] == SOURCE_SHA, "PACKAGE_SOURCE_PROVENANCE_INVALID")
        cells = raw["cells"]
        require(len(cells) == 10 and package["titleRaw"] == cells[1] and package["statusRaw"] == cells[3] and cells[3] in WORKING | {"Просрочен", "Баланс исчерпан"}, "PACKAGE_RAW_MISMATCH")
        balance = parse_balance(cells[2])
        require(balance["remainingTotalUnits"] is not None, "PACKAGE_BALANCE_UNRESOLVED")
        pools = [{"poolKey": f"p{i}", "remainingQuantity": f"{p['remainingUnits']}.0000", "allowedServiceIds": []} for i, p in enumerate(balance["pools"])]
        tenants = [tenant for label, tenant in BRANCH_LABELS.items() if label in normalize(cells[6])]
        require(len(tenants) == 1 and "YC-"+tenants[0] in branches, "PACKAGE_BRANCH_UNRESOLVED")
        branch = str(branches["YC-"+tenants[0]]["recordID"])
        proof, owner_reason = owner_proof(package, owners[instance], snapshot, indexes, owner_aliases)
        rules_data = {"rulesVerified": False, "allowedBranchIds": [branch], "expiryMode": "unresolved"}
        source_type, row_reasons = mappings.get(instance), []
        archive = cells[3] not in WORKING or balance["remainingTotalUnits"] == 0
        if not archive:
            if owner_reason:
                row_reasons.append(owner_reason)
            if not source_type:
                row_reasons.append("TYPE_INSTANCE_NOT_PROVEN")
            elif source_type not in rules:
                row_reasons.append(rule_issues.get(source_type, "TYPE_RENDERED_RULE_NOT_COLLECTED"))
            else:
                rule = rules[source_type]
                validated = rule["validatedRule"]
                if normalize(package["titleRaw"]) != normalize(rule["title"]):
                    row_reasons.append("INSTANCE_TITLE_MISMATCH")
                if branch not in validated["allowedBranchIds"]:
                    row_reasons.append("INSTANCE_BRANCH_NOT_ALLOWED")
                if len(pools) != 1:
                    row_reasons.append("INSTANCE_POOL_LAYOUT_UNSUPPORTED")
                elif validated["balanceMode"] == "separate_pools" and normalize(balance["pools"][0]["labelRaw"]) != normalize(rule["services"][0]):
                    row_reasons.append("INSTANCE_SPLIT_SERVICE_BALANCE_MISMATCH")
                expiry = None
                try:
                    if cells[4] == "С момента активации":
                        require(cells[3] == "Выпущен" and validated["expiryMode"] == "first_use" and not auto_flags[source_type], "INSTANCE_ACTUAL_EXPIRY_UNRESOLVED")
                        require("validityDays" in validated or validated.get("sourceDuration", {}).get("kind") == "custom_months", "INSTANCE_CALENDAR_DURATION_UNSUPPORTED")
                        expiry_mode = "first_use"
                    else:
                        expiry_mode, expiry = "fixed", fixed_expiry(cells[4])
                except ValueError as exc:
                    row_reasons.append(str(exc))
                if not row_reasons:
                    rules_data = {"sourceTypeId": source_type, "proofFileSha256": manifest_sha, "rulesVerified": True,
                        "allowedBranchIds": validated["allowedBranchIds"], "expiryMode": expiry_mode}
                    if "validityDays" in validated:
                        rules_data["validityDays"] = validated["validityDays"]
                    if validated.get("sourceDuration", {}).get("kind") == "custom_months":
                        rules_data["sourceDuration"] = deepcopy(validated["sourceDuration"])
                    if expiry:
                        rules_data["expiresAt"] = expiry
                    pools[0]["allowedServiceIds"] = validated["pools"][0]["allowedServiceIds"]
                    if "allowedServiceIdsByBranch" in validated["pools"][0]:
                        pools[0]["allowedServiceIdsByBranch"] = deepcopy(validated["pools"][0]["allowedServiceIdsByBranch"])
        cohort = "history" if archive else "review" if row_reasons else "ready"
        cohorts[cohort] += 1
        for reason in row_reasons:
            reasons[reason] += 1
        if cohort != "ready":
            review.append({"sourceInstanceId": instance, "cohort": cohort, "sourceTypeId": source_type,
                           "ownerReviewReason": owner_reason, "reasons": row_reasons})
        data = {"sourceInstanceId": instance, "sourceKey": package["sourceKey"], "sourceFileSha256": SOURCE_SHA,
            "capturedAt": package["provenance"]["pageCapturedAt"], "number": cells[0], "title": cells[1],
            "statusRaw": cells[3], "rawSourceJson": raw, "ownerProof": proof, "branchId": branch, "rules": rules_data, "pools": pools}
        records.append({"module": "yclients_package_openings", "externalId": instance, "data": data})
        totals["remainingUnits"] += balance["remainingTotalUnits"]
        totals["costMinorDiagnosticOnly"] += package["costMinorDiagnosticOnly"]
        totals["writeoffSumMinorDiagnosticOnly"] += package["writeoffSumMinorDiagnosticOnly"]
    summary = {"format": "epilaniya.package-opening-packet.v1", "previewOnly": True, "crmWritesPerformed": False,
        "networkId": str(snapshot["networkId"]), "crmSnapshotCapturedAt": snapshot["capturedAt"], "sourceFileSha256": SOURCE_SHA,
        "rulesManifestSha256": manifest_sha, "recordCount": len(records), "cohorts": dict(cohorts), "reviewReasons": dict(sorted(reasons.items())),
        "typeScan": scan, "renderedRuleMerge": merge_summary, "renderedRuleDiagnostics": diagnostics,
        "categoryServiceProof": {"provided": category_service_proof is not None, "verifiedCategories": sorted(category_proofs), "categoryErrors": category_errors,
            "captures": {k: {field: proof[field].isoformat() for field in ["oldestCatalogCaptureAt", "newestCatalogCaptureAt", "capturedAt"]} for k, proof in category_proofs.items()},
            "nativeMappingPending": {k: [{"sourceServiceId": member["sourceServiceId"], "eligibleSourceBranchIds": member["eligibleSourceBranchIds"], "reason": member["nativeMappingError"]}
                for member in proof["members"] if member["nativeMappingError"] is not None] for k, proof in category_proofs.items()},
            "applyRequiresFreshCatalogReadback": category_service_proof is not None},
        "ignoredCatalogCreateLinks": ignored_create_links, "supportedRenderedRules": len(rules), "unsupportedRenderedRules": rule_issues, "independentTotals": totals,
        "matchingPolicyVersion": POLICY_VERSION, "applyRequiresExactLiveRecheck": True, "financialBasis": "unresolved",
        "deferredRuntimeFields": ["sourceFileIds", "checksums", "previewHash", "backupReference", "operationKey"]}
    return records, manifest_bytes, summary, review


def prepare(source, catalog, evidence, crm, packages_path, owners_path, output, rendered_rules_file=None, category_service_proof_file=None, fresh_owner_profiles_file=None):
    paths = {"source": source, "typeCatalog": catalog, "typeEvidence": evidence, "crmSnapshot": crm, "packages": packages_path, "ownerPlan": owners_path}
    if rendered_rules_file:
        paths["renderedRules"] = rendered_rules_file
    if category_service_proof_file:
        paths["categoryServiceProof"] = category_service_proof_file
    inputs = {key: path.read_bytes() for key, path in paths.items()}
    require(sha(inputs["source"]) == SOURCE_SHA, "PINNED_SOURCE_SHA_MISMATCH")
    packages, source_summary = parse_snapshot(json.loads(inputs["source"]), SOURCE_SHA)
    supplied = [json.loads(line) for line in inputs["packages"].splitlines() if line.strip()]
    require(len(supplied) == len(packages), "PREPARED_PACKAGES_INCOMPLETE")
    supplied_by_id = {p["sourceInstanceId"]: p for p in supplied}
    require(len(supplied_by_id) == len(packages), "PREPARED_PACKAGES_DUPLICATE")
    for p in packages:
        stored = supplied_by_id.get(p["sourceInstanceId"])
        require(stored and stored["raw"] == p["raw"] and stored["provenance"] == p["provenance"] and stored["sourceKey"] == p["sourceKey"], "PREPARED_PACKAGE_SOURCE_MISMATCH")
    owners = [json.loads(line) for line in inputs["ownerPlan"].splitlines() if line.strip()]
    aliases = load_aliases(fresh_owner_profiles_file, packages) if fresh_owner_profiles_file else None
    records, manifest, summary, review = build_packet(packages, owners, json.loads(inputs["crmSnapshot"]), json.loads(inputs["typeCatalog"]), json.loads(inputs["typeEvidence"]), rendered_rules=json.loads(inputs["renderedRules"]) if "renderedRules" in inputs else None, category_service_proof=json.loads(inputs["categoryServiceProof"]) if "categoryServiceProof" in inputs else None, owner_aliases=aliases)
    summary["inputFiles"] = {key: {"path": str(path.resolve()), "sha256": sha(inputs[key])} for key, path in paths.items()}
    summary["sourceIndependentTotals"] = source_summary["independentTotals"]
    require(not output.exists() and not output.is_symlink(), "OUTPUT_ALREADY_EXISTS")
    output.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".opening-packet-", dir=output.parent))
    try:
        os.chmod(staging, 0o700)
        _write_private(staging / "rules-manifest.json", manifest.decode())
        _write_private(staging / "records.jsonl", b"".join(encoded(r) for r in records).decode())
        _write_private(staging / "review.jsonl", b"".join(encoded(r) for r in review).decode())
        chunks = staging / "chunks"
        chunks.mkdir(mode=0o700)
        summary["chunks"] = []
        for offset in range(0, len(records), 100):
            name = f"chunk-{offset//100+1:03d}.json"
            body = {"networkId": summary["networkId"], "mode": "preview", "sourceSystem": "yclients", "sourceTenant": TENANT,
                    "mappingVersion": "yclients-opening-v1", "records": records[offset:offset+100]}
            raw = encoded(body)
            _write_private(chunks / name, raw.decode())
            summary["chunks"].append({"path": "chunks/"+name, "records": len(body["records"]), "sha256": sha(raw)})
        _write_private(staging / "summary.json", encoded(summary).decode())
        os.rename(staging, output)
    except BaseException:
        shutil.rmtree(staging, ignore_errors=True)
        raise
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    base = Path(".runtime/package-sync-20260929")
    for flag, default in [("source", "ui-snapshot.json"), ("catalog", "type-catalog.json"), ("evidence", "instance-type-evidence.json"), ("crm", "current/snapshot.json"), ("packages", "prepared-full-verified/packages.jsonl"), ("owners", "owner-plan/owner-matches.jsonl")]:
        parser.add_argument("--"+flag, type=Path, default=base/default)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--rendered-rules-file", type=Path)
    parser.add_argument("--category-service-proof-file", type=Path)
    parser.add_argument("--fresh-owner-profiles-file", type=Path)
    args = parser.parse_args()
    try:
        summary = prepare(args.source, args.catalog, args.evidence, args.crm, args.packages, args.owners, args.output, args.rendered_rules_file, args.category_service_proof_file, args.fresh_owner_profiles_file)
    except (ValueError, KeyError, TypeError, OSError) as exc:
        code = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        print(json.dumps({"error": code}), file=sys.stderr)
        return 1
    print(json.dumps({"recordCount": summary["recordCount"], "cohorts": summary["cohorts"], "supportedRenderedRules": summary["supportedRenderedRules"], "manifestSha256": summary["rulesManifestSha256"], "previewOnly": True}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
