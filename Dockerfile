# syntax=docker/dockerfile:1.7
# One image, four roles (see demo/__main__.py): the demo console, the agent
# pack's MCP tool servers, its simulator, and a local AOM emulator used only
# by docker-compose.yml.
#
# Nothing from the agent pack or from AOM is copied into this repository.
# Both are cloned here, at the refs below, so the demo always runs the
# pack's real code and wears the AOM dashboard's real stylesheet.
#
#   docker build -t aiops-demo .
#   docker build -t aiops-demo --build-arg PACK_REF=<branch|tag|sha> --build-arg AOM_REF=<...> .
#   docker build -t aiops-demo --secret id=github_token,env=GITHUB_TOKEN .     # private forks

FROM python:3.11-slim AS sources
ARG PACK_REPO=https://github.com/couchbaselabs/couchbase-aom-aiops-agent-pack.git
ARG PACK_REF=main
ARG AOM_REPO=https://github.com/couchbaselabs/couchbase-agent-operations-manager.git
ARG AOM_REF=main

# Optional corporate CA, appended before the first HTTPS call (see certs/README.md).
COPY certs/ /usr/local/share/ca-certificates/extra/
RUN if find /usr/local/share/ca-certificates/extra -name '*.crt' 2>/dev/null | grep -q .; then \
      cat /usr/local/share/ca-certificates/extra/*.crt >> /etc/ssl/certs/ca-certificates.crt; \
    fi
ENV GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt
RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

COPY scripts/fetch-source.sh /usr/local/bin/fetch-source
RUN --mount=type=secret,id=github_token,required=false \
    sh /usr/local/bin/fetch-source "$PACK_REPO" "$PACK_REF" /src/pack \
 && sh /usr/local/bin/fetch-source "$AOM_REPO" "$AOM_REF" /src/aom \
 && printf '{"pack": {"repo": "%s", "ref": "%s", "commit": "%s"}, "aom": {"repo": "%s", "ref": "%s", "commit": "%s"}}\n' \
      "$PACK_REPO" "$PACK_REF" "$(cat /src/pack/.commit)" "$AOM_REPO" "$AOM_REF" "$(cat /src/aom/.commit)" > /src/versions.json \
 # The three files that make the console look like the AOM dashboard.
 && mkdir -p /src/aom-ui \
 && cp /src/aom/ui/src/theme/theme.css /src/aom/ui/public/favicon.svg /src/aom/ui/public/theme-init.js /src/aom-ui/ \
 # The emulator imports AOM's decision modules; pin their few dependencies to AOM's own versions.
 && grep -E '^(bcrypt|cryptography|PyJWT|ldap3)==' /src/aom/operations-manager/requirements.txt > /src/aom-requirements.txt


FROM python:3.11-slim
COPY certs/ /usr/local/share/ca-certificates/extra/
RUN if find /usr/local/share/ca-certificates/extra -name '*.crt' 2>/dev/null | grep -q .; then \
      cat /usr/local/share/ca-certificates/extra/*.crt >> /etc/ssl/certs/ca-certificates.crt; \
    fi
ENV REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    PIP_CERT=/etc/ssl/certs/ca-certificates.crt \
    PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1

COPY --from=sources /src/pack /pack
COPY --from=sources /src/aom/operations-manager/sdk /opt/aom/sdk
COPY --from=sources /src/aom/operations-manager/app /opt/aom/operations-manager/app
COPY --from=sources /src/aom/operations-manager/config.py /opt/aom/operations-manager/config.py
COPY --from=sources /src/aom-requirements.txt /opt/aom/requirements.txt
COPY --from=sources /src/aom-ui /opt/demo/aom-ui
COPY --from=sources /src/versions.json /opt/demo/versions.json

RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --default-timeout=100 --retries 5 "/pack[servers]" /opt/aom/sdk -r /opt/aom/requirements.txt

COPY demo /opt/demo/demo
ENV PYTHONPATH=/opt/demo \
    AIOPS_CATALOG_DIR=/pack/catalog \
    AIOPS_CLUSTERS_FILE=/pack/config/clusters.yaml

RUN groupadd --system --gid 10001 appuser \
 && useradd --system --uid 10001 --gid appuser --home-dir /home/appuser --create-home --shell /usr/sbin/nologin appuser \
 && mkdir -p /data && chown appuser:appuser /data
USER 10001
WORKDIR /opt/demo
VOLUME /data
EXPOSE 8443 8200 8300
ENTRYPOINT ["python3", "-m", "demo"]
CMD ["console"]
