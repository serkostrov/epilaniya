#!/usr/bin/env python3
"""Compatibility entry used by the sealed Mac backup executor."""

from pathlib import Path
import sys

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from scripts.migration.yclients.run_yclients_products import main, verify_backup

__all__ = ["verify_backup"]

if __name__ == "__main__":
    raise SystemExit(main())
