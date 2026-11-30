#!/usr/bin/env python3
"""Run the isolated Corteza binary behind the CRM TLS reverse proxy."""
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.runtime.runtime import BINARY, SERVER, environment

origin = "https://crm.epilaniya.ru"
values = environment()
values.update({
    "ENVIRONMENT": "production",
    "HTTP_SSL_TERMINATED": "true",
    "DOMAIN": "crm.epilaniya.ru",
    "AUTH_BASE_URL": origin + "/account",
    "AUTH_SESSION_COOKIE_SECURE": "true",
    "AUTH_SESSION_COOKIE_PATH": "/account",
    "AUTH_DEVELOPMENT_MODE": "false",
    "LOCALE_DEVELOPMENT_MODE": "false",
})
os.chdir(SERVER)
os.execve(str(BINARY), [str(BINARY), "serve-api"], values)
