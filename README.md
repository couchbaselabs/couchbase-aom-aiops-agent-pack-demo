# Couchbase AIOps agent pack on AOM: demo

A Dockerized, click-through demo of the
[Couchbase AIOps agent pack](https://github.com/couchbaselabs/couchbase-aom-aiops-agent-pack)
running through a [Couchbase Agent Operations Manager](https://github.com/couchbaselabs/couchbase-agent-operations-manager)
(AOM) appliance. A web console, styled after the AOM dashboard, runs one pass
of the pack's loop (detect, correlate, diagnose, remediate, forecast) and
shows what AOM allowed, held and refused along the way.

Nothing from the pack or from AOM is copied into this repository. The image
build clones both and uses the pack's own agents, tool servers, simulator and
`aiops bootstrap` / `aiops verify`, plus the AOM dashboard's own stylesheet.

<img width="1440" height="2607" alt="image" src="https://github.com/user-attachments/assets/1da8610b-9968-46af-a7fa-fd5f21becaba" />


## What runs

One image, started in three roles next to AOM:

| Workload | What it is | Who talks to it |
|---|---|---|
| `aiops-mcp-servers` | The pack's `cb-telemetry` and `cb-actions` MCP tool servers | AOM only (bearer token) |
| `aiops-simulator` | The pack's scripted incident: a runaway SQL++ request, four alerts, a filling disk | The tool servers, and the console's Cluster page |
| `aiops-demo-console` | The web console. Runs the five agents with their own scoped AOM keys | You, over HTTPS |

AOM has to reach the tool servers, so they run in the same Kubernetes cluster
as AOM rather than on a laptop.

## Deploy next to AOM on EKS

From a machine with Docker, the AWS CLI and kubectl, or from AWS CloudShell:

```bash
git clone https://github.com/couchbaselabs/couchbase-aom-aiops-agent-pack-demo.git
cd couchbase-aom-aiops-agent-pack-demo
./scripts/deploy-eks.sh             # then: kubectl -n aiops-demo port-forward service/aiops-demo-console 8443:8443
./scripts/deploy-eks.sh --public    # or give the console its own load balancer
```

The defaults target the `floral-dubstep-hideout` cluster in `us-east-2` and
the AOM dashboard on its `customer/gateway` load balancer. Override with
`CLUSTER`, `AWS_REGION` and `AOM_PUBLIC_URL`; the top of the script lists the
rest. The script:

1. Points kubectl at the cluster.
2. Finds the Service behind AOM's load balancer, so pods reach AOM inside the
   cluster.
3. Builds the image for the nodes' architecture and pushes it to ECR
   (`aom/couchbase-aom-aiops-demo`, created if missing).
4. Creates the `aiops-demo` namespace and a Secret holding a random bearer
   token for the tool servers, then applies `k8s/aiops-demo.yaml`.
5. Prints how to open the console.

It changes nothing in AOM. That happens when you press **Apply to AOM** in the
console, signed in as yourself.

`--public` exposes the console's sign-in page to the internet unless you set
`ALLOW_CIDR=203.0.113.7/32`. `--delete` removes the workloads.

## Run the demo

1. **Sign in** with an AOM administrator account. The console passes the
   password to AOM once and keeps the AOM session in memory; it stores no
   password, and AOM's audit log names you for everything you do here.
2. **Setup in AOM, Apply to AOM.** Runs the pack's `aiops bootstrap`: two
   roles, the two tool servers with a risk level per tool, the approval rule,
   and five agent identities scoped to between one and four tools each.
3. **Incident Run, Run a pass.** The detector finds five checks off their
   baseline, the correlator collapses four alerts into one incident, the
   diagnoser names a runaway query. The remediator's `kill_query` comes back
   **held**: approve it in the console or on AOM's Approvals page. The agent
   redeems the approval, the runbook verifies recovery, and the forecaster
   reports the disk filling.
4. **Reset incident** and run again. The correlator now recalls the last
   outcome from AOM's agent memory.

Also worth showing: **Governance Checks** (the pack's `aiops verify`: a
read-only agent is refused an action tool), **Agent Memory** (teach the
detector a known-normal pattern, then watch it drop that finding),
**Trace & Audit** (AOM's own record of the pass), and the same pass on AOM's
Traces page, which the sidebar links to.

The diagnoser asks AOM for a short written summary. If AOM has an LLM provider
configured, that is one small completion per pass; if not, the pass is the same
without it.

## Local smoke test, no AOM

```bash
docker compose up --build
open https://localhost:8443     # self-signed certificate; any username and password
```

This runs the same console, tool servers and simulator against `local-aom`,
the agent pack's own test double of the gateway: AOM's real decision modules
over in-memory storage. It is for checking the image, not for showing AOM.
Memory deletion and key rotation are not available in it.

## Building the image

```bash
docker build -t aiops-demo .
docker build -t aiops-demo --build-arg PACK_REF=v0.1.0 --build-arg AOM_REF=<sha> .
docker build -t aiops-demo --secret id=github_token,env=GITHUB_TOKEN \
  --build-arg PACK_REPO=https://github.com/you/fork.git .          # private fork
```

`PACK_REF` and `AOM_REF` take a branch, tag or commit. The Catalog page shows
which commits an image was built from. Behind a TLS-inspecting proxy, drop the
CA into `certs/` first.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AOM_URL` | `https://localhost:3111` | Where the console and agents reach AOM (the dashboard origin) |
| `AOM_PUBLIC_URL` | `AOM_URL` | What "Open in AOM" links point at |
| `AOM_VERIFY_TLS` | `true` | `false` for AOM's self-signed certificate, or a CA bundle path |
| `AIOPS_MCP_BASE_URL` | `http://aiops-mcp-servers:8200` | Where AOM reaches the tool servers |
| `AIOPS_MCP_BEARER_TOKEN` | empty | Required by the tool servers and given to AOM as their credential |
| `AIOPS_AOM_AUTH_SECRET_KEY` | empty | AOM's `AUTH_SECRET_KEY`; `cb-actions` then also verifies AOM's signed caller identity |
| `AIOPS_SIMULATOR_URL` | `http://aiops-simulator:8300` | Empty when `clusters.yaml` names a real cluster |
| `AIOPS_DEMO_APPROVAL_WAIT_SECONDS` | `600` | How long a pass waits for a decision |
| `DEMO_TLS` | `self-signed` | `off` to serve plain HTTP behind something that terminates TLS |

## Removing it

`./scripts/deploy-eks.sh --delete` removes the workloads and prints the four
things to undo in AOM (servers, agents, roles, approval list). Memory the
agents wrote for `cluster:demo-cluster` can be erased from the console's Agent
Memory page before you delete it.

## Layout

```
Dockerfile            clones the pack and AOM at pinned refs; one image, four roles
docker-compose.yml    local smoke test with the pack's AOM emulator
k8s/aiops-demo.yaml   the three workloads, for a cluster that already runs AOM
scripts/deploy-eks.sh build, push to ECR, deploy
demo/                 the console: app.py (HTTP), runner.py (runs the pack's pipeline and
                      records each call), provision.py (bootstrap and agent keys), static/ (UI)
```
