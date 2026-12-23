"""Applies the pack's policy to AOM and keeps the five agent keys.

`aiops bootstrap` does the work; this adds the one thing a long-running
console needs on top of it. AOM shows an agent key once, so when the agents
already exist and this process does not hold their keys (a restarted pod),
the keys are rotated. AOM's rotation leaves the previous key valid for its
grace window, so nothing else that holds one breaks.
"""
from __future__ import annotations

import os
import threading

from aiops_pack import policy
from aiops_pack.bootstrap import BootstrapError, bootstrap, write_keys

from . import config
from .aom import AomAdmin, AomError

_lock = threading.Lock()
_keys: dict[str, str] = {}          # env var name -> agent API key


def _load() -> None:
    if _keys or not os.path.exists(config.KEYS_FILE):
        return
    try:
        for line in open(config.KEYS_FILE):
            if "=" in line and not line.startswith("#"):
                k, v = line.strip().split("=", 1)
                _keys[k] = v
    except OSError:
        pass


def _save() -> None:
    try:
        os.makedirs(os.path.dirname(config.KEYS_FILE) or ".", exist_ok=True)
        write_keys(dict(_keys), config.KEYS_FILE)
    except OSError:
        pass                         # the keys still live in memory for this process


def keys() -> dict[str, str]:
    with _lock:
        _load()
        return dict(_keys)


def missing_keys() -> list[str]:
    held = keys()
    return [name for name, (_r, _s, env) in policy.AGENTS.items() if env not in held]


def forget_keys() -> None:
    """Called when AOM rejects a key; the next apply() issues fresh ones."""
    with _lock:
        _keys.clear()
        try:
            os.remove(config.KEYS_FILE)
        except OSError:
            pass


def apply(admin: AomAdmin) -> dict:
    log: list[str] = []
    with _lock:
        _load()
        try:
            out = bootstrap(admin, config.MCP_BASE_URL, bearer_token=config.MCP_BEARER_TOKEN, log=log.append)
        except BootstrapError as exc:
            raise AomError(502, str(exc)) from exc
        _keys.update(out["keys"])
        warnings = list(out["warnings"])

        lost = [(name, env) for name, (_r, _s, env) in policy.AGENTS.items() if env not in _keys]
        if lost:
            by_name = {a.get("name"): a for a in admin.call("GET", "/v1/agents").get("agents") or []}
            for name, env in lost:
                agent_id = (by_name.get(name) or {}).get("agent_id")
                if not agent_id:
                    raise AomError(409, f"Agent '{name}' exists in AOM but this console does not hold its key, "
                                        f"and this AOM cannot rotate it. Restart AOM and the console together.")
                res = admin.call("POST", f"/v1/agents/{agent_id}/rotate", {"revoke_immediately": False})
                _keys[env] = res["api_key"]
                until = res.get("previous_key_valid_until")
                log.append(f"agent {name}: key rotated" + (f" (previous key valid until {until})" if until else ""))
        _save()
    return {"log": log, "warnings": warnings}


def status(admin: AomAdmin) -> dict:
    """What `aiops bootstrap` would change, against what AOM holds now."""
    roles = {r["id"] for r in admin.call("GET", "/v1/roles").get("roles") or []}
    servers = {s["server_id"]: s for s in admin.call("GET", "/v1/servers").get("servers") or []}
    tools = {t["tool_id"]: t for t in admin.call("GET", "/v1/catalog").get("tools") or []}
    approvals = admin.call("GET", "/v1/approvals-config").get("config") or {}
    agents = {a.get("name"): a for a in admin.call("GET", "/v1/agents").get("agents") or []}
    held = keys()

    out_roles = [{"id": rid, "description": desc, "present": rid in roles} for rid, desc in policy.ROLES.items()]
    out_servers = []
    for sid, spec in policy.SERVERS.items():
        out_tools = []
        for name, pol in spec["tool_policies"].items():
            live = tools.get(f"{sid}::{name}")
            out_tools.append({
                "tool_id": f"{sid}::{name}", "name": name, "risk_level": pol["risk_level"],
                "allowed_roles": pol["allowed_roles"], "present": bool(live),
                "description": (live or {}).get("description"),
                "trust_status": (live or {}).get("trust_status"),
                "live_risk_level": (live or {}).get("risk_level"),
                "needs_approval": f"{sid}::{name}" in policy.APPROVAL_TOOLS,
            })
        out_servers.append({"server_id": sid, "label": spec["label"], "mcp_url": f"{config.MCP_BASE_URL}{spec['path']}",
                            "present": sid in servers, "tools": out_tools})
    listed = set(approvals.get("require_for_tools") or [])
    out_approvals = {"enabled": bool(approvals.get("enabled")),
                     "tools": [{"tool_id": t, "listed": t in listed} for t in policy.APPROVAL_TOOLS],
                     "ttl_seconds": approvals.get("ttl_seconds"), "grace_seconds": approvals.get("grace_seconds"),
                     "exempt_roles": approvals.get("exempt_roles") or []}
    out_agents = [{"name": name, "role": role, "scope": scope, "present": name in agents,
                   "key_held": env in held, "status": (agents.get(name) or {}).get("status")}
                  for name, (role, scope, env) in policy.AGENTS.items()]
    ready = (all(r["present"] for r in out_roles) and all(s["present"] and all(t["present"] for t in s["tools"]) for s in out_servers)
             and out_approvals["enabled"] and all(t["listed"] for t in out_approvals["tools"])
             and all(a["present"] and a["key_held"] for a in out_agents))
    return {"ready": ready, "roles": out_roles, "servers": out_servers, "approvals": out_approvals, "agents": out_agents}
