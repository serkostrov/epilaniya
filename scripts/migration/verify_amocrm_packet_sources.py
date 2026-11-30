#!/usr/bin/env python3
"""Read-only pre-upload validation of every WF-27 amo lead packet against CSV."""
import argparse
import json
from pathlib import Path

from reconcile_amocrm_import_ledger import verify_packet_sources


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-csv", required=True, type=Path)
    parser.add_argument("--packet-manifest", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(verify_packet_sources(args.source_csv, args.packet_manifest),
                     sort_keys=True))


if __name__ == "__main__":
    main()
