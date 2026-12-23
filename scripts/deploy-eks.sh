#!/usr/bin/env bash
# Build the demo image, push it to ECR and run it in the EKS cluster that
# hosts your AOM appliance. Run it from this repository on a machine with
# Docker, or from AWS CloudShell.
#
#   ./scripts/deploy-eks.sh              deploy or update; reach the console with kubectl port-forward
#   ./scripts/deploy-eks.sh --public     also give the console its own load balancer
#   ./scripts/deploy-eks.sh --delete     remove everything this script created in the cluster
#
# Settings (environment variables; the defaults are the floral-dubstep-hideout demo cluster):
#   AWS_REGION       us-east-2
#   CLUSTER          floral-dubstep-hideout
#   AOM_PUBLIC_URL   the AOM dashboard URL you open in a browser
#   AOM_URL          how pods reach AOM. Found from AOM_PUBLIC_URL's load balancer when unset.
#   AOM_VERIFY_TLS   false (AOM's bundled certificate is self-signed); true or a CA path otherwise
#   NAMESPACE        aiops-demo (created if missing)
#   ECR_REPO         aom/couchbase-aom-aiops-demo (created if missing)
#   TAG              this repository's commit, or a timestamp
#   PACK_REF AOM_REF Git refs of the agent pack and AOM built into the image (main)
#   ALLOW_CIDR       with --public: comma-separated CIDRs allowed to reach the console (default: anyone)
#   GITHUB_TOKEN     only if PACK_REPO / AOM_REPO point at private repositories
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

AWS_REGION="${AWS_REGION:-us-east-2}"
CLUSTER="${CLUSTER:-floral-dubstep-hideout}"
AOM_PUBLIC_URL="${AOM_PUBLIC_URL:-https://k8s-customer-gateway-3cdc42ac29-419c6f3c0418a57f.elb.us-east-2.amazonaws.com:3111}"
AOM_PUBLIC_URL="${AOM_PUBLIC_URL%/}"
AOM_VERIFY_TLS="${AOM_VERIFY_TLS:-false}"
NAMESPACE="${NAMESPACE:-aiops-demo}"
ECR_REPO="${ECR_REPO:-aom/couchbase-aom-aiops-demo}"
TAG="${TAG:-$(git rev-parse --short HEAD 2>/dev/null || date +%Y%m%d%H%M%S)}"
PACK_REF="${PACK_REF:-main}"
AOM_REF="${AOM_REF:-main}"

MODE=deploy; PUBLIC=false
for arg in "$@"; do
  case "$arg" in
    --public) PUBLIC=true ;;
    --delete) MODE=delete ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || { echo "This script needs '$1' on the PATH." >&2; exit 1; }; }
need aws; need kubectl; need python3

say "Connecting kubectl to $CLUSTER ($AWS_REGION)"
aws eks update-kubeconfig --region "$AWS_REGION" --name "$CLUSTER" >/dev/null
kubectl version --request-timeout=15s >/dev/null

if [ "$MODE" = delete ]; then
  say "Removing the demo from namespace $NAMESPACE"
  kubectl -n "$NAMESPACE" delete deployment,service,configmap,secret -l app.kubernetes.io/part-of=aiops-demo --ignore-not-found
  cat <<EOF

The cluster side is gone. The namespace, the ECR repository ($ECR_REPO) and what
the pack registered in AOM are left alone. To clear AOM, in its dashboard:
  MCP Servers        unregister cb-telemetry and cb-actions
  Agent Identities   revoke the five aiops-* agents
  Roles & RBAC       delete aiops_observer and aiops_remediator
  Approvals, Policy  remove the three cb-actions tools from the explicit list
EOF
  exit 0
fi
need docker

# ---------------------------------------------------------------- find AOM
# Pods should talk to AOM inside the cluster, not out through its load
# balancer and back. The Service is the one whose load balancer has the
# hostname in AOM_PUBLIC_URL.
if [ -z "${AOM_URL:-}" ]; then
  AOM_URL="$(kubectl get services --all-namespaces -o json | AOM_PUBLIC_URL="$AOM_PUBLIC_URL" python3 -c '
import json, os, sys
from urllib.parse import urlsplit
url = urlsplit(os.environ["AOM_PUBLIC_URL"])
port = url.port or (443 if url.scheme == "https" else 80)
for svc in json.load(sys.stdin)["items"]:
    hosts = [i.get("hostname") or i.get("ip") for i in (svc.get("status", {}).get("loadBalancer", {}).get("ingress") or [])]
    if url.hostname in hosts and any(p.get("port") == port for p in svc["spec"].get("ports", [])):
        m = svc["metadata"]
        print("%s://%s.%s.svc.cluster.local:%d" % (url.scheme, m["name"], m["namespace"], port))
        break
')"
  if [ -n "$AOM_URL" ]; then
    echo "AOM inside the cluster: $AOM_URL"
  else
    AOM_URL="$AOM_PUBLIC_URL"
    echo "No Service in this cluster owns that load balancer; pods will use $AOM_URL."
    echo "If AOM runs in another cluster it will not reach the tool servers here. Set AOM_URL to override."
  fi
fi

# ------------------------------------------------------------ build + push
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
REGISTRY="$ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com"
IMAGE="$REGISTRY/$ECR_REPO:$TAG"
ARCH="$(kubectl get nodes -o jsonpath='{.items[0].status.nodeInfo.architecture}')"

say "Building $IMAGE for linux/$ARCH (agent pack @ $PACK_REF, AOM @ $AOM_REF)"
aws ecr describe-repositories --region "$AWS_REGION" --repository-names "$ECR_REPO" >/dev/null 2>&1 \
  || aws ecr create-repository --region "$AWS_REGION" --repository-name "$ECR_REPO" \
       --image-scanning-configuration scanOnPush=true >/dev/null
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null
SECRET_ARGS=()
[ -n "${GITHUB_TOKEN:-}" ] && SECRET_ARGS=(--secret id=github_token,env=GITHUB_TOKEN)
DOCKER_BUILDKIT=1 docker build --platform "linux/$ARCH" -t "$IMAGE" \
  --build-arg PACK_REF="$PACK_REF" --build-arg AOM_REF="$AOM_REF" \
  ${PACK_REPO:+--build-arg PACK_REPO="$PACK_REPO"} ${AOM_REPO:+--build-arg AOM_REPO="$AOM_REPO"} \
  ${SECRET_ARGS[@]+"${SECRET_ARGS[@]}"} .
docker push "$IMAGE"

# ------------------------------------------------------------------ deploy
say "Deploying to namespace $NAMESPACE"
kubectl get namespace "$NAMESPACE" >/dev/null 2>&1 || kubectl create namespace "$NAMESPACE"

# The token that stops anything but AOM calling the tool servers. Kept across
# deploys, because AOM stores a copy when the pack is applied.
if ! kubectl -n "$NAMESPACE" get secret aiops-demo >/dev/null 2>&1; then
  kubectl -n "$NAMESPACE" create secret generic aiops-demo \
    --from-literal=AIOPS_MCP_BEARER_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
  kubectl -n "$NAMESPACE" label secret aiops-demo app.kubernetes.io/part-of=aiops-demo
fi

if [ "$PUBLIC" = true ]; then
  SERVICE_TYPE=LoadBalancer; CONSOLE_PORT=443
  # Ask for the same kind of load balancer AOM's own Service has.
  ANNOTATIONS="$(kubectl get services --all-namespaces -o json | AOM_URL="$AOM_URL" python3 -c '
import json, os, sys
from urllib.parse import urlsplit
name, _, rest = (urlsplit(os.environ["AOM_URL"]).hostname or "").partition(".")
namespace = rest.split(".")[0]
found = {}
for svc in json.load(sys.stdin)["items"]:
    m = svc["metadata"]
    if (m["name"], m["namespace"]) == (name, namespace):
        found = {k: v for k, v in (m.get("annotations") or {}).items()
                 if k.startswith("service.beta.kubernetes.io/aws-load-balancer-") and not k.endswith(("-name", "-ssl-cert", "-ssl-ports"))}
print(json.dumps(found))
')"
else
  SERVICE_TYPE=ClusterIP; CONSOLE_PORT=8443; ANNOTATIONS='{}'
fi

sed -e "s|__IMAGE__|$IMAGE|g" -e "s|__NAMESPACE__|$NAMESPACE|g" \
    -e "s|__AOM_URL__|$AOM_URL|g" -e "s|__AOM_PUBLIC_URL__|$AOM_PUBLIC_URL|g" -e "s|__AOM_VERIFY_TLS__|$AOM_VERIFY_TLS|g" \
    -e "s|__CONSOLE_SERVICE_TYPE__|$SERVICE_TYPE|g" -e "s|__CONSOLE_PORT__|$CONSOLE_PORT|g" \
    -e "s|__CONSOLE_SERVICE_ANNOTATIONS__|$ANNOTATIONS|g" k8s/aiops-demo.yaml \
  | kubectl -n "$NAMESPACE" apply -f -

if [ "$PUBLIC" = true ] && [ -n "${ALLOW_CIDR:-}" ]; then
  RANGES="$(python3 -c 'import json, sys; print(json.dumps([c.strip() for c in sys.argv[1].split(",") if c.strip()]))' "$ALLOW_CIDR")"
  kubectl -n "$NAMESPACE" patch service aiops-demo-console --type merge -p "{\"spec\":{\"loadBalancerSourceRanges\":$RANGES}}"
fi

for d in aiops-simulator aiops-mcp-servers aiops-demo-console; do
  kubectl -n "$NAMESPACE" rollout status "deployment/$d" --timeout=240s
done

# ------------------------------------------------------------------- where
say "Deployed"
if [ "$PUBLIC" = true ]; then
  HOST=""
  for _ in $(seq 1 36); do
    HOST="$(kubectl -n "$NAMESPACE" get service aiops-demo-console -o jsonpath='{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null || true)"
    [ -n "$HOST" ] && break
    sleep 5
  done
  if [ -n "$HOST" ]; then
    echo "Console:  https://$HOST    (a new load balancer takes a few minutes to answer)"
  else
    echo "The load balancer has no address yet. Check: kubectl -n $NAMESPACE get service aiops-demo-console"
  fi
  [ -z "${ALLOW_CIDR:-}" ] && echo "It is open to the internet, like AOM's own. Re-run with ALLOW_CIDR=x.x.x.x/32 to narrow it."
else
  echo "Console:  kubectl -n $NAMESPACE port-forward service/aiops-demo-console 8443:8443"
  echo "          then open https://localhost:8443"
fi
cat <<EOF
The certificate is self-signed, as AOM's is.

Next:
  1. Sign in with an AOM administrator account ($AOM_PUBLIC_URL).
  2. Setup in AOM, Apply to AOM. This registers the pack's roles, tool servers,
     approval rule and five agents in your AOM.
  3. Incident Run, Run a pass.
EOF
