"""Exact branch-name aliases from the pinned, fresh YCLIENTS owner UI capture."""
from __future__ import annotations

from collections import defaultdict
from datetime import datetime
import hashlib
import json
import re
import unicodedata

OWNER_UI_SHA = "59d0ca4449d0bd4cb463665b59d447a0d15694920241e57a401a3887e3b4c899"


def tokens(value):
    value = " ".join(unicodedata.normalize("NFKC", str(value or "")).lower().replace("ё", "е").split())
    return tuple(sorted(value.split())) if len(value.split()) >= 2 and not re.search(r"[.\u2026]", value) else ()


def number(value):
    digits = re.sub(r"\D", "", str(value or ""))
    if len(digits) == 11 and digits[0] == "8":
        digits = "7" + digits[1:]
    return digits if re.fullmatch(r"7\d{10}", digits) else None


def alias_index(document, packages, verified_sha):
    if verified_sha != OWNER_UI_SHA or document.get("cursor") != 276 or len(document.get("profiles", [])) != 276:
        raise ValueError("OWNER_ALIAS_PINNED_CAPTURE_REQUIRED")
    source = {str(row["sourceInstanceId"]): row for row in packages}
    result, seen = defaultdict(list), set()
    for profile in document["profiles"]:
        instance = str(profile.get("sourceInstanceId", ""))
        row = source.get(instance)
        if not row or instance in seen or profile.get("sourceHref") != f"https://yclients.ru/group_loyalty_abonements/show/624783/{instance}":
            raise ValueError("OWNER_ALIAS_SOURCE_INSTANCE_INVALID")
        seen.add(instance)
        captured = datetime.fromisoformat(profile["capturedAt"].replace("Z", "+00:00"))
        source_at = datetime.fromisoformat(row["provenance"]["pageCapturedAt"].replace("Z", "+00:00"))
        if not 0 <= (captured - source_at).total_seconds() <= 86400:
            raise ValueError("OWNER_ALIAS_CAPTURE_STALE")
        phone = number(profile.get("normalizedPhone"))
        if not phone or not profile.get("fullName"):
            continue
        if number(profile.get("phone")) != phone or number(row.get("ownerNormalizedPhone")) != phone:
            raise ValueError("OWNER_ALIAS_PHONE_SOURCE_MISMATCH")
        names = profile.get("names")
        if not isinstance(names, list) or any(not isinstance(pair, list) or len(pair) != 2 or not all(isinstance(x, str) for x in pair) for pair in names):
            raise ValueError("OWNER_ALIAS_NAMES_INVALID")
        if profile["fullName"] not in [pair[1] for pair in names]:
            raise ValueError("OWNER_ALIAS_CURRENT_NAME_NOT_OBSERVED")
        aliases = {tokens(pair[1]) for pair in names if tokens(pair[1])}
        if aliases:
            result[phone].append({"aliases": aliases, "sourceInstanceId": instance, "sha256": verified_sha})
    return dict(result)


def load_aliases(path, packages):
    content = path.read_bytes()
    return alias_index(json.loads(content), packages, hashlib.sha256(content).hexdigest())


def exact_alias_proof(owner, client, aliases):
    target = tokens(client.get("full_name"))
    if not target or not owner.get("normalizedPhone"):
        return None
    matches = [item for item in (aliases or {}).get(owner["normalizedPhone"], []) if target in item["aliases"]]
    if not matches:
        return None
    item = min(matches, key=lambda value: int(value["sourceInstanceId"]))
    return {"sha256": item["sha256"], "sourceInstanceId": item["sourceInstanceId"], "sourcePhone": owner["normalizedPhone"]}
