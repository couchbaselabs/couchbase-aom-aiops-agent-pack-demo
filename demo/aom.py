"""The console's operator-side view of AOM.

Everything here uses the signed-in person's own AOM dashboard session, so
AOM's audit log names them, not a service account. The console stores no
AOM password.
"""
from __future__ import annotations

import requests

from . import config


class AomError(RuntimeError):
    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status, self.detail = status, detail


class AomAdmin:
    """A dashboard session. `call` has the shape the pack's bootstrap expects."""

    def __init__(self, base_url: str | None = None, verify=None, timeout: float = 120):
        self.base_url = (base_url or config.AOM_ADMIN_URL).rstrip("/")
        self.timeout = timeout
        self.http = requests.Session()
        self.http.verify = config.verify_tls() if verify is None else verify

    def login(self, username: str, password: str) -> dict:
        return self.call("POST", "/v1/auth/login", {"username": username, "password": password}).get("user") or {}

    def logout(self) -> None:
        try:
            self.call("POST", "/v1/auth/logout")
        except AomError:
            pass

    def call(self, method: str, path: str, body: dict | None = None, ok=(200, 201), params: dict | None = None):
        try:
            r = self.http.request(method, f"{self.base_url}{path}", json=body, params=params, timeout=self.timeout)
        except requests.RequestException as exc:
            raise AomError(502, f"Could not reach AOM at {self.base_url}: {type(exc).__name__}") from exc
        if r.status_code not in ok:
            try:
                detail = r.json().get("detail")
            except (ValueError, AttributeError):
                detail = None
            raise AomError(r.status_code, str(detail or f"{method} {path} returned {r.status_code}"))
        try:
            return r.json() if r.content else {}
        except ValueError:
            return {}


def health() -> dict:
    """No session needed. Never raises: the sidebar shows whatever this returns."""
    try:
        r = requests.get(f"{config.AOM_ADMIN_URL}/api/health", verify=config.verify_tls(), timeout=8)
        body = r.json() if r.ok else {}
        return {"reachable": r.ok, "status": body.get("status"), "emulator": bool(body.get("emulator")),
                "degraded": bool(body.get("degraded")), "appliance": body.get("appliance")}
    except (requests.RequestException, ValueError) as exc:
        return {"reachable": False, "error": type(exc).__name__}


def _debug(admin: AomAdmin) -> dict | None:
    """The pack's AOM emulator (local smoke test only) has no operator pages;
    it exposes its state on /_debug instead."""
    try:
        return admin.call("GET", "/_debug")
    except AomError:
        return None


def trace(admin: AomAdmin, trace_id: str) -> dict:
    try:
        out = admin.call("GET", f"/v1/traces/{trace_id}")
        return {"available": True, "run": out.get("run"), "spans": out.get("spans") or [], "tools": out.get("tools") or []}
    except AomError as exc:
        dbg = _debug(admin) if exc.status == 404 else None
        if dbg is None:
            return {"available": False, "detail": exc.detail}
        spans = [{"kind": s.get("kind"), "name": s.get("tool_id"), "agent_id": s.get("agent"), "status": "ok",
                  "attributes": {"aom.tool_id": s.get("tool_id")}}
                 for s in dbg.get("spans", []) if s.get("trace_id") == trace_id]
        return {"available": True, "emulator": True, "run": None, "spans": spans, "tools": []}


def audit(admin: AomAdmin, trace_id: str | None = None) -> dict:
    from aiops_pack import policy
    servers, roles = set(policy.SERVERS), set(policy.ROLES)
    try:
        entries = admin.call("GET", "/v1/audit-log", params={"limit": 200}).get("entries") or []
        mine = [e for e in entries if e.get("server_id") in servers or e.get("role") in roles
                or str(e.get("tool_id") or "").split("::")[0] in servers]
        return {"available": True, "entries": mine[:120]}
    except AomError as exc:
        dbg = _debug(admin) if exc.status == 404 else None
        if dbg is None:
            return {"available": False, "detail": exc.detail}
        rows = [{"timestamp": None, "action": "invoke", "role": a.get("role"), "subject": a.get("agent"),
                 "tool_id": a.get("tool_id"), "decision": "HELD" if a.get("decision") == "PENDING" else a.get("decision"),
                 "reason": a.get("reason")}
                for a in dbg.get("audit", []) if not trace_id or a.get("trace_id") == trace_id]
        return {"available": True, "emulator": True, "entries": rows[::-1][:120]}


def memory(admin: AomAdmin, user_id: str) -> dict:
    try:
        out = admin.call("GET", "/v1/agent-memory/entries", params={"user_id": user_id, "limit": 200})
        return {"available": True, "entries": out.get("entries") or []}
    except AomError as exc:
        dbg = _debug(admin) if exc.status == 404 else None
        if dbg is None:
            return {"available": False, "detail": exc.detail}
        return {"available": True, "emulator": True,
                "entries": [m for m in dbg.get("memory", []) if m.get("user_id") == user_id][::-1]}
