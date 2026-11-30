#!/usr/bin/env python3
"""Read-only live API proof of the Krasnoarmeyskiy YCLIENTS visit archive."""
from __future__ import annotations

import json
from pathlib import Path
import sys
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.config.common import config, read_json
from scripts.migration.yclients.live_catalog import ROOT, in_network, value

NETWORK = "515236727552475137"
BRANCH = "8000000000000001341"
EXPECTED = 3542


def get(params: dict[str, str], token: str | None) -> tuple[int, dict]:
    url = f"http://127.0.0.1:{config()['domain_port']}/v1/records/legacy_visits?" + \
        urllib.parse.urlencode(params)
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def require(test: bool, message: str) -> None:
    if not test:
        raise RuntimeError(message)


def main() -> None:
    admin = read_json(ROOT / ".runtime/admin-token.json")["access_token"]
    base = {"networkId": NETWORK, "limit": "50", "filter.branch_id": BRANCH}
    require(get(base, None)[0] == 401, "Anonymous archive read not rejected")
    status, page = get(base, admin)
    require(status == 200 and page["total"] == EXPECTED, "Archive API total mismatch")
    require(len(page["records"]) == 50, "Archive pagination mismatch")
    require(all(str(row["branch_id"]) == BRANCH for row in page["records"]),
            "Archive API returned another branch")
    today = {**base, "from.visit_date_local": "2026-09-25",
             "to.visit_date_local": "2026-09-26"}
    status, day = get(today, admin)
    require(status == 200 and day["total"] == 6, "Source-day API total mismatch")
    require(all(str(row["visit_date_local"]) == "2026-09-25" for row in day["records"]),
            "Source-day API range mismatch")
    rows = in_network("legacy_visits", NETWORK)
    require(len(rows) == EXPECTED, "Native archive count mismatch")
    require(all(value(row, "branch_id") == BRANCH for row in rows),
            "Native archive branch mismatch")
    require(len({value(row, "source_key") for row in rows}) == EXPECTED,
            "Native archive source keys not unique")
    operator_file = ROOT / ".runtime/frontend-operator-token.json"
    if operator_file.exists():
        operator = read_json(operator_file)["access_token"]
        require(get(base, operator)[0] == 403, "TEST operator can read working archive")
    print(json.dumps({"archived": EXPECTED, "sourceDay": day["total"],
                      "anonymous": 401, "testOperatorWorkingNetwork":
                      403 if operator_file.exists() else "token-unavailable",
                      "nativeUniqueKeys": EXPECTED}, ensure_ascii=False))


if __name__ == "__main__":
    main()
