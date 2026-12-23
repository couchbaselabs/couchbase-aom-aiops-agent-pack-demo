"""Runs the pack's own pipeline and records what it does as it happens.

Nothing here decides anything. `aiops_pack.pipeline.run_pipeline` is called
unchanged; the agents get an AOMClient subclass that notes each call and
AOM's answer, and each agent's return value is captured as its stage ends,
so the console can show a pass while it is still running.
"""
from __future__ import annotations

import contextlib
import json
import threading
import time
import uuid

from aiops_pack import catalog, pipeline, policy
from aom_sdk import AOMClient
from aom_sdk.exceptions import AOMAuthenticationError, AOMError

from . import config, provision

STAGES = [
    ("aiops-detector", "Detect", "Runs the catalog's anomaly and threshold checks; drops patterns memory marks as known-normal."),
    ("aiops-correlator", "Correlate", "Collapses firing alerts into incidents by service dependency, one root alert each."),
    ("aiops-diagnoser", "Diagnose", "Runs named, read-only SQL++ diagnostics and matches the evidence to a failure signature."),
    ("aiops-remediator", "Remediate", "Runs the runbook for the signature. AOM holds the call until a person approves it."),
    ("aiops-forecaster", "Forecast", "Hours until disk, memory and connection limits are reached at the current growth rate."),
]
_AGENT_CLASSES = ("DetectAgent", "CorrelateAgent", "DiagnoseAgent", "RemediateAgent", "ForecastAgent")


class NeedsSetup(RuntimeError):
    pass


class Busy(RuntimeError):
    pass


def _plain(value):
    return json.loads(json.dumps(value, default=str))


def _brief(value, limit: int = 400):
    text = json.dumps(value, default=str)
    return text if len(text) <= limit else text[:limit] + "…"


class Run:
    """One pass. Mutated by the worker thread, read by HTTP handlers; both
    take `lock`."""

    def __init__(self, remediate: bool, started_by: str):
        self.lock = threading.Lock()
        self.id = uuid.uuid4().hex[:12]
        self.remediate, self.started_by = remediate, started_by
        self.started_at, self.ended_at = time.time(), None
        self.status = "running"          # running | awaiting_approval | completed | failed
        self.trace_id: str | None = None
        self.error: str | None = None
        self.report: dict | None = None
        self.approval: dict | None = None
        self.wait: dict | None = None
        self.stages = [
            {"agent": agent, "label": label, "about": about, "status": "pending", "calls": [], "result": None,
             "role": policy.AGENTS[agent][0], "scope": policy.AGENTS[agent][1], "started_at": None, "ended_at": None}
            for agent, label, about in STAGES if remediate or agent != "aiops-remediator"
        ]

    def stage(self, agent: str) -> dict | None:
        return next((s for s in self.stages if s["agent"] == agent), None)

    def snapshot(self) -> dict:
        with self.lock:
            calls = [c for s in self.stages for c in s["calls"]]
            return _plain({
                "id": self.id, "status": self.status, "remediate": self.remediate, "started_by": self.started_by,
                "started_at": self.started_at, "ended_at": self.ended_at, "trace_id": self.trace_id,
                "error": self.error, "approval": self.approval, "wait": self.wait, "stages": self.stages,
                "outcome": (self.report or {}).get("status"), "incident_id": (self.report or {}).get("incident_id"),
                "counts": {d: sum(1 for c in calls if c["decision"] == d) for d in ("ALLOW", "HELD", "DENY", "ERROR")},
                "now": time.time(),
            })


class RecordingClient(AOMClient):
    """An AOMClient that tells a Run what it asked AOM and what AOM said."""

    def __init__(self, *args, run: Run | None = None, agent: str = "", **kwargs):
        super().__init__(*args, **kwargs)
        self._run_rec, self._agent = run, agent

    def _note(self, kind: str, target: str, decision: str, started: float, **extra) -> None:
        run = self._run_rec
        if run is None:
            return
        with run.lock:
            stage = run.stage(self._agent)
            if stage is not None:
                stage["calls"].append({"kind": kind, "target": target, "decision": decision, "at": time.time(),
                                       "latency_ms": round((time.time() - started) * 1000), **extra})

    def _wrap(self, kind: str, target: str, fn, summarize=lambda out: None, **extra):
        started = time.time()
        try:
            out = fn()
        except AOMError as exc:
            status = getattr(exc, "status_code", None)
            self._note(kind, target, "DENY" if status in (400, 401, 403, 404, 429) else "ERROR", started,
                       detail=f"{type(exc).__name__}: {exc.detail}", **extra)
            raise
        self._note(kind, target, "ALLOW", started, detail=summarize(out), **extra)
        return out

    # -- runs ---------------------------------------------------------------
    def run(self, name=None, trace_id=None):
        inner, run, agent = super().run(name=name, trace_id=trace_id), self._run_rec, self._agent

        @contextlib.contextmanager
        def staged():
            if run is not None:
                with run.lock:
                    run.trace_id = inner.trace_id
                    stage = run.stage(agent)
                    if stage is not None:
                        stage.update(status="running", started_at=time.time())
            failed = False
            try:
                with inner:
                    yield inner
            except BaseException:
                failed = True
                raise
            finally:
                if run is not None:
                    with run.lock:
                        stage = run.stage(agent)
                        if stage is not None:
                            stage.update(status="error" if failed else "done", ended_at=time.time())
        return staged()

    # -- tools --------------------------------------------------------------
    def invoke(self, tool_id, arguments=None, approval_id=None):
        started, run = time.time(), self._run_rec
        try:
            res = super().invoke(tool_id, arguments, approval_id=approval_id)
        except AOMError as exc:
            status = getattr(exc, "status_code", None)
            self._note("tool", tool_id, "DENY" if status in (400, 401, 403, 404, 429) else "ERROR", started,
                       arguments=arguments or {}, detail=f"{type(exc).__name__}: {exc.detail}")
            raise
        if res.get("status") == "pending_approval":
            self._note("tool", tool_id, "HELD", started, arguments=arguments or {},
                       detail=res.get("detail") or "Held for human approval")
            if run is not None:
                with run.lock:
                    # AOM tells the agent only the status; the arguments are the ones it just sent.
                    run.approval = {**res["approval"], "arguments": arguments or {}, "agent": self._agent,
                                    "role": policy.AGENTS[self._agent][0], "requested_reason": res.get("detail")}
                    run.status = "awaiting_approval"
        else:
            hijack = res.get("hijack_warning")
            self._note("tool", tool_id, "ALLOW", started, arguments=arguments or {},
                       detail=_brief(res.get("result")), hijack=(hijack or {}).get("severity"),
                       approval_id=approval_id)
        return res

    def approval(self, approval_id):
        out = super().approval(approval_id)
        run = self._run_rec
        if run is not None:
            with run.lock:
                run.approval = {**(run.approval or {}), **out}
                if out.get("status") != "pending" and run.status == "awaiting_approval":
                    run.status = "running"
        return out

    # -- memory and completions ----------------------------------------------
    def add_memory(self, user_id, content, **kwargs):
        return self._wrap("memory", f"write {kwargs.get('memory_type') or 'conversational'}",
                          lambda: super(RecordingClient, self).add_memory(user_id, content, **kwargs),
                          lambda out: content[:300])

    def list_memory(self, user_id, **kwargs):
        return self._wrap("memory", f"list {kwargs.get('memory_type') or 'all'}",
                          lambda: super(RecordingClient, self).list_memory(user_id, **kwargs),
                          lambda out: f"{len(out)} entr{'y' if len(out) == 1 else 'ies'}")

    def search_memory(self, user_id, query, **kwargs):
        return self._wrap("memory", f"recall {kwargs.get('memory_type') or 'all'}",
                          lambda: super(RecordingClient, self).search_memory(user_id, query, **kwargs),
                          lambda out: f"{len(out)} match(es) for “{query[:80]}”")

    def complete(self, prompt, **kwargs):
        return self._wrap("llm", "complete",
                          lambda: super(RecordingClient, self).complete(prompt, **kwargs),
                          lambda out: f"{out.get('provider') or 'provider'}/{out.get('model') or 'model'}, "
                                      f"cache {(out.get('cache') or {}).get('status', '-')}")


def clients(run: Run | None = None) -> dict:
    held, missing = provision.keys(), provision.missing_keys()
    if missing:
        raise NeedsSetup("This console does not hold the agent keys yet. Apply the pack to AOM on the Setup page.")
    out = {name: RecordingClient(config.AOM_URL, api_key=held[env], verify=config.verify_tls(), agent_id=name,
                                 run=run, agent=name)
           for name, (_role, _scope, env) in policy.AGENTS.items()}
    try:
        AOMClient(config.AOM_URL, api_key=held[policy.AGENTS["aiops-detector"][2]],
                  verify=config.verify_tls()).catalog()
    except AOMAuthenticationError:
        provision.forget_keys()
        raise NeedsSetup("AOM no longer accepts this console's agent keys. Apply the pack again on the Setup page.") from None
    return out


@contextlib.contextmanager
def _capture(on_result):
    """Swap the pipeline's agent classes for subclasses that report what
    `run()` returned. The module-level lock in RunManager keeps this to one
    pass at a time."""
    originals = {n: getattr(pipeline, n) for n in _AGENT_CLASSES}

    def capturing(cls):
        class Capturing(cls):
            def run(self, *args, **kwargs):
                out = super().run(*args, **kwargs)
                on_result(cls.name, out.as_dict() if hasattr(out, "as_dict") else out)
                return out
        Capturing.__name__ = cls.__name__
        return Capturing

    for n, cls in originals.items():
        setattr(pipeline, n, capturing(cls))
    try:
        yield
    finally:
        for n, cls in originals.items():
            setattr(pipeline, n, cls)


class RunManager:
    def __init__(self):
        self._busy = threading.Lock()
        self._runs: list[Run] = []

    @property
    def current(self) -> Run | None:
        return self._runs[-1] if self._runs else None

    def get(self, run_id: str) -> Run | None:
        return next((r for r in self._runs if r.id == run_id), None)

    def start(self, remediate: bool, started_by: str) -> Run:
        if not self._busy.acquire(blocking=False):
            raise Busy("A pass is already running.")
        try:
            run = Run(remediate, started_by)
            agents = clients(run)
        except BaseException:
            self._busy.release()
            raise
        self._runs = [*self._runs[-9:], run]
        threading.Thread(target=self._work, args=(run, agents), daemon=True, name=f"run-{run.id}").start()
        return run

    def _work(self, run: Run, agents: dict) -> None:
        def on_result(agent: str, result) -> None:
            result = _plain(result)
            with run.lock:
                stage = run.stage(agent)
                if stage is not None:
                    stage["result"] = result
                if agent == "aiops-diagnoser":
                    book = catalog.load_runbooks().get(result.get("signature"))
                    target = run.stage("aiops-remediator")
                    if target is not None:
                        target["runbook"] = book and {k: book.get(k) for k in ("id", "description", "risk_level", "action", "verify")}

        def sleep(seconds: float) -> None:
            with run.lock:
                polling = run.status == "awaiting_approval"
                if not polling:
                    run.wait = {"seconds": seconds, "until": time.time() + seconds,
                                "reason": "The runbook waits before its verification check"}
            time.sleep(seconds)
            with run.lock:
                run.wait = None

        try:
            with _capture(on_result):
                report = pipeline.run_pipeline(
                    agents, config.CLUSTER, remediate=run.remediate,
                    approval_wait_seconds=config.APPROVAL_WAIT_SECONDS,
                    poll_seconds=config.APPROVAL_POLL_SECONDS, sleep=sleep)
            with run.lock:
                run.report, run.status = _plain(report), "completed"
        except Exception as exc:  # noqa: BLE001 - shown to the operator, not swallowed
            with run.lock:
                run.status = "failed"
                run.error = f"{type(exc).__name__}: {getattr(exc, 'detail', None) or exc}"
        finally:
            with run.lock:
                run.ended_at, run.wait = time.time(), None
                for stage in run.stages:
                    if stage["status"] == "pending":
                        stage["status"] = "skipped"
                    elif stage["status"] == "running":
                        stage["status"] = "error"
            self._busy.release()

    def verify(self) -> dict:
        """The pack's own `aiops verify`, line for line."""
        from aiops_pack.verify import verify
        if not self._busy.acquire(blocking=False):
            raise Busy("A pass is running; wait for it to finish.")
        try:
            lines: list[str] = []
            code = verify(clients(), config.CLUSTER, log=lines.append)
        finally:
            self._busy.release()
        checks, probe = [], None
        for line in lines:
            if line[:4] in ("PASS", "FAIL"):
                label, _, detail = line[6:].partition(": ")
                checks.append({"ok": line.startswith("PASS"), "label": label, "detail": detail})
                if label == "action is held for approval" and detail.startswith("apr_"):
                    probe = detail.strip()
        return {"passed": code == 0, "checks": checks, "probe_approval_id": probe}


manager = RunManager()
