#!/usr/bin/env python3
"""Report only bounded error classes and codes from a private startup log."""
import re
import sys
from pathlib import Path

content = Path(sys.argv[1]).read_text(errors='replace')[-65536:]
classes = sorted(set(re.findall(r'(?m)^([A-Za-z]+Error):', content)))[:10]
codes = sorted(set(re.findall(r"\bcode:\s*['\"]([A-Z][A-Z0-9_]{2,63})['\"]", content)))[:10]
print('Startup error classes:', ', '.join(classes) or 'not classified')
print('Startup error codes:', ', '.join(codes) or 'not classified')
