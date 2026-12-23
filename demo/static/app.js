// The demo console. No framework and no build step: one module that renders
// from a single state object. Text always goes in through textContent, so
// nothing AOM or a tool returns is ever parsed as markup.

const root = document.getElementById("root");
const state = {
  loading: true, user: null, config: {}, aom: {}, route: location.hash.slice(2) || "run",
  overview: null, run: null, setup: null, setupLog: null, catalog: null, catalogTab: "checks",
  governance: null, memory: null, trace: null, busy: {}, error: null, toast: null, remediate: true,
};

// ------------------------------------------------------------------ helpers
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "style") el.style.cssText = v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === false || c == null) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

async function call(method, path, body) {
  const res = await fetch(path, {
    method, credentials: "same-origin",
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && path !== "/api/login") {
    state.user = null;
    render();
  }
  if (!res.ok) {
    const err = new Error(data.detail || `${res.status} ${res.statusText}`);
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(message, ok = false) {
  state.toast = { message, ok };
  render();
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { state.toast = null; render(); }, ok ? 4000 : 9000);
}

async function act(key, fn) {
  if (state.busy[key]) return;
  state.busy[key] = true;
  render();
  try {
    await fn();
  } catch (e) {
    toast(e.message);
  } finally {
    state.busy[key] = false;
    render();
  }
}

const badge = (cls, text) => h("span", { class: `badge badge-${cls}` }, text);
const mono = (text, extra) => h("span", { class: "cell-mono", ...(extra || {}) }, text);
const chip = (text) => h("span", { class: "tag-chip mono cell-mono" }, text);
const DECISION = { ALLOW: "allow", DENY: "deny", HELD: "medium", ERROR: "error" };
const RISK = { low: "low", medium: "medium", high: "high", critical: "critical" };

function fmt(value, unit) {
  if (value == null) return "-";
  const n = Number(value);
  if (Number.isNaN(n)) return String(value);
  const r = (x, d = 1) => x.toLocaleString(undefined, { maximumFractionDigits: d });
  switch (unit) {
    case "ratio": return `${r(n * 100)}%`;
    case "percent": return `${r(n)}%`;
    case "ns": return `${r(n / 1e6)} ms`;
    case "bytes": return n >= 1e9 ? `${r(n / 1e9)} GB` : `${r(n / 1e6)} MB`;
    default: return `${r(n, 2)}${unit ? ` ${unit}` : ""}`;
  }
}

const clock = (epoch) => (epoch ? new Date(epoch * 1000).toLocaleTimeString() : "-");
const shortTime = (ts) => (ts ? String(ts).replace("T", " ").replace("Z", "") : "-");

function table(headers, rows, opts = {}) {
  return h("div", { class: "table-wrap" },
    h("table", { class: "data-table" },
      h("thead", null, h("tr", null, headers.map((x) => h("th", null, x)))),
      h("tbody", null, rows.length
        ? rows.map((cells) => h("tr", null, cells.map((c) => h("td", null, c))))
        : h("tr", null, h("td", { colspan: headers.length, class: "cell-muted" }, opts.empty || "Nothing to show.")))));
}

const aomLink = (path, text) =>
  h("a", { class: "link", href: `${state.config.aom_url}${path}`, target: "_blank", rel: "noopener noreferrer" }, text, " ↗");

// --------------------------------------------------------------------- data
async function loadSession() {
  const s = await call("GET", "/api/session");
  Object.assign(state, { user: s.user, config: s.config, aom: s.aom, loading: false });
}

async function loadOverview() {
  if (!state.user) return;
  const o = await call("GET", "/api/overview");
  state.overview = o;
  state.aom = o.aom;
  if (o.run && (!state.run || state.run.id === o.run.id || o.run.started_at > state.run.started_at)) state.run = o.run;
}

const LOADERS = {
  setup: async () => { state.setup = await call("GET", "/api/setup"); },
  catalog: async () => { state.catalog = state.catalog || (await call("GET", "/api/catalog")); },
  memory: async () => { state.memory = await call("GET", "/api/memory"); },
  trace: async () => {
    if (state.run?.trace_id) state.trace = await call("GET", `/api/traces/${state.run.trace_id}`);
  },
};

async function loadRoute() {
  const loader = LOADERS[state.route];
  if (!loader || !state.user) return;
  try { await loader(); } catch (e) { if (e.status !== 401) toast(e.message); }
  render();
}

let lastPaint = "";
async function tick() {
  if (!state.user) return;
  try {
    await loadOverview();
    if (state.route === "trace" && ["running", "awaiting_approval"].includes(state.run?.status)) await LOADERS.trace();
  } catch { /* the sidebar shows AOM as unreachable on the next successful poll */ }
  // Repaint only when something a person can see has changed, so typing in a
  // field or reading a table is not interrupted once a second.
  const view = JSON.stringify([state.overview, state.run, state.trace], (k, v) => (k === "now" ? undefined : v));
  if (view !== lastPaint) { lastPaint = view; render(); }
  updateCountdown();
}

function updateCountdown() {
  const el = document.getElementById("countdown");
  if (el && state.run?.wait) {
    const left = Math.max(0, Math.round(state.run.wait.until - Date.now() / 1000));
    el.textContent = `${left}s`;
  }
}

// ------------------------------------------------------------------ actions
const startRun = () => act("run", async () => {
  state.trace = null;
  state.run = await call("POST", "/api/runs", { remediate: state.remediate });
});

const resetIncident = () => act("reset", async () => {
  await call("POST", "/api/simulator/reset");
  await loadOverview();
  toast("The simulated incident is live again.", true);
});

const decide = (approved) => act("decide", async () => {
  const note = document.getElementById("approval-note")?.value || "";
  await call("POST", `/api/runs/${state.run.id}/decision`, { approved, note });
  toast(approved ? "Approved. The agent redeems it on its next poll." : "Denied. AOM will refuse the call.", true);
});

const applySetup = () => act("setup", async () => {
  const out = await call("POST", "/api/setup/apply");
  state.setup = out.status;
  state.setupLog = out;
  await loadOverview();
});

const runGovernance = () => act("governance", async () => {
  state.governance = await call("POST", "/api/governance");
});

const addKnownNormal = () => act("memory", async () => {
  const v = (id) => document.getElementById(id).value;
  await call("POST", "/api/memory/known-normal", { check_id: v("kn-check"), utc_hours: v("kn-hours"), note: v("kn-note") });
  document.getElementById("kn-note").value = "";
  await LOADERS.memory();
  toast("Recorded. The detector reads it on its next pass.", true);
});

const deleteMemory = (id) => act("memory", async () => {
  await call("DELETE", `/api/memory/entries/${encodeURIComponent(id)}`);
  await LOADERS.memory();
});

const forgetMemory = () => {
  if (!confirm(`Erase everything AOM remembers for ${state.memory.user_id}? This cannot be undone.`)) return;
  act("memory", async () => {
    const out = await call("POST", "/api/memory/forget");
    await LOADERS.memory();
    toast(`${out.entries_removed ?? 0} entries erased.`, true);
  });
};

// -------------------------------------------------------------------- login
function loginPage() {
  const submit = (e) => {
    e.preventDefault();
    const form = e.target;
    act("login", async () => {
      state.error = null;
      try {
        const out = await call("POST", "/api/login", { username: form.username.value, password: form.password.value });
        state.user = out.user;
        await loadOverview();
        loadRoute();
      } catch (err) {
        state.error = err.message;
      }
    });
  };
  return h("div", { class: "login-shell" },
    h("div", { class: "login-card" },
      h("div", { class: "login-brand" }, brandMark(),
        h("div", { class: "login-brand-name" }, "Couchbase Labs", h("br"), "AIOps Agent Pack on AOM")),
      h("form", { onsubmit: submit },
        h("h1", { class: "login-title" }, "Sign in"),
        h("p", { class: "login-subtitle" },
          "Use an administrator account from the Agent Operations Manager at ",
          h("span", { class: "cell-mono" }, (state.config.aom_url || "").replace(/^https?:\/\//, "")),
          ". Your password goes to AOM and is not stored here."),
        state.error && h("div", { class: "error-note" }, state.error),
        !state.aom.reachable && h("div", { class: "helper-banner" }, "AOM is not reachable from this console right now."),
        h("div", { class: "field" }, h("label", { for: "username" }, "Username"),
          h("input", { type: "text", id: "username", name: "username", required: true, autofocus: true, autocomplete: "username", "data-keep": true })),
        h("div", { class: "field" }, h("label", { for: "password" }, "Password"),
          h("input", { type: "password", id: "password", name: "password", required: true, autocomplete: "current-password", "data-keep": true })),
        h("button", { class: "btn btn-primary login-submit", type: "submit", disabled: state.busy.login },
          state.busy.login ? "Signing in..." : "Sign in"))));
}

function brandMark() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "couchbase-glyph");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Couchbase");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", "M20.111 14.104a1.467 1.458 0 0 1-1.235 1.503c-1.422.244-4.385.398-6.875.398s-5.454-.15-6.877-.398c-.814-.14-1.235-.787-1.235-1.503V9.417a1.57 1.56 0 0 1 1.235-1.505 15.72 15.619 0 0 1 2.156-.14.537.533 0 0 1 .523.543v3.303c1.463 0 2.727-.086 4.201-.086 1.474 0 2.727.086 4.196.086V8.342a.535.532 0 0 1 .494-.569h.027a15.995 15.891 0 0 1 2.156.14 1.57 1.56 0 0 1 1.234 1.504z");
  svg.append(path);
  return h("div", { class: "brand-mark" }, svg);
}

// ------------------------------------------------------------------ sidebar
const NAV = [
  { label: "Demo", items: [["run", "▸", "Incident Run"], ["cluster", "⛓", "Cluster"]] },
  { label: "Agent Pack", items: [["setup", "⌘", "Setup in AOM"], ["catalog", "≡", "Catalog"], ["governance", "⛨", "Governance Checks"]] },
  { label: "Recorded by AOM", items: [["memory", "◉", "Agent Memory"], ["trace", "⧗", "Trace & Audit"]] },
];
const AOM_LINKS = [["/approvals", "⎔", "Approvals"], ["/traces", "⧗", "Traces"], ["/settings/agents", "⚿", "Agent Identities"], ["/audit-log", "☷", "Audit Log"]];

function toggleTheme() {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("agent-operations-theme", next); } catch { /* not persisted */ }
  render();
}

function sidebar() {
  const dark = document.documentElement.dataset.theme === "dark";
  const pending = state.run?.status === "awaiting_approval";
  const up = state.aom.reachable;
  return h("aside", { class: "sidebar" },
    h("div", { class: "brand" }, brandMark(),
      h("div", { class: "brand-name" }, "Couchbase Labs", h("br"), "AIOps Agent Pack",
        h("div", { class: "brand-sub" }, "on Agent Operations Manager")),
      h("button", { class: "theme-toggle", type: "button", onclick: toggleTheme,
        "aria-label": dark ? "Switch to light mode" : "Switch to dark mode" }, dark ? "☀" : "☾")),
    NAV.map((section) => h("div", { class: "nav-section" },
      h("div", { class: "nav-section-label" }, section.label),
      section.items.map(([route, icon, text]) =>
        h("a", { class: `nav-item${state.route === route ? " active" : ""}`, href: `#/${route}` },
          h("span", { class: "nav-icon" }, icon), h("span", null, text),
          route === "run" && pending && h("span", { class: "nav-badge" }, "1 held"))))),
    h("div", { class: "nav-section" },
      h("div", { class: "nav-section-label" }, "AOM Dashboard"),
      AOM_LINKS.map(([path, icon, text]) =>
        h("a", { class: "nav-item", href: `${state.config.aom_url}${path}`, target: "_blank", rel: "noopener noreferrer" },
          h("span", { class: "nav-icon" }, icon), h("span", null, text), h("span", { class: "nav-ext" }, "↗")))),
    h("div", { class: "sidebar-footer" },
      h("span", { class: "mode-pill" }, state.aom.emulator ? "LOCAL AOM EMULATOR" : "EVERY CALL VIA AOM"),
      h("div", { class: "mode-note" }, state.aom.emulator
        ? "Smoke-test mode: the pack's test double of the gateway, not an appliance."
        : "Agents hold scoped AOM keys only. They never see a cluster URL or credential."),
      h("div", { class: "status-pill", style: "margin-top: 10px" },
        h("span", { class: `status-dot${up ? "" : " down"}` }), up ? "AOM connected" : "AOM unreachable"),
      h("div", { class: "session-row" },
        h("div", null, h("div", { class: "session-user" }, state.user.username),
          h("div", { class: "session-role" }, `${state.user.role} · AOM account`)),
        h("button", { class: "btn btn-secondary btn-sm", onclick: () => act("logout", async () => {
          await call("POST", "/api/logout");
          state.user = null;
        }) }, "Sign out"))));
}

function header(title, subtitle, actions) {
  return h("div", { class: "page-header" },
    h("div", null, h("h1", { class: "page-title" }, title), h("p", { class: "page-subtitle" }, subtitle)),
    actions && h("div", { class: "header-actions" }, actions));
}

const stat = (label, value, hint, cls = "") =>
  h("div", { class: "stat-card" }, h("div", { class: "stat-label" }, label),
    h("div", { class: `stat-value ${cls}` }, value), hint && h("div", { class: "stat-hint" }, hint));

// ----------------------------------------------------------------- run page
const STAGE_STATUS = {
  pending: ["neutral", "waiting"], running: ["info", "running"], done: ["success", "done"],
  error: ["danger", "failed"], skipped: ["neutral", "not needed"], held: ["medium", "held by AOM"],
};

function callsTable(calls) {
  if (!calls.length) return null;
  const held = calls.filter((c) => c.decision === "HELD").length;
  const refused = calls.filter((c) => !["ALLOW", "HELD"].includes(c.decision)).length;
  return h("details", { class: "calls", "data-keep-open": `calls-${calls[0].at}` },
    h("summary", null, `${calls.length} call${calls.length === 1 ? "" : "s"} through AOM`, held ? ` · ${held} held` : "", refused ? ` · ${refused} refused` : ""),
    table(["AOM said", "Call", "Arguments", "Result", "Time"], calls.map((c) => [
      badge(DECISION[c.decision] || "neutral", c.decision === "HELD" ? "held" : c.decision),
      [mono(c.kind === "tool" ? c.target : `${c.kind}: ${c.target}`), c.approval_id && h("div", { class: "field-hint" }, `with ${c.approval_id}`)],
      c.arguments ? mono(JSON.stringify(c.arguments)) : h("span", { class: "cell-muted" }, "-"),
      h("div", { class: "call-detail" }, c.detail || "-"),
      h("span", { class: "num cell-muted" }, `${c.latency_ms} ms`),
    ])));
}

function detectResult(r) {
  return [
    h("h4", null, `${r.findings.length} check${r.findings.length === 1 ? "" : "s"} deviating`),
    r.findings.length
      ? table(["Check", "Service", "Now", "Baseline", "Deviation", "Severity"], r.findings.map((f) => [
        [h("div", null, f.title), mono(f.check_id, { style: "color: var(--text-faint)" })],
        f.service,
        h("span", { class: "num" }, fmt(f.current, f.unit)),
        h("span", { class: "num cell-muted" }, f.baseline_mean != null ? fmt(f.baseline_mean, f.unit) : "-"),
        h("span", { class: "num" }, f.sigma != null ? `${fmt(f.sigma)} σ` : f.threshold ? `${f.threshold.op} ${fmt(f.threshold.value, f.unit)}` : "-"),
        badge(RISK[f.severity] || "neutral", f.severity),
      ]))
      : h("div", { class: "cell-muted" }, "Every check is within its baseline."),
    r.suppressed.length > 0 && h("div", { class: "helper-banner helper-banner-neutral", style: "margin: 12px 0 0 0" },
      h("div", { class: "helper-banner-heading" }, "Expected, from Agent Memory"),
      r.suppressed.map((f) => h("div", null, mono(f.check_id), ` at ${fmt(f.current, f.unit)}: ${f.suppressed_because}`))),
    r.no_data.length > 0 && h("div", { class: "field-hint" }, `No data: ${r.no_data.join(", ")}`),
    h("div", { class: "field-hint" }, `Catalog ${r.catalog_version}`),
  ];
}

function correlateResult(r) {
  if (!r.incidents.length) return h("div", { class: "cell-muted" }, "No alerts are firing.");
  return [
    h("h4", null, `${r.alert_count} alerts collapsed into ${r.incident_count} incident${r.incident_count === 1 ? "" : "s"}`),
    r.incidents.map((g) => {
      const explained = [...g.duplicates, ...g.downstream];
      return h("div", { class: `finding-card sev-${g.root_alert.severity === "critical" ? "critical" : "high"}` },
        h("h3", { class: "finding-title" }, `Root: ${g.root_alert.alertname} on ${g.root_alert.instance}`),
        h("div", { class: "finding-tags" }, badge(RISK[g.root_alert.severity] || "high", g.root_alert.severity),
          badge("neutral", `${g.root_service} service`), badge("neutral", `fingerprint ${g.fingerprint}`)),
        h("p", { class: "finding-summary" }, g.root_alert.summary),
        explained.length > 0 && h("div", { style: "margin-top: 12px" },
          h("div", { class: "sub-heading" }, `Explains ${explained.length} other alert${explained.length === 1 ? "" : "s"}`),
          table(["Alert", "On", "Service", "Started", "Summary"], explained.map((a) => [
            a.alertname, mono(a.instance), a.service, h("span", { class: "cell-muted" }, shortTime(a.starts_at)),
            h("span", { class: "cell-muted" }, a.summary)]))),
        g.seen_before?.length > 0 && h("div", { class: "helper-banner helper-banner-neutral", style: "margin: 12px 0 0 0" },
          h("div", { class: "helper-banner-heading" }, "Seen before, recalled from Agent Memory"),
          g.seen_before.slice(0, 2).map((m) => h("div", null, m.content))));
    }),
  ];
}

function diagnoseResult(r) {
  const requests = r.evidence?.longest_running_requests || [];
  return [
    h("div", { class: "flex-row", style: "margin-bottom: 8px; flex-wrap: wrap" },
      h("h4", { style: "margin: 0" }, "Failure signature"),
      badge(r.signature === "unknown" ? "neutral" : "critical", r.signature.replace(/_/g, " "))),
    h("p", { class: "finding-summary", style: "color: var(--text)" }, r.cause),
    r.narrative && !r.narrative.startsWith("[emulator") && h("div", { class: "helper-banner helper-banner-neutral", style: "margin: 12px 0 0 0" },
      h("div", { class: "helper-banner-heading" }, "Summary written by the model, through AOM"), r.narrative),
    requests.length > 0 && h("div", { style: "margin-top: 12px" },
      h("div", { class: "sub-heading" }, "Evidence: longest running requests"),
      table(["Request", "Elapsed", "Node", "Primary scan", "Statement"], requests.map((q) => [
        mono(q.requestId), h("span", { class: "num" }, q.elapsedTime), mono(q.node),
        q.primaryScan ? h("span", { class: "num" }, `${Number(q.primaryScan).toLocaleString()} keys`) : h("span", { class: "cell-muted" }, "-"),
        h("div", { class: "statement" }, q.statement)]))),
  ];
}

function approvalBox(run) {
  const a = run.approval;
  const busy = state.busy.decide;
  return h("div", { class: "approval-box" },
    h("div", { class: "flex-between", style: "margin-bottom: 8px; gap: 10px" },
      h("div", null,
        h("h3", { class: "approval-title" }, "AOM is holding this call for a person"),
        h("div", { class: "cell-muted", style: "font-size: 12px" },
          "requested by ", mono(a.agent), " as ", mono(a.role),
          a.requested_at ? ` · ${shortTime(a.requested_at)}` : "", " · ", mono(a.approval_id))),
      badge("medium", "pending")),
    a.requested_reason && h("div", { class: "field-hint", style: "margin-bottom: 10px" }, a.requested_reason),
    h("div", { class: "field" },
      h("label", null, "Arguments this approval is bound to"),
      h("div", { class: "json-block" }, [h("span", null, `${a.tool_id}\n`), JSON.stringify(a.arguments || {}, null, 2)]),
      h("div", { class: "field-hint" }, "Approving binds to exactly these arguments, for this agent, once.")),
    h("div", { class: "field" },
      h("label", { for: "approval-note" }, "Note (optional, recorded in AOM's audit log)"),
      h("input", { type: "text", id: "approval-note", "data-keep": true, placeholder: "why you are approving or denying this" })),
    h("div", { class: "flex-row", style: "flex-wrap: wrap" },
      h("button", { class: "btn btn-primary btn-sm", disabled: busy, onclick: () => decide(true) }, "Approve"),
      h("button", { class: "btn btn-danger-outline btn-sm", disabled: busy, onclick: () => decide(false) }, "Deny"),
      h("span", { class: "cell-muted", style: "font-size: 12.5px" }, "or decide it in ", aomLink("/approvals", "AOM Approvals"),
        `, as ${state.user.username} either way.`)));
}

function remediateResult(stage, run) {
  const book = stage.runbook;
  const r = stage.result;
  const out = [];
  if (book) {
    out.push(h("dl", { class: "kv" },
      h("dt", null, "Runbook"), h("dd", null, mono(book.id), " ", badge(RISK[book.risk_level] || "neutral", `${book.risk_level} risk`),
        h("div", { class: "cell-muted", style: "margin-top: 3px" }, book.description)),
      h("dt", null, "Action"), h("dd", null, mono(book.action.tool)),
      h("dt", null, "Then verify"), h("dd", null, book.verify
        ? [mono(book.verify.check), ` after ${book.verify.wait_seconds}s`] : "no check")));
  } else if (stage.status !== "pending" && !r) {
    out.push(h("div", { class: "cell-muted" }, "No diagnosis yet."));
  }
  if (run.status === "awaiting_approval" && run.approval) out.push(h("div", { style: "margin-top: 14px" }, approvalBox(run)));
  if (run.wait && stage.status === "running") {
    out.push(h("div", { class: "helper-banner helper-banner-neutral", style: "margin: 14px 0 0 0" },
      h("span", { class: "spinner" }), ` ${run.wait.reason}: `, h("strong", { id: "countdown" }, "")));
  }
  if (r) {
    const labels = {
      executed: ["success", "executed"], denied: ["danger", "denied"], pending_approval: ["medium", "still waiting"],
      no_runbook: ["neutral", "no runbook for this signature"], not_applied: ["error", "not applied"],
    };
    const [cls, text] = labels[r.status] || ["neutral", r.status];
    const v = r.verification;
    out.push(h("dl", { class: "kv", style: "margin-top: 14px" },
      h("dt", null, "Outcome"), h("dd", null, badge(cls, text),
        r.approval?.decided_by && h("span", { class: "cell-muted" }, `  decided by ${r.approval.decided_by}`)),
      r.result && [h("dt", null, "Tool returned"), h("dd", null, mono(JSON.stringify(r.result)))],
      v && [h("dt", null, "Verification"), h("dd", null,
        badge(r.recovered ? "success" : "danger", r.recovered ? "recovered" : "not recovered"), " ",
        `${v.title}: ${fmt(v.current, v.unit)}`, v.baseline_mean != null ? ` against a baseline of ${fmt(v.baseline_mean, v.unit)}` : "")],
      r.status === "pending_approval" && [h("dt", null, ""), h("dd", { class: "cell-muted" },
        "Nobody decided within this console's wait. The request stays in AOM until it expires.")]));
  }
  return out;
}

function forecastResult(r) {
  return table(["Capacity", "Now", "Limit", "Growth per hour", "Reaches the limit in", ""], r.results.map((f) => {
    const hours = f.hours_to_limit;
    const pct = f.limit ? Math.min(100, Math.max(2, (f.current / f.limit) * 100)) : 0;
    return [
      [h("div", null, f.title), mono(f.check_id, { style: "color: var(--text-faint)" })],
      h("span", { class: "num" }, fmt(f.current, f.unit)),
      h("span", { class: "num cell-muted" }, fmt(f.limit, f.unit)),
      h("span", { class: "num cell-muted" }, fmt(f.slope_per_hour, f.unit)),
      [h("div", { class: "num" }, hours == null ? "not at this rate" : hours >= 48 ? `${fmt(hours / 24)} days` : `${fmt(hours, "")} hours`),
        f.slope_per_hour >= 0 && h("div", { class: `bar${f.firing ? " is-risk" : ""}`, style: "margin-top: 6px" }, h("span", { style: `width: ${pct}%` }))],
      f.firing ? badge("high", `within ${f.warn_within_hours} h`) : badge("success", "ok"),
    ];
  }));
}

function stageCard(stage, index, run) {
  const held = run && stage.agent === "aiops-remediator" && run.status === "awaiting_approval";
  const status = held ? "held" : stage.status || "pending";
  const [cls, text] = STAGE_STATUS[status];
  let result = null;
  if (stage.agent === "aiops-remediator" && run) result = remediateResult(stage, run);
  else if (stage.result) {
    result = { "aiops-detector": detectResult, "aiops-correlator": correlateResult, "aiops-diagnoser": diagnoseResult,
      "aiops-forecaster": forecastResult }[stage.agent](stage.result);
  }
  const hasResult = Array.isArray(result) ? result.filter(Boolean).length > 0 : !!result;
  return h("div", { class: `stage is-${status}` },
    h("div", { class: "stage-rail" },
      h("div", { class: "stage-dot" }, status === "done" ? "✓" : status === "error" ? "!" : index + 1),
      h("div", { class: "stage-line" })),
    h("div", { class: "panel stage-body" },
      h("div", { class: "stage-head" },
        h("h3", { class: "stage-title" }, stage.label), mono(stage.agent, { style: "color: var(--text-muted)" }),
        badge("neutral", stage.role),
        h("span", { class: `badge badge-${cls}` }, status === "running" && h("span", { class: "spinner", style: "width: 9px; height: 9px" }), text)),
      h("p", { class: "stage-about" }, stage.about),
      h("div", { class: "chip-row" }, h("span", { class: "chip-label" }, "May call"), stage.scope.map(chip)),
      hasResult && h("div", { class: "stage-result" }, result),
      callsTable(stage.calls || [])));
}

function runPage() {
  const o = state.overview || {};
  const run = state.run;
  const sim = o.simulator || {};
  const active = run && ["running", "awaiting_approval"].includes(run.status);
  const needsSetup = (o.keys_missing || []).length > 0;
  const stages = run ? run.stages : (o.plan || []).map((s) => ({ ...s, status: "pending", calls: [] }));

  let health = ["-", "", "No pass yet"];
  if (sim.reachable) health = sim.incident ? ["Incident", "is-bad", `${sim.alerts.length} alerts firing`] : ["Recovered", "is-good", "No alerts firing"];
  if (run?.outcome && !sim.reachable) health = [run.outcome, run.outcome === "incident" ? "is-bad" : "is-good", "From the last pass"];
  const c = run?.counts || {};

  return h("div", null,
    header("Incident run",
      `One pass of the pack's AIOps loop on ${state.config.cluster}: detect, correlate, diagnose, remediate, forecast. `
      + "Five agents, each with its own AOM identity, and every call they make goes through the gateway.",
      [h("label", { class: "checkbox-row" },
        h("input", { type: "checkbox", id: "remediate", checked: state.remediate, disabled: active,
          onchange: (e) => { state.remediate = e.target.checked; render(); } }), h("span", null, "Include remediation")),
        sim.enabled && h("button", { class: "btn btn-secondary", disabled: active || state.busy.reset, onclick: resetIncident }, "Reset incident"),
        h("button", { class: "btn btn-primary", disabled: active || needsSetup || state.busy.run, onclick: startRun },
          active ? "Pass running..." : run ? "Run another pass" : "Run a pass")]),
    needsSetup && h("div", { class: "helper-banner" },
      "This console does not hold the agents' AOM keys yet. ", h("a", { class: "link", href: "#/setup" }, "Apply the pack to AOM"), " first."),
    run?.error && h("div", { class: "helper-banner" }, h("div", { class: "helper-banner-heading" }, "The pass stopped"), run.error),
    h("div", { class: "stat-grid" },
      stat("Cluster", health[0], health[2], `small ${health[1]}`),
      stat("Calls through AOM", run ? (c.ALLOW || 0) + (c.HELD || 0) + (c.DENY || 0) + (c.ERROR || 0) : "-",
        run ? `${c.ALLOW || 0} allowed · ${c.HELD || 0} held · ${(c.DENY || 0) + (c.ERROR || 0)} refused or failed` : "Counted as the pass runs"),
      stat("Pass", run ? ({ running: "Running", awaiting_approval: "Waiting on you", completed: "Complete", failed: "Stopped" })[run.status] : "-",
        run ? `Started ${clock(run.started_at)} by ${run.started_by}` : "Nothing has run yet", "small"),
      stat("Trace", run?.trace_id ? h("a", { class: "cell-mono", href: "#/trace" }, `${run.trace_id.slice(0, 12)}…`) : "-",
        run?.trace_id ? "All five agents share it" : "One trace ID per pass", "small")),
    h("div", null, stages.map((s, i) => stageCard(s, i, run))));
}

// ------------------------------------------------------------- cluster page
function clusterPage() {
  const sim = state.overview?.simulator || {};
  if (!sim.enabled) {
    return h("div", null, header("Cluster", `${state.config.cluster} is a real cluster; this console has no direct view of it.`),
      h("div", { class: "card empty-state" }, "The agents see it only through the cb-telemetry tools, and so should you: use Incident Run."));
  }
  if (!sim.reachable) {
    return h("div", null, header("Cluster", "The bundled simulator stands in for Prometheus, Alertmanager and Couchbase Server."),
      h("div", { class: "helper-banner" }, "The simulator is not reachable from this console."));
  }
  return h("div", null,
    header("Cluster",
      `${state.config.cluster} is the pack's simulator: one scripted incident, where a SQL++ request doing a primary index scan `
      + "saturates the Index node. This page reads it directly, as an operator would. The agents cannot.",
      h("button", { class: "btn btn-secondary", disabled: state.busy.reset, onclick: resetIncident }, "Reset incident")),
    h("div", { class: "stat-grid" },
      stat("State", sim.incident ? "Incident" : "Recovered", sim.incident ? `Started ${clock(sim.started)}` : "The runaway request was cancelled",
        `small ${sim.incident ? "is-bad" : "is-good"}`),
      stat("Alerts firing", sim.alerts.length, "From Alertmanager"),
      stat("Nodes", sim.nodes.length, `${sim.nodes.filter((n) => n.status === "healthy").length} healthy`),
      stat("Actions applied", sim.actions.length, "By cb-actions tools")),
    h("div", { class: "two-col" },
      h("div", { class: "card" }, h("h2", { class: "card-title" }, "Nodes"),
        table(["Node", "Services", "Status"], sim.nodes.map((n) => [mono(n.hostname), n.services.join(", "),
          badge(n.status === "healthy" ? "success" : "danger", n.status)]))),
      h("div", { class: "card" }, h("h2", { class: "card-title" }, "Actions applied to the cluster"),
        table(["Action", "Target", "Effect"], sim.actions.map((a) => [mono(a.action), mono(a.request_id || a.otpNode || "-"),
          a.applied === false ? badge("neutral", "no match") : badge("success", "applied")]),
        { empty: "Nothing has changed this cluster. An action lands here only after AOM releases it." }))),
    h("div", { class: "card section-gap" }, h("h2", { class: "card-title" }, "Active alerts"),
      table(["Alert", "Service", "On", "Severity", "Started", "Summary"], sim.alerts.map((a) => [
        a.alertname, a.service, mono(a.instance), badge(RISK[a.severity] || (a.severity === "warning" ? "medium" : "neutral"), a.severity),
        h("span", { class: "cell-muted" }, shortTime(a.starts_at)), h("span", { class: "cell-muted" }, a.summary)]),
      { empty: "No alerts are firing." })));
}

// --------------------------------------------------------------- setup page
const present = (ok, yes = "in AOM", no = "missing") => badge(ok ? "success" : "neutral", ok ? yes : no);

function setupPage() {
  const s = state.setup;
  if (!s) return h("div", null, header("Setup in AOM", "Loading what AOM holds..."));
  const log = state.setupLog;
  return h("div", null,
    header("Setup in AOM",
      "What the pack's `aiops bootstrap` asks AOM to enforce: two roles, two tool servers with a reviewed risk level per tool, "
      + "an approval rule and five scoped agent identities. Applying it is safe to repeat.",
      h("button", { class: "btn btn-primary", disabled: state.busy.setup, onclick: applySetup },
        state.busy.setup ? "Applying..." : s.ready ? "Apply again" : "Apply to AOM")),
    !s.ready && h("div", { class: "helper-banner" }, "Not everything below is in AOM yet, or this console does not hold the agent keys."),
    log && h("div", { class: "panel", style: "margin-bottom: 20px" },
      h("h2", { class: "card-title" }, "Last apply"),
      h("div", { class: "json-block" }, [...log.log, ...log.warnings.map((w) => `warning: ${w}`)].join("\n"))),

    h("h2", { class: "section-title", style: "margin-top: 0" }, "Roles"),
    h("div", { class: "card" }, table(["Role", "For", ""], s.roles.map((r) => [mono(r.id), r.description, present(r.present)]))),

    h("h2", { class: "section-title" }, "MCP tool servers"),
    s.servers.map((srv) => h("div", { class: "card catalog-group" },
      h("div", { class: "catalog-group-header" },
        h("h3", { class: "catalog-group-title" }, srv.label), mono(srv.server_id, { class: "cell-mono catalog-group-id" }),
        present(srv.present, "registered", "not registered"),
        h("span", { class: "catalog-group-count" }, `${srv.tools.length} tools`)),
      h("p", { class: "catalog-group-meta", style: "margin-left: 0" }, "AOM reaches it at ", mono(srv.mcp_url)),
      table(["Tool", "Risk", "Roles allowed", "Approval", "In AOM"], srv.tools.map((t) => [
        [mono(t.name), t.description && h("div", { class: "cell-muted", style: "font-size: 12px; margin-top: 3px" }, t.description)],
        badge(RISK[t.risk_level], t.risk_level),
        h("div", { class: "chip-row" }, t.allowed_roles.map(chip)),
        t.needs_approval ? badge("medium", "always held") : h("span", { class: "cell-muted" }, "-"),
        t.present ? badge(t.trust_status === "trusted" ? "trusted" : "untrusted", t.trust_status || "present") : present(false)])))),

    h("h2", { class: "section-title" }, "Approval rule"),
    h("div", { class: "card" },
      h("dl", { class: "kv" },
        h("dt", null, "Approval tier"), h("dd", null, badge(s.approvals.enabled ? "success" : "neutral", s.approvals.enabled ? "on" : "off")),
        h("dt", null, "Always held"), h("dd", null, h("div", { class: "chip-row" },
          s.approvals.tools.map((t) => h("span", { class: "tag-chip mono cell-mono" }, t.tool_id, t.listed ? " ✓" : " (not listed)")))),
        s.approvals.ttl_seconds && [h("dt", null, "A request expires after"), h("dd", null, `${Math.round(s.approvals.ttl_seconds / 60)} minutes`)],
        s.approvals.grace_seconds && [h("dt", null, "Approved call must run within"), h("dd", null, `${s.approvals.grace_seconds} seconds`)],
        s.approvals.exempt_roles.length > 0 && [h("dt", null, "Exempt roles"), h("dd", null, s.approvals.exempt_roles.join(", "))])),

    h("h2", { class: "section-title" }, "Agent identities"),
    h("div", { class: "card" }, table(["Agent", "Role", "The only tools it may call", "In AOM", "Key"], s.agents.map((a) => [
      mono(a.name), mono(a.role), h("div", { class: "chip-row" }, a.scope.map(chip)),
      present(a.present, a.status || "issued"), present(a.key_held, "held here", "not held")])),
    h("div", { class: "field-hint", style: "margin-top: 12px" },
      "AOM shows a key once. If this console restarts without them, applying again rotates the keys; the previous ones stay valid for AOM's grace window.")));
}

// ------------------------------------------------------------- catalog page
function catalogPage() {
  const c = state.catalog;
  if (!c) return h("div", null, header("Catalog", "Loading..."));
  const tabs = [["checks", `Checks (${c.checks.length})`], ["diagnostics", `Diagnostics (${c.diagnostics.length})`],
    ["runbooks", `Runbooks (${c.runbooks.length})`], ["prompts", `Prompts (${c.prompts.length})`]];
  const body = {
    checks: () => table(["Check", "Service", "Kind", "PromQL", "Fires when"], c.checks.map((k) => [
      [h("div", null, k.title), mono(k.id, { style: "color: var(--text-faint)" })], k.service, badge("neutral", k.kind),
      h("div", { class: "statement" }, k.promql),
      h("span", { class: "cell-muted" }, k.kind === "anomaly"
        ? `${k.baseline.min_sigma || 3} σ above the ${k.baseline.window || "7d"} mean`
        : k.kind === "threshold" ? `${k.threshold.op} ${k.threshold.value} ${k.unit || ""}`
          : `limit within ${k.forecast.warn_within_hours || 72} h at the ${k.forecast.window || "6h"} slope`)])),
    diagnostics: () => c.diagnostics.map((d) => h("div", { style: "margin-bottom: 18px" },
      h("div", { class: "flex-row" }, mono(d.name, { style: "font-weight: 600" })),
      h("div", { class: "cell-muted", style: "margin: 4px 0 8px 0; font-size: 13px" }, d.description),
      h("div", { class: "json-block" }, d.statement))),
    runbooks: () => table(["Runbook", "Answers signature", "Action", "Arguments", "Risk", "Then verify"], c.runbooks.map((r) => [
      [mono(r.id), h("div", { class: "cell-muted", style: "font-size: 12px; margin-top: 3px" }, r.description)],
      badge("neutral", r.signature.replace(/_/g, " ")), mono(r.action.tool), mono(JSON.stringify(r.action.arguments)),
      badge(RISK[r.risk_level] || "neutral", r.risk_level),
      r.verify ? [mono(r.verify.check), ` after ${r.verify.wait_seconds}s`] : "-"])),
    prompts: () => c.prompts.map((p) => h("div", { style: "margin-bottom: 18px" },
      mono(p.name, { style: "font-weight: 600" }),
      h("div", { class: "cell-muted", style: "margin: 4px 0 8px 0; font-size: 13px" }, p.description),
      h("div", { class: "json-block" }, p.content))),
  }[state.catalogTab]();
  return h("div", null,
    header("Catalog",
      "Everything an agent may run or say is a file under version control: PromQL checks, read-only SQL++ diagnostics, "
      + "runbooks and prompts. Agents name them; the tool servers resolve them."),
    h("div", { class: "helper-banner helper-banner-neutral" }, "Catalog version ", mono(c.version),
      ". Each finding and diagnosis records it.",
      state.config.versions?.pack && [" Pack built from ", mono(`${state.config.versions.pack.ref}@${state.config.versions.pack.commit.slice(0, 7)}`),
        ", AOM SDK and theme from ", mono(`${state.config.versions.aom.ref}@${state.config.versions.aom.commit.slice(0, 7)}`), "."]),
    h("div", { class: "card" },
      h("div", { class: "agent-tabs", style: "margin: 0 0 16px 0" }, tabs.map(([id, text]) =>
        h("button", { class: `agent-tab${state.catalogTab === id ? " active" : ""}`, onclick: () => { state.catalogTab = id; render(); } }, text))),
      body));
}

// ---------------------------------------------------------- governance page
function governancePage() {
  const g = state.governance;
  return h("div", null,
    header("Governance checks",
      "The pack's `aiops verify`: it asks the running AOM to prove what the pack relies on. It changes nothing on the cluster. "
      + "The one action it attempts must come back held.",
      h("button", { class: "btn btn-primary", disabled: state.busy.governance, onclick: runGovernance },
        state.busy.governance ? "Checking..." : g ? "Run again" : "Run the checks")),
    state.busy.governance && h("div", { class: "loading-note" }, h("span", { class: "spinner" }), " Asking AOM. This runs one read-only pass, so it takes a few seconds."),
    !g && !state.busy.governance && h("div", { class: "card empty-state" },
      "Nine checks: AOM is reachable, each agent is offered exactly its scope, a read-only agent is refused an action, a pass runs, and an action is held."),
    g && h("div", null,
      h("div", { class: "stat-grid" },
        stat("Result", g.passed ? "All passed" : "Failed", `${g.checks.filter((x) => x.ok).length} of ${g.checks.length} checks`, `small ${g.passed ? "is-good" : "is-bad"}`),
        stat("Probe approval", g.probe_approval_id ? (g.probe_closed ? "Closed" : "Left open") : "-",
          g.probe_approval_id ? (g.probe_closed ? "Denied by you, so it does not sit in the queue" : "Deny it on AOM's Approvals page") : "", "small")),
      h("div", { class: "card" }, table(["", "Check", "Detail"], g.checks.map((x) => [
        h("span", { class: x.ok ? "check-pass" : "check-fail" }, x.ok ? "PASS" : "FAIL"), x.label,
        h("span", { class: "cell-mono cell-muted" }, x.detail || "")])))));
}

// --------------------------------------------------------------- memory page
function memoryPage() {
  const m = state.memory;
  if (!m) return h("div", null, header("Agent Memory", "Loading..."));
  const kinds = { profile: "info", semantic: "success", conversational: "neutral" };
  return h("div", null,
    header("Agent Memory",
      "What the agents have written to AOM's agent memory for this cluster. Profile entries are known-normal patterns the detector "
      + "skips; semantic entries are incident and remediation outcomes the correlator recalls next time.",
      [aomLink("/memory", "Open in AOM"),
        m.available && m.entries.length > 0 && !m.emulator && h("button", { class: "btn btn-danger-outline", disabled: state.busy.memory, onclick: forgetMemory }, "Forget this cluster")]),
    h("div", { class: "panel", style: "margin-bottom: 20px" },
      h("h2", { class: "card-title" }, "Teach the detector a known-normal pattern"),
      h("div", { class: "inline-form" },
        h("div", { class: "field" }, h("label", { for: "kn-check" }, "Check"),
          h("select", { id: "kn-check", "data-keep": true }, m.checks.map((c) => h("option", { value: c.id }, c.title)))),
        h("div", { class: "field" }, h("label", { for: "kn-hours" }, "UTC hours"),
          h("input", { type: "text", id: "kn-hours", value: "0-23", "data-keep": true })),
        h("div", { class: "field" }, h("label", { for: "kn-note" }, "Why it is expected"),
          h("input", { type: "text", id: "kn-note", placeholder: "Nightly compaction", "data-keep": true })),
        h("button", { class: "btn btn-secondary", disabled: state.busy.memory, onclick: addKnownNormal }, "Record")),
      h("div", { class: "field-hint", style: "margin-top: 10px" },
        "The same as `aiops learn-normal`. Written by aiops-detector with its own key, as memory for ", mono(m.user_id), ".")),
    !m.available
      ? h("div", { class: "helper-banner" }, `AOM would not list this memory: ${m.detail}`)
      : h("div", { class: "card" }, table(["Type", "Remembered", "Kind", "Written by", "Incident", "When", ""], m.entries.map((e) => [
        badge(kinds[e.memory_type] || "neutral", e.memory_type),
        [h("div", null, e.content), e.status && e.status !== "active" && h("div", { class: "field-hint" }, e.status)],
        h("span", { class: "cell-muted" }, (e.metadata?.kind || "-").replace(/_/g, " "),
          e.metadata?.check_id ? ` · ${e.metadata.check_id}` : "", e.metadata?.utc_hours ? ` · ${e.metadata.utc_hours} UTC` : ""),
        mono(e.metadata?.agent || "-"), mono(e.session_id || "-"),
        h("span", { class: "cell-muted num" }, shortTime(e.created_at)),
        !m.emulator && h("button", { class: "btn btn-secondary btn-sm", disabled: state.busy.memory, onclick: () => deleteMemory(e.memory_id) }, "Delete")]),
      { empty: "Nothing remembered yet. Run a pass." })));
}

// ---------------------------------------------------------------- trace page
function tracePage() {
  const run = state.run;
  if (!run?.trace_id) {
    return h("div", null, header("Trace & Audit", "What AOM recorded for the last pass."),
      h("div", { class: "card empty-state" }, "Run a pass first. Every agent in it shares one trace ID."));
  }
  const t = state.trace;
  const tr = t?.trace_id === run.trace_id ? t.trace : null;
  const au = t?.trace_id === run.trace_id ? t.audit : null;
  const r = tr?.run;
  return h("div", null,
    header("Trace & Audit",
      "AOM's own record of the last pass, read back with your dashboard session: the spans of the shared trace, and the "
      + "pack's recent entries in the audit log.",
      [h("button", { class: "btn btn-secondary", onclick: loadRoute }, "Refresh"), aomLink("/traces", "Open in AOM")]),
    h("div", { class: "helper-banner helper-banner-neutral" }, "Trace ", mono(run.trace_id), run.incident_id ? [" · incident ", mono(run.incident_id)] : ""),
    !tr ? h("div", { class: "loading-note" }, "Loading...")
      : !tr.available ? h("div", { class: "helper-banner" }, `AOM has no trace for this ID yet: ${tr.detail}`)
        : [r && h("div", { class: "stat-grid" },
          stat("Spans", r.span_count, `${r.error_count} with errors`),
          stat("Tools called", (r.tools_called || []).length, `${(r.tools_denied || []).length} denied`),
          stat("Memory recalls", r.memory_recalls ?? 0, "Searches of agent memory"),
          stat("Model spend", `$${Number(r.cost_usd || 0).toFixed(4)}`, `${r.total_tokens || 0} tokens · ${r.cache_hits || 0} cache hits`)),
        h("div", { class: "card" }, h("h2", { class: "card-title" }, `Spans (${tr.spans.length})`),
          table(["Kind", "Span", "Agent", "Status", "Latency"], tr.spans.map((s) => [
            badge("neutral", s.kind), [mono(s.name || "-"), s.error && h("div", { class: "field-hint" }, s.error)],
            mono(s.agent_id || "-"), badge(s.status === "error" ? "danger" : "success", s.status || "ok"),
            h("span", { class: "num cell-muted" }, s.latency_ms != null ? `${Math.round(s.latency_ms)} ms` : "-")]),
          { empty: "AOM has not written spans for this trace yet. Refresh in a moment." }))],
    au?.available && h("div", { class: "card section-gap" }, h("h2", { class: "card-title" }, "Audit log: the pack's tools and roles"),
      table(["When", "Action", "Decision", "Tool", "Role", "Subject", "Reason"], au.entries.map((e) => [
        h("span", { class: "cell-muted num" }, shortTime(e.timestamp)), e.action || "-",
        badge(DECISION[e.decision] || "neutral", e.decision), mono(e.tool_id || "-"), mono(e.role || "-"), mono(e.subject || "-"),
        h("span", { class: "cell-muted" }, e.reason)]), { empty: "No entries yet." })));
}

// ------------------------------------------------------------------- render
const PAGES = { run: runPage, cluster: clusterPage, setup: setupPage, catalog: catalogPage, governance: governancePage,
  memory: memoryPage, trace: tracePage };

function render() {
  // Keep what the person has typed, the focused field and any opened detail
  // rows across a repaint.
  const kept = {};
  root.querySelectorAll("[data-keep]").forEach((el) => { if (el.id) kept[el.id] = el.value; });
  const open = new Set([...root.querySelectorAll("details[open]")].map((d) => d.dataset.keepOpen));
  const focused = document.activeElement?.id;
  const scroll = window.scrollY;

  let view;
  if (state.loading) view = h("div", { class: "login-shell" }, h("div", { class: "loading-note" }, "Loading..."));
  else if (!state.user) view = loginPage();
  else {
    view = h("div", { class: "app-shell" }, sidebar(), h("main", { class: "main" }, (PAGES[state.route] || runPage)()));
  }
  root.replaceChildren(view, state.toast ? h("div", { class: `toast${state.toast.ok ? " ok" : ""}`, role: "status" }, state.toast.message) : "");

  for (const [id, value] of Object.entries(kept)) {
    const el = document.getElementById(id);
    if (el) el.value = value;
  }
  root.querySelectorAll("details[data-keep-open]").forEach((d) => { if (open.has(d.dataset.keepOpen)) d.open = true; });
  if (focused) document.getElementById(focused)?.focus();
  window.scrollTo(0, scroll);
  updateCountdown();
}

window.addEventListener("hashchange", () => {
  state.route = location.hash.slice(2) || "run";
  render();
  window.scrollTo(0, 0);
  loadRoute();
});

(async function start() {
  try {
    await loadSession();
    await loadOverview();
  } catch (e) {
    state.loading = false;
    state.error = e.message;
  }
  render();
  loadRoute();
  setInterval(tick, 1000);
})();
