"""Console settings, all from the environment.

The names match the agent pack's own (.env.example in that repository)
wherever the meaning is the same, so one set of values serves both.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

from aiops_pack.pipeline import tls_verify

HERE = Path(__file__).resolve().parent


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, default))
    except ValueError:
        return default


# Where the agents and the console reach AOM. The dashboard origin proxies the
# whole API, so one URL is enough; set AOM_ADMIN_URL only if they differ.
AOM_URL = os.getenv("AOM_URL", "https://localhost:3111").rstrip("/")
AOM_ADMIN_URL = (os.getenv("AOM_ADMIN_URL") or AOM_URL).rstrip("/")
# What the browser opens for "Open in AOM" links.
AOM_PUBLIC_URL = (os.getenv("AOM_PUBLIC_URL") or AOM_ADMIN_URL).rstrip("/")

# Where AOM reaches the pack's MCP servers (as seen from AOM, not from here).
MCP_BASE_URL = os.getenv("AIOPS_MCP_BASE_URL", "http://aiops-mcp-servers:8200").rstrip("/")
MCP_BEARER_TOKEN = os.getenv("AIOPS_MCP_BEARER_TOKEN", "")

# Empty when the cluster in clusters.yaml is a real one.
SIMULATOR_URL = os.getenv("AIOPS_SIMULATOR_URL", "http://aiops-simulator:8300").rstrip("/")
CLUSTER = os.getenv("AIOPS_DEMO_CLUSTER", "demo-cluster")

# How long a run waits for a human decision on a held action.
APPROVAL_WAIT_SECONDS = _int("AIOPS_DEMO_APPROVAL_WAIT_SECONDS", 600)
APPROVAL_POLL_SECONDS = 2.0

KEYS_FILE = os.getenv("AIOPS_KEYS_FILE", "/data/aiops-keys.env")
STATIC_DIR = Path(os.getenv("DEMO_STATIC_DIR", HERE / "static"))
# theme.css, favicon.svg and theme-init.js copied from the AOM repository at image build.
AOM_UI_DIR = Path(os.getenv("DEMO_AOM_UI_DIR", "/opt/demo/aom-ui"))
VERSIONS_FILE = Path(os.getenv("DEMO_VERSIONS_FILE", "/opt/demo/versions.json"))
SESSION_HOURS = _int("DEMO_SESSION_HOURS", 8)
SECURE_COOKIE = os.getenv("DEMO_TLS", "self-signed").lower() != "off"


def verify_tls():
    return tls_verify()


def versions() -> dict:
    try:
        return json.loads(VERSIONS_FILE.read_text())
    except (OSError, ValueError):
        return {}
