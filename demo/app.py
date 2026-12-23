"""The demo console: a small web app, styled after the AOM dashboard, that
runs the AIOps agent pack against an AOM appliance and shows what AOM
allowed, held and refused along the way.

You sign in with an AOM administrator account. The console passes the
password to AOM once, keeps the resulting dashboard session in memory, and
uses it for the operator actions (applying the pack, deciding an approval).
The agents use their own scoped keys.
"""
from __future__ import annotations

import secrets
import threading
import time
from urllib.parse import urlsplit

from aiops_pack import agents as pack_agents
from aiops_pack import catalog, policy
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from . import __version__, aom, config, provision, simulator
from .runner import STAGES, Busy, NeedsSetup, manager

COOKIE = "aiops_demo_session"
_sessions: dict[str, dict] = {}
_sessions_lock = threading.Lock()


class ApiError(Exception):
    def __init__(self, status: int, detail: str, code: str | None = None):
        self.status, self.detail, self.code = status, detail, code


def _session(request: Request) -> dict | None:
    token = request.cookies.get(COOKIE)
    with _sessions_lock:
        s = _sessions.get(token or "")
        if s and s["expires"] < time.time():
            _sessions.pop(token, None)
            s = None
        return s


def api(fn=None, *, auth: bool = True):
    """Wraps a plain function `fn(ctx) -> dict` as a JSON endpoint and runs it
    off the event loop (everything below it is blocking HTTP)."""
    def wrap(fn):
        async def endpoint(request: Request):
            if request.method != "GET":
                # A browser sends Origin on cross-site writes; refuse any that is not this console.
                origin = request.headers.get("origin")
                if origin and urlsplit(origin).netloc != request.headers.get("host"):
                    return JSONResponse({"detail": "Cross-origin request refused"}, status_code=403)
            session = _session(request)
            if auth and not session:
                return JSONResponse({"detail": "Not signed in"}, status_code=401)
            body = {}
            if request.method in ("POST", "PUT", "DELETE"):
                try:
                    body = await request.json()
                except ValueError:
                    body = {}
            ctx = {"request": request, "session": session, "body": body if isinstance(body, dict) else {},
                   "admin": session and session["admin"], "path": request.path_params}
            try:
                out = await run_in_threadpool(fn, ctx)
            except ApiError as exc:
                return JSONResponse({"detail": exc.detail, "code": exc.code}, status_code=exc.status)
            except aom.AomError as exc:
                if exc.status == 401 and session:      # the AOM session behind this one has ended
                    with _sessions_lock:
                        _sessions.pop(request.cookies.get(COOKIE, ""), None)
                    return JSONResponse({"detail": "Your AOM session has ended. Sign in again."}, status_code=401)
                return JSONResponse({"detail": exc.detail, "code": "aom"},
                                    status_code=exc.status if 400 <= exc.status < 600 else 502)
            except NeedsSetup as exc:
                return JSONResponse({"detail": str(exc), "code": "needs_setup"}, status_code=409)
            except Busy as exc:
                return JSONResponse({"detail": str(exc), "code": "busy"}, status_code=409)
            if isinstance(out, JSONResponse):
                return out
            return JSONResponse(out)
        return endpoint
    return wrap(fn) if fn else wrap


# ------------------------------------------------------------------- session
def _public_config() -> dict:
    return {"aom_url": config.AOM_PUBLIC_URL, "cluster": config.CLUSTER, "simulator": simulator.enabled(),
            "console_version": __version__, "versions": config.versions(),
            "approval_wait_seconds": config.APPROVAL_WAIT_SECONDS}


@api(auth=False)
def session_get(ctx):
    s = ctx["session"]
    return {"user": s and {"username": s["username"], "role": s["role"]}, "config": _public_config(),
            "aom": aom.health()}


@api(auth=False)
def login(ctx):
    username, password = str(ctx["body"].get("username") or "").strip(), str(ctx["body"].get("password") or "")
    if not username or not password:
        raise ApiError(400, "Username and password are required.")
    admin = aom.AomAdmin()
    user = admin.login(username, password)            # AOM applies its own lockout and audit
    role = user.get("role") or "admin"
    if role != "admin":
        admin.logout()
        raise ApiError(403, "This console needs an AOM administrator account: it registers servers and decides approvals.")
    if user.get("must_change_password"):
        raise ApiError(403, "Set this account's password in AOM first, then sign in here.")
    token = secrets.token_urlsafe(32)
    with _sessions_lock:
        _sessions[token] = {"username": user.get("username") or username, "role": role, "admin": admin,
                            "expires": time.time() + config.SESSION_HOURS * 3600}
    resp = JSONResponse({"user": {"username": user.get("username") or username, "role": role}})
    resp.set_cookie(COOKIE, token, httponly=True, samesite="strict", secure=config.SECURE_COOKIE,
                    max_age=config.SESSION_HOURS * 3600, path="/")
    return resp


@api
def logout(ctx):
    with _sessions_lock:
        _sessions.pop(ctx["request"].cookies.get(COOKIE, ""), None)
    ctx["admin"].logout()
    resp = JSONResponse({"logged_out": True})
    resp.delete_cookie(COOKIE, path="/")
    return resp


# --------------------------------------------------------------------- pages
@api
def overview(ctx):
    run = manager.current
    return {"aom": aom.health(), "simulator": simulator.state(), "keys_missing": provision.missing_keys(),
            "run": run and run.snapshot(), "catalog_version": catalog.catalog_version(),
            "plan": [{"agent": a, "label": label, "about": about, "role": policy.AGENTS[a][0], "scope": policy.AGENTS[a][1]}
                     for a, label, about in STAGES]}


@api
def setup_get(ctx):
    return provision.status(ctx["admin"])


@api
def setup_apply(ctx):
    out = provision.apply(ctx["admin"])
    return {**out, "status": provision.status(ctx["admin"])}


@api
def run_start(ctx):
    run = manager.start(bool(ctx["body"].get("remediate", True)), ctx["session"]["username"])
    return run.snapshot()


@api
def run_get(ctx):
    run = manager.get(ctx["path"]["run_id"]) if ctx["path"]["run_id"] != "current" else manager.current
    if not run:
        raise ApiError(404, "No such run")
    return run.snapshot()


@api
def run_decide(ctx):
    run = manager.get(ctx["path"]["run_id"])
    approval_id = run and (run.approval or {}).get("approval_id")
    if not approval_id:
        raise ApiError(404, "This run has nothing waiting for a decision")
    out = ctx["admin"].call("POST", f"/v1/approvals/{approval_id}/decide",
                            {"approved": bool(ctx["body"].get("approved")), "note": (ctx["body"].get("note") or None)})
    return {"approval": out.get("approval")}


@api
def simulator_reset(ctx):
    if not simulator.enabled():
        raise ApiError(404, "No simulator is configured")
    return simulator.reset()


@api
def catalog_get(ctx):
    return {
        "version": catalog.catalog_version(),
        "checks": list(catalog.load_checks().values()),
        "diagnostics": list(catalog.load_diagnostics().values()),
        "runbooks": list(catalog.load_runbooks().values()),
        "prompts": [{k: p.get(k) for k in ("name", "description", "content")} for p in catalog.load_prompts().values()],
        "dependencies": pack_agents.DEPENDS_ON,
    }


@api
def governance_run(ctx):
    out = manager.verify()
    # `aiops verify` leaves its probe call in the approval queue. Close it, as the person who ran the check.
    if out["probe_approval_id"]:
        try:
            ctx["admin"].call("POST", f"/v1/approvals/{out['probe_approval_id']}/decide",
                              {"approved": False, "note": "AIOps demo console: governance check probe"})
            out["probe_closed"] = True
        except aom.AomError:
            out["probe_closed"] = False
    return out


@api
def memory_get(ctx):
    return {"user_id": pack_agents.cluster_user(config.CLUSTER),
            "checks": [{"id": c["id"], "title": c["title"]} for c in catalog.load_checks().values() if c["kind"] != "forecast"],
            **aom.memory(ctx["admin"], pack_agents.cluster_user(config.CLUSTER))}


@api
def memory_known_normal(ctx):
    """What `aiops learn-normal` does: a profile memory the detector reads."""
    from .runner import clients
    body = ctx["body"]
    check, hours, note = str(body.get("check_id") or ""), str(body.get("utc_hours") or "0-23"), str(body.get("note") or "").strip()
    if check not in catalog.load_checks():
        raise ApiError(400, f"Unknown check '{check}'")
    try:
        start, end = (int(x) for x in hours.split("-"))
        assert 0 <= start <= 23 and 0 <= end <= 23
    except (ValueError, AssertionError):
        raise ApiError(400, "Hours must be a UTC range such as 1-3 or 0-23") from None
    if not note:
        raise ApiError(400, "Say why this is expected; the note is what the detector shows")
    clients()["aiops-detector"].add_memory(
        pack_agents.cluster_user(config.CLUSTER), note[:400], memory_type="profile",
        metadata={"kind": "known_normal", "check_id": check, "utc_hours": f"{start}-{end}"})
    return {"recorded": True}


@api
def memory_delete(ctx):
    ctx["admin"].call("DELETE", f"/v1/agent-memory/entries/{ctx['path']['memory_id']}")
    return {"deleted": True}


@api
def memory_forget(ctx):
    out = ctx["admin"].call("POST", "/v1/agent-memory/forget", {"user_id": pack_agents.cluster_user(config.CLUSTER)})
    return {"entries_removed": out.get("entries_removed")}


@api
def trace_get(ctx):
    trace_id = ctx["path"]["trace_id"]
    if not trace_id.isalnum() or len(trace_id) > 64:
        raise ApiError(400, "Not a trace ID")
    return {"trace_id": trace_id, "trace": aom.trace(ctx["admin"], trace_id), "audit": aom.audit(ctx["admin"], trace_id)}


async def healthz(request: Request):
    return JSONResponse({"status": "ok"})


async def index(request: Request):
    return FileResponse(config.STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})


class SecurityHeaders:
    HEADERS = [
        (b"x-content-type-options", b"nosniff"), (b"x-frame-options", b"DENY"),
        (b"referrer-policy", b"strict-origin-when-cross-origin"),
        (b"content-security-policy", b"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                                     b"frame-ancestors 'none'; base-uri 'none'; form-action 'self'"),
    ]

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                message["headers"] = [*message.get("headers", []), *self.HEADERS]
            await send(message)
        await self.app(scope, receive, send_with_headers)


def create_app():
    routes = [
        Route("/healthz", healthz),
        Route("/api/session", session_get),
        Route("/api/login", login, methods=["POST"]),
        Route("/api/logout", logout, methods=["POST"]),
        Route("/api/overview", overview),
        Route("/api/setup", setup_get),
        Route("/api/setup/apply", setup_apply, methods=["POST"]),
        Route("/api/runs", run_start, methods=["POST"]),
        Route("/api/runs/{run_id}", run_get),
        Route("/api/runs/{run_id}/decision", run_decide, methods=["POST"]),
        Route("/api/simulator/reset", simulator_reset, methods=["POST"]),
        Route("/api/catalog", catalog_get),
        Route("/api/governance", governance_run, methods=["POST"]),
        Route("/api/memory", memory_get),
        Route("/api/memory/known-normal", memory_known_normal, methods=["POST"]),
        Route("/api/memory/forget", memory_forget, methods=["POST"]),
        Route("/api/memory/entries/{memory_id:path}", memory_delete, methods=["DELETE"]),
        Route("/api/traces/{trace_id}", trace_get),
        Mount("/static", StaticFiles(directory=config.STATIC_DIR)),
        Mount("/aom-ui", StaticFiles(directory=config.AOM_UI_DIR, check_dir=False)),
        Route("/", index),
    ]
    return SecurityHeaders(Starlette(routes=routes))
