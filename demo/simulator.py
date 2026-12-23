"""Reads the pack's simulator directly, the way an operator would look at a
cluster's own console. Agents never do this: they reach it only through AOM."""
from __future__ import annotations

import requests

from . import config


def enabled() -> bool:
    return bool(config.SIMULATOR_URL)


def _get(path: str):
    r = requests.get(f"{config.SIMULATOR_URL}{path}", timeout=6)
    r.raise_for_status()
    return r.json()


def state() -> dict:
    if not enabled():
        return {"enabled": False}
    try:
        st, alerts, pool = _get("/simulator/state"), _get("/api/v2/alerts"), _get("/pools/default")
    except (requests.RequestException, ValueError) as exc:
        return {"enabled": True, "reachable": False, "error": type(exc).__name__}
    return {
        "enabled": True, "reachable": True, "incident": bool(st.get("incident")),
        "started": st.get("started"), "actions": st.get("actions") or [],
        "alerts": [{"alertname": a["labels"].get("alertname"), "service": a["labels"].get("service"),
                    "instance": a["labels"].get("instance"), "severity": a["labels"].get("severity"),
                    "starts_at": a.get("startsAt"), "summary": (a.get("annotations") or {}).get("summary")}
                   for a in alerts],
        "nodes": [{"hostname": n.get("hostname"), "services": n.get("services") or [], "status": n.get("status")}
                  for n in pool.get("nodes") or []],
    }


def reset() -> dict:
    r = requests.post(f"{config.SIMULATOR_URL}/simulator/reset", timeout=6)
    r.raise_for_status()
    return state()
