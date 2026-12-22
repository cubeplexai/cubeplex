---
sidebar_position: 3
title: Kubernetes (Helm)
---

# CubePlex on Kubernetes

A single `helm upgrade --install` deploys CubePlex (backend + frontend +
Postgres + Redis + rustfs + Tempo, plus an optional OpenSandbox subchart) to
an existing Kubernetes cluster, connecting to CubePod by default for sandboxes.

The backend Deployment requires two standard Kubernetes Pod features: **init
containers** (used for the database migration step) and **subPath volume
mounts** (used to assemble config files from a ConfigMap/Secret). Standard
node pools — including managed node pools from any cloud provider, k3s, and
kubeadm — support both. Serverless or "virtual node" offerings that run pods
in a lightweight sandbox instead of a full kubelet (for example, OCI virtual
nodes or Azure AKS virtual nodes) typically do not support one or both. See
[§9 Cloud Provider Compatibility](#9-cloud-provider-compatibility) if your
cluster uses one of these.

## 1. Prerequisites

| Item | Requirement | Notes |
|---|---|---|
| Kubernetes | ≥ 1.21 | kubeadm / k3s / managed clusters all fine |
| Ingress controller | ingress-nginx recommended | the chart uses `ingressClassName: nginx` |
| StorageClass | a dynamic provisioner | the chart can create `cubeplex-work-hostpath` on top of OpenEBS hostpath, or you can point at an existing one |
| Image pull access | cluster nodes reach `ghcr.io` + Docker Hub | default images are the public GHCR releases; only needs a private registry if you self-build |
| Helm | ≥ 3.9 | dependency update + install |
| LLM provider credentials | at least one | see [LLM provider configuration](./overview.md#llm-provider-configuration) |

On the **operator workstation** (not the cluster):

- `helm`, `kubectl` — installs the chart

Only needed if you build your own images instead of using the GHCR releases:

- `uv` — generates `requirements-frozen.txt`, used by `build-and-push.sh`
- `docker` — builds the images

## 2. Architecture

```
Namespace: cubeplex
┌───────────────────────────────────────────────────────────────┐
│  Ingress (cubeplex.local)                                      │
│    /api/*, /health/* → backend  Service:8000                 │
│    /*                → frontend Service:3000                 │
├───────────────────────────────────────────────────────────────┤
│  backend Deployment (1 replica)                               │
│    initContainer: wait for postgres, verify schema cutover    │
│    container:     uvicorn (cubeplex.api.app:create_app)        │
│    mounts: ConfigMap (non-secret) + Secret (secret)           │
├───────────────────────────────────────────────────────────────┤
│  frontend Deployment (1 replica)                              │
│    Next.js standalone runtime (node server.js)                │
├──────────────┬─────────────┬───────────────┬──────────────────┤
│ postgres SS  │ redis SS    │ rustfs SS     │ tempo SS         │
│  + PVC       │  + PVC      │  + PVC + Job  │  + PVC           │
│              │             │  (bucket init)│  ClusterIP only  │
├──────────────┴─────────────┴───────────────┴──────────────────┤
│  opensandbox (optional subchart, disabled by default)           │
└───────────────────────────────────────────────────────────────┘
                                            │
                                            ├── CubePod gateway (default sandbox)
                                            └── LLM providers (external)
```

All PVCs default to the `cubeplex-work-hostpath` StorageClass that the
chart creates. Override `storageClass.basePath` for a different node path,
or set `storageClass.create: false` and point each StatefulSet at an
existing class.

Tempo ([§4.12](#412-tempo-tracing-default-on)) is on by default. It is
ClusterIP-only and never on Ingress; the backend ConfigMap is auto-wired to
it. Two more optional in-namespace services can be turned on: the egress
secret-injection webhook ([§4.10](#410-egress-secret-injection-optional))
and a docling-serve document parser
([§4.11](#411-docling-document-parsing-optional), Deployment + models PVC).
Both of those are off by default.

## 3. Images

The chart defaults to the **public prebuilt release images on GHCR** — the
cluster nodes pull them directly, so there is no operator build step for a
standard install:

```text
ghcr.io/cubeplexai/cubeplex-backend:<version>
ghcr.io/cubeplexai/cubeplex-frontend:<version>
```

A `v<semver>` release tag publishes all four images at that version —
`cubeplex-backend`, `cubeplex-frontend`, `cubeplex-egress-webhook`, and
`cubeplex-sandbox` (the first three built by `images.yml`; the sandbox promoted
to the same tag by `release.yml`, see below). Each tag is a multi-platform
manifest for `linux/amd64`
and `linux/arm64`. GHCR may also show an `unknown/unknown` provenance entry —
metadata, not a runnable platform. Pick a version from the
[releases page](https://github.com/cubeplexai/cubeplex/releases) and set it as
the image tag in §4.1. Use a real release tag, never `latest`.

### Build your own images (optional)

Only needed for a private registry, an air-gapped cluster, or a patched image.
The script pushes to a registry **your cluster nodes can pull from** — set
`REGISTRY` / `REPO` to your own (there is no working public default for a push
target).

```bash
REGISTRY=your-registry.example.com REPO=cubeplex \
  deploy/kubernetes/scripts/build-and-push.sh
```

The script:

1. Runs `uv export` on the host against `backend/uv.lock` to produce
   `backend/requirements-frozen.txt` (gitignored — `uv.lock` stays the
   source of truth).
2. `docker build` for the selected targets, tagging
   `<REGISTRY>/<REPO>/cubeplex-<target>:<YYMMDD>-<branch>-<short-sha>` by
   default.
3. `docker push` the immutable tag. Set `PUSH_LATEST=true` only when a
   development environment explicitly needs a moving `latest` tag.

### Common variables

| Variable | Default | Purpose |
|---|---|---|
| `REGISTRY` | `localhost:5000` | Registry host:port — set to your own. |
| `REPO` | `cubeplex` | Second-level namespace inside the registry. |
| `TAG` | `<YYMMDD>-<branch>-<short-sha>` | Image tag (also accepted as positional arg 1). |
| `TARGET` | `backend frontend` | Space-separated targets; also supports `sandbox` and `egress-webhook`. |
| `PUSH_LATEST` | `false` | Additionally push `latest` when set to `true`. |

### Mirror knobs (network tuning)

The Dockerfiles default to upstream package sources. If your build host
hits Debian, PyPI, npm, or GitHub slowly, override at build time:

| Variable | Example | Effect |
|---|---|---|
| `APT_MIRROR_HOST` | `mirrors.tuna.tsinghua.edu.cn` | Rewrites Debian sources inside both image stages. |
| `PIP_INDEX_URL` | `https://pypi.tuna.tsinghua.edu.cn/simple` | Passed through to pip. |
| `PIP_TRUSTED_HOST` | `pypi.tuna.tsinghua.edu.cn` | Trusts an HTTP/private PyPI host. |
| `UV_INDEX_URL` | same as PIP | Passed through to uv. |
| `NPM_REGISTRY` | `https://registry.npmmirror.com` | Sets `pnpm config registry` in the frontend build. |
| `GITHUB_MIRROR` | `https://githubfast.com/` | Substitutes `https://github.com/` in the generated `requirements-frozen.txt` (only affects the cubeloop git+url dependency). |

Empty / unset → upstream.

### Sandbox image versioning

The sandbox image is heavy, so it's built separately (`sandbox-image.yml`) only
when its inputs change, tracked by `deploy/images/sandbox/VERSION` and tagged
`sandbox-v<version>`. That version is `<app semver>-<YYMMDD>`, e.g.
`0.3.0-260729`: the semver says which application release the image belongs to
and must match it, while the date lets the image be rebuilt more than once
within a release without colliding with an already-published tag. At release,
`release.yml` **promotes** that built image to
`cubeplex-sandbox:v<semver>` (a tag alias, no rebuild) so all four service
images share one release version. The chart's default sandbox image is
therefore `cubeplex-sandbox:v<appVersion>`, matching the rest.

## 4. Author `values.local.yaml`

`values.local.yaml` is the single file an operator edits. Start from the
template:

```bash
cp deploy/kubernetes/charts/cubeplex/values.local.yaml.example \
   deploy/kubernetes/charts/cubeplex/values.local.yaml
$EDITOR deploy/kubernetes/charts/cubeplex/values.local.yaml
```

Each section below is documented in the order you fill it in. Anything under
`backend.configOverrides` / `backend.secrets` maps to a backend config key —
for the full field reference and the merge rules, see the
[backend configuration reference](./backend-config.md).

### 4.1 Image tags (optional)

`image.registry` / `image.repository` default to `ghcr.io` / `cubeplexai`, and
the tag defaults to the chart's `appVersion` — so an installed release chart
already points at the matching images, and you can skip this section entirely.
Set `image` only to override:

```yaml
image:
  # Pin a different image version than the chart's appVersion:
  backend:  { tag: "v0.11.0" }
  frontend: { tag: "v0.11.0" }
```

For a self-built / private-registry image, also set the location:

```yaml
image:
  registry: "your-registry.example.com"
  repository: "cubeplex"
  backend:  { tag: "<YYMMDD>-<branch>-<short-sha>" }   # build-and-push.sh output
  frontend: { tag: "<YYMMDD>-<branch>-<short-sha>" }
```

### 4.2 Backend non-secret config

```yaml
backend:
  configOverrides:
    api:
      public_url: "http://cubeplex.example.com"
    public_base_url: "http://cubeplex.example.com"
    frontend_base_url: "http://cubeplex.example.com"
    deployment:
      mode: single_tenant       # single_tenant | multi_tenant
    auth:
      cookie_secure: false      # HTTP installs MUST set false; HTTPS keeps true
```

| Field | Default | Notes |
|---|---|---|
| `api.public_url` | `http://cubeplex.local` | Absolute URL the backend hands out (OAuth redirects, etc.). |
| `public_base_url` | same | Used by the backend for absolute URL construction. |
| `frontend_base_url` | same | Where the backend redirects browsers. |
| `deployment.mode` | `single_tenant` | Single-tenant auto-creates the org on first user registration. |
| `auth.cookie_secure` | `true` (from `config.production.yaml`) | Must be `false` on plain HTTP, or clients silently drop the auth cookie. |

Anything under `configOverrides` is rendered into
`config.production.local.yaml` and merged by dynaconf on top of
`config.production.yaml`. Any field in `backend/config.yaml` can be
overridden here, for example:

```yaml
backend:
  configOverrides:
    streaming:
      run_event_ttl_seconds: 86400      # default 12h → 24h
    attachments:
      max_file_bytes: 104857600         # 100 MiB
    compaction:
      threshold_ratio: 0.5
```

### 4.3 Backend secrets (required)

```yaml
backend:
  secrets:
    auth:
      jwt_secret: "..."     # openssl rand -hex 32
      csrf_secret: "..."    # openssl rand -hex 32
      vault_key: "..."      # python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'
```

See [Required secrets](./overview.md#required-secrets) for what each field
is for. All three are required — the chart fails install fast if any is
empty.

### 4.4 LLM providers

```yaml
backend:
  secrets:
    llm:
      model_presets:
        tiers:
          lite:  { enabled: true, primary: "openai/gpt-5.6-terra", fallbacks: [] }
          flash: { enabled: true, primary: "openai/gpt-5.6-terra", fallbacks: [] }
          pro:   { enabled: true, primary: "openai/gpt-5.6-terra", fallbacks: [] }
          max:   { enabled: false, primary: null, fallbacks: [] }
        default_preset: pro
      # see LLM provider configuration for the full field reference
```

Configured the same way as the shared
[LLM provider configuration](./overview.md#llm-provider-configuration) —
just nested under `backend.secrets.llm` instead of `production.llm`.

**`model_presets.tiers` needs at least one tier** — `lite`, `flash`, `pro`,
`max` — any subset; tiers you omit are simply treated as disabled, no need to
list them with `enabled: false`. An **empty** `tiers: {}` is the one thing
that's rejected, and rejected loudly: it fails the pod at startup
(`CrashLoopBackOff`) rather than degrading silently, so a broken config is
visible immediately in `kubectl get pods` instead of surfacing later as a
`no_default_preset` 500 on the first chat message.

### 4.5 Sandbox provider (CubePod default / OpenSandbox)

The Helm chart defaults `backend.sandbox.provider` to `"cubepod"` (with
`opensandbox.enabled: false`), which connects to a CubePod gateway:

```yaml
backend:
  sandbox:
    provider: "cubepod"
    cubepod:
      base_url: "http://cubepod-gateway:8080"
      # default_template: "cubeplex-ubuntu24-desktop"
      # warm_pool: ""
  secrets:
    sandbox:
      cubepod:
        api_key: "..."                  # optional Bearer token
```

To use OpenSandbox instead (bundled subchart or external), set
`backend.sandbox.provider: "opensandbox"` and configure `backend.secrets.sandbox`:

```yaml
backend:
  secrets:
    sandbox:
      domain: "<opensandbox-host>:8090"  # OpenSandbox API host:port (no scheme)
      # image defaults to cubeplex-sandbox:v<chart version>; set only to override
      api_key: "..."
  sandbox:
    provider: "opensandbox"
    use_server_proxy: false             # true when the cluster can't reach sandbox pods directly
```

Two supported OpenSandbox layouts:

| Layout | `values.local.yaml` |
|---|---|
| Bundled OpenSandbox subchart | `opensandbox.enabled: true`; `backend.secrets.sandbox.domain` points at `opensandbox-server.opensandbox-system.svc.cluster.local:80` (the vendored subchart hardcodes `fullnameOverride`/`namespaceOverride` — no release-name prefix, no `cubeplex` namespace, port 80 not 8090) |
| External OpenSandbox | `opensandbox.enabled: false`; `backend.secrets.sandbox.domain` points at the external host |

The backend defaults to `sandbox.secure_access: false`. Browser and terminal
panels do **not** go through the OpenSandbox `gateway`/`ingress` component —
they flow through CubePlex's own token-authenticated panel reverse proxy (the
same path used in docker mode), so you don't need to deploy the gateway or
manage OSEP-0011 signing keys. The panels' origin is `api.public_url`, which
must be **browser-reachable and forward WebSocket** (the panels proxy Neko/ttyd
over WS) — the same URL you already set for the backend.

#### Live browser WebRTC TURN relay (`coturn`)

The panel reverse proxy carries HTTP and WebSocket signaling, while Neko streams
the live Chromium desktop over **WebRTC (UDP)**. In Kubernetes, browsers cannot
reach pod IPs directly, so you need a TURN relay reachable by both viewers and
sandbox pods. The sandbox image is environment-agnostic — the backend injects
the TURN configuration at runtime when starting the browser.

Option A — enable the chart's bundled `coturn` `Deployment` (uses `hostNetwork`
on a node whose IP is reachable by both browsers and sandboxes; open TCP/UDP
`3478` and UDP `49160-49200` on that node):

```yaml
coturn:
  enabled: true
  externalIp: "<node-ip>"          # reachable by both viewers and sandbox pods
  nodeName: "<node-name>"          # pin to the node that owns externalIp
  auth:
    username: "neko"
    password: "<strong-password>"
```

When `coturn.enabled: true`, the chart automatically wires `turn_url`,
`turn_username`, and `turn_credential` into the backend ConfigMap/Secret.

Option B — use an external or managed TURN server (leave `coturn.enabled: false`):

```yaml
backend:
  sandbox:
    browser:
      turn_url: "turn:turn.example.com:3478"
      turn_username: "cubeplex"
  secrets:
    sandbox:
      browser:
        turn_credential: "<turn-password>"
```

If your node pool runs CRI-O (see the [image-name troubleshooting
entry](#imageinspecterror--short-name-mode-is-enforcing-returns-ambiguous-list)),
the OpenSandbox subchart's own images need the same `docker.io/` qualification, and its
`configToml` needs `[server] api_key` set explicitly (it does **not** inherit
`backend.secrets.sandbox.api_key` — set the same value manually) or the server refuses
to start:
```yaml
opensandbox:
  opensandbox-server:
    server:
      image: { repository: "docker.io/opensandbox/server", tag: "release-1.1.1" }
    configToml: |
      [server]
      host = "0.0.0.0"
      port = 80
      api_key = "<same value as backend.secrets.sandbox.api_key>"
      [log]
      level = "INFO"
      [runtime]
      type = "kubernetes"
      execd_image = "docker.io/opensandbox/execd:release-1.1.1"
      [kubernetes]
      namespace = "opensandbox"
      informer_resync_seconds = 300
      informer_watch_timeout_seconds = 60
      workload_provider = "batchsandbox"
      batchsandbox_template_file = "/etc/opensandbox/example.batchsandbox-template.yaml"
      [egress]
      image = "docker.io/opensandbox/egress:release-1.1.1"
      mode = "dns+nft"
  opensandbox-controller:
    controller:
      image: { repository: "docker.io/opensandbox/controller", tag: "release-1.1.1" }
      snapshot:
        imageCommitterImage: "docker.io/opensandbox/image-committer:release-1.1.1"
```

The vendored chart's own defaults already point at
`sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/<component>` with
tag `release-1.1.1` (an empty `tag` means that). Use the `docker.io/` form
above only when the nodes cannot pull the default registry, or when CRI-O
rejects short names. `egress.webhook.egressImage` must be the same string as
`[egress].image`. The server refuses to start with an empty API key; the
`configToml` value above can instead be left empty if you set
`OPENSANDBOX_SERVER_API_KEY` from a Secret on the server container. That
value is compared exactly, so the Secret must not contain a trailing newline.

Create both namespaces before installing. CubePlex turns off the 1.1.1 base
chart's namespace creation (`base.fastSandbox.namespaces.createSystem` and
`create` are false): a namespace that already exists without Helm ownership
cannot be adopted, and the fast-sandbox dataplane namespace is unused. The
server chart never creates the sandbox workload namespace:

```bash
kubectl create namespace opensandbox-system
kubectl create namespace opensandbox   # where per-conversation sandbox pods actually run
```

The server waits 60 seconds (`[kubernetes] sandbox_create_timeout_seconds`)
for the sandbox pod to become Running. A cold pull of the execd or egress
image can exceed that, and the create call then returns 504. Pre-pull those
images on the nodes, or raise the timeout in `configToml`.

### 4.6 Bundled infra passwords (required)

```yaml
postgres:
  auth:
    password: "..."     # openssl rand -hex 16

redis:
  auth:
    password: "..."     # openssl rand -hex 16

rustfs:
  auth:
    secretKey: "..."   # openssl rand -hex 16
```

To use **external** Postgres / Redis / rustfs instead, disable the bundled
ones and point the backend at the external endpoints:

```yaml
postgres:
  enabled: false
backend:
  configOverrides:
    database:
      host: "external-pg.example.com"
      port: 5432
      user: cubeplex
      name: cubeplex
  secrets:
    database:
      password: "..."
```

(Same pattern for Redis / rustfs.)

### 4.7 Ingress

```yaml
ingress:
  enabled: true
  className: "nginx"
  host: "cubeplex.example.com"
  tls:
    enabled: false
```

For HTTPS via cert-manager:

```yaml
ingress:
  tls:
    enabled: true
  annotations:
    cert-manager.io/cluster-issuer: "letsencrypt-prod"
backend:
  configOverrides:
    api:
      public_url: "https://cubeplex.example.com"
    public_base_url: "https://cubeplex.example.com"
    frontend_base_url: "https://cubeplex.example.com"
    auth:
      cookie_secure: true
```

### 4.8 StorageClass

```yaml
storageClass:
  create: true                  # set false to use an existing class
  name: cubeplex-work-hostpath
  basePath: /work/cubeplex       # node directory to back the PVCs
```

Using an existing class instead:

```yaml
storageClass:
  create: false
postgres:
  persistence:
    storageClass: "fast-ssd"
redis:
  persistence:
    storageClass: "fast-ssd"
rustfs:
  persistence:
    storageClass: "fast-ssd"
```

### 4.9 OpenSandbox subchart

The chart bundles the OpenSandbox 1.1.1 umbrella (controller + server) under
the same release by default. Ingress gateway, node agent, and fast-sandbox stay
off. Component images default to
`sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/<component>` with
tag `release-1.1.1`. For a registry the nodes cannot reach, or for CRI-O
short-name enforcement, override each repository to
`docker.io/opensandbox/<component>` and set the tag to `release-1.1.1`,
including `execd_image` and `[egress].image` inside `configToml`.

```yaml
opensandbox:
  enabled: false                # use an external, already running OpenSandbox
```

### 4.10 Egress secret-injection (optional)

When enabled, the chart deploys CubePlex's secret-injection feature: a
mitmproxy addon inside each sandbox container intercepts outbound HTTP,
swapping `cbxref_<id>` placeholders for real secret values fetched from the
backend over mTLS. The result: agent tool calls can reference **credentials
by name** (for example, `Authorization: Bearer cbxref_slack_xyz`), and the
real token never enters the sandbox memory, the LLM prompt, or the
conversation history.

Moving pieces the chart wires up:

| Component | Location |
|---|---|
| Mutating admission webhook (Deployment + Service + SA + RBAC) | cubeplex namespace |
| `MutatingWebhookConfiguration` matching sandbox pods | cluster |
| Long-lived MITM CA Secret (`helm.sh/resource-policy: keep`) | cubeplex ns + mirrored into sandbox ns |
| `inject.py` mitmproxy addon ConfigMap | sandbox ns (hardcoded name `egress-inject-addon`) |
| Backend mTLS server cert + mTLS listener on `:8443` | cubeplex ns |
| Updated backend Service exposing `:8443` | cubeplex ns |

The webhook also sets `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE`, and
`NODE_EXTRA_CA_CERTS` on every sandbox app container so clients that ignore
the system trust store (uv, Python `requests`, Node/npm) trust the MITM CA.
Existing values of those names are left alone. Recreate running sandboxes
after upgrading the webhook — admission only runs on new pods.

The `cubeplex-egress-webhook` image ships with each GHCR release, so no extra
build is needed. Turn the feature on in `values.local.yaml`:

```yaml
egress:
  enabled: true
  # Namespace where sandbox pods actually run — NOT the same as where
  # opensandbox-server/-controller themselves run ("opensandbox-system").
  # With the bundled subchart's own defaults, that's "opensandbox" (its
  # configToml's [kubernetes] namespace). Get this wrong and the
  # MutatingWebhookConfiguration's namespaceSelector never matches real
  # sandbox pods — silently, since failurePolicy is Ignore. Confirm with
  # `kubectl get pods -n <namespace>` after a sandbox has been created once.
  sandboxNamespace: "opensandbox"
  webhook:
    image:
      tag: "v0.11.0"             # same release version as backend/frontend
    # MUST exactly match opensandbox-server's configured egress.image.
    # Chart default. Docker Hub override: docker.io/opensandbox/egress:release-1.1.1
    egressImage: "sandbox-registry.cn-zhangjiakou.cr.aliyuncs.com/opensandbox/egress:release-1.1.1"

backend:
  sandbox:
    # REQUIRED — separate from the deploy-side wiring above. Without it the
    # backend never actually builds or sends the placeholder credentials,
    # even though the webhook/mTLS/CA infra is fully deployed and healthy —
    # it just silently does nothing. Defaults correctly on its own (mirrors
    # where the sandbox-side addon actually connects) — only set this if you
    # need to override it.
    # egress_exchange_host: "cubeplex-backend.cubeplex.svc.cluster.local"
```

(Self-building instead? Add `egress-webhook` to `TARGET` when running
`build-and-push.sh` and use that tag.)

Notes:

- **Known chart bug:** the CA the chart auto-generates on first install uses
  Helm/Sprig's built-in `genCA`, which only produces **RSA** keys — but the
  webhook's own `cert_minter.py` hard-requires an **EC** (SECP256R1) key and
  crashes with `TypeError: CA key must be an EC private key` on startup.
  There is no values.yaml-level fix — `deploy/kubernetes/scripts/
  gen-egress-certs.sh` mints a proper EC CA + webhook/backend leaf certs
  using `cert_minter.py`'s own functions and writes the four Secrets the
  chart expects, so the chart's lookup-or-mint logic finds them already
  present and reuses them instead of minting via the broken RSA path.

  **If you install via `deploy/kubernetes/scripts/helm-install.sh`** (the
  "from a repo checkout" path, §5 below), this is handled for you
  automatically — the script detects `egress.enabled` from your rendered
  values and runs `gen-egress-certs.sh` before the `helm upgrade` if the
  certs don't exist yet. Nothing to do.

  **If you install via the published OCI chart** (§5's "Recommended" path —
  a bare `helm upgrade --install ... oci://ghcr.io/...`), there is no
  wrapper script in that flow to run this for you: clone the repo (or just
  fetch `deploy/kubernetes/scripts/gen-egress-certs.sh` and
  `deploy/kubernetes/egress-bundle/webhook/cert_minter.py`) and run it
  yourself **before** the `helm upgrade --install` if `egress.enabled: true`
  — the same kind of required pre-step as generating `jwt_secret`/
  `csrf_secret`/`vault_key` already is for every install.

  Either way, if you ever re-run the script with `FORCE=true` (e.g.
  rotating the CA) on an **already-deployed** release, two things need to
  happen afterward that aren't automatic: (1) a fresh `helm upgrade` — the
  cluster-scoped `MutatingWebhookConfiguration`'s `caBundle` is a
  separately-templated value that does not refresh just because the
  Secrets changed, and until it does, the API server's calls to the webhook
  fail TLS verification silently (`failurePolicy: Ignore` — pods just stop
  getting patched, no error anywhere); and (2) restart the webhook and
  backend Deployments — their pods keep whatever cert data they already
  mounted at startup, Secret volume updates don't get re-read without a
  restart.
- The webhook serving cert and the backend mTLS server cert are signed by
  the same CA and follow the same lookup-or-mint rule.
- The webhook's `MutatingWebhookConfiguration` has `failurePolicy: Ignore`:
  a webhook outage never blocks sandbox pod creation. Affected sandboxes
  start without secret injection (placeholders stay literal) — alert on
  webhook health separately.
- **Sandbox network policy is set once, at sandbox creation** — adding a host
  to `PUT /api/v1/admin/sandbox-policy` does not retroactively apply to a
  sandbox pod already running (e.g. reused across conversations in the same
  workspace). Delete the `BatchSandbox` (not just the Pod, which just gets
  recreated by the controller) to force a fresh sandbox that picks up the
  new policy: `kubectl delete batchsandboxes -n <sandbox-namespace> --all`.
- **A brand-new sandbox's very first outbound request can race the egress
  sidecar's own MITM setup** — the vendored `docker/egress` binary installs
  its transparent-intercept iptables rules a few hundred ms *after* the
  sandbox process is otherwise ready, so an immediate first request can slip
  through unsubstituted (placeholder leaks literally) while later requests on
  the same sandbox are correctly intercepted. This is inside the third-party
  egress binary, not fixable from the chart.

### 4.11 Docling document parsing (optional)

The backend's `DoclingParser` converts uploaded PDF / office documents to
markdown by calling a [docling-serve](https://github.com/docling-project/docling-serve)
instance. Turn it on to deploy that service in-cluster; the chart then
auto-points the backend at it (config key `parsers.docling_serve.base_url`).
Leave it off to skip docling parsing, or point the backend at an external
docling-serve via `backend.configOverrides`.

```yaml
docling:
  enabled: true
  # Default is the CPU image. For GPU, use docling-serve-cu130 and add GPU
  # resources / a nodeSelector under docling.resources.
  # image: ghcr.io/docling-project/docling-serve-cpu:v1.16.1
  persistence:
    storageClass: cubeplex-work-hostpath
    size: 15Gi      # model cache; ~10 GB downloaded on first start
  # Mainland-China HuggingFace mirror for the model download (optional):
  # env:
  #   HF_ENDPOINT: https://hf-mirror.com
  #   HF_TOKEN: hf_xxx        # only for gated/private repos
```

The model set is downloaded once by an initContainer into a ReadWriteOnce
PVC and reused across restarts (single replica, `Recreate` strategy). First
start therefore blocks on the download — watch
`kubectl logs -c model-download deploy/<release>-docling`.

To use an external docling-serve instead of deploying one, keep
`docling.enabled: false` and set the URL directly:

```yaml
backend:
  configOverrides:
    parsers:
      docling_serve:
        base_url: "http://docling.example.internal:5001"
```

### 4.12 Tempo tracing (default on)

The chart deploys Grafana Tempo 3.0.3 as a single process (`-target=all`)
with a local filesystem backend and 7-day retention. The backend ConfigMap
is auto-wired:

- write: `tracing.otlp.endpoint` → `http://<release>-tempo:4318/v1/traces`
- query: `tracing.tempo.query_endpoint` → `http://<release>-tempo:3200`

The admin trace viewer at `/admin/traces` reads that query endpoint. A 503
there means Tempo is disabled or `query_endpoint` is still null.

Tempo's query API has no authentication. Org isolation lives only in
CubePlex (`require_org_admin` plus a TraceQL `org_id` predicate). ClusterIP
is not tenant isolation. Controls:

- Never on Ingress.
- NetworkPolicy (default on) allows ports 3200 / 4318 / 4317 only from pods
  labeled `app.kubernetes.io/component: backend`. Set
  `tempo.networkPolicy.enabled: false` if kubelet `/ready` probes fail —
  those come from the node IP, not a pod.
- `record_content` is false unless you turn it on.
- JSONL on-disk export is off (`tracing.jsonl.enabled: false`) so spans do
  not fill the backend writable layer.

```yaml
tempo:
  enabled: true
  image: grafana/tempo:3.0.3
  retention: 168h
  recordContent: false
  networkPolicy:
    enabled: true
  persistence:
    storageClass: cubeplex-work-hostpath
    size: 10Gi
```

To disable bundled Tempo and point at an external one:

```yaml
tempo:
  enabled: false
backend:
  configOverrides:
    tracing:
      enabled: true
      jsonl:
        enabled: false
      otlp:
        endpoint: "http://tempo.observability.svc:4318/v1/traces"
      tempo:
        query_endpoint: "http://tempo.observability.svc:3200"
```

## 5. Install

### Recommended: from the published chart

Each release publishes the chart to GHCR as an OCI artifact — no repo checkout
needed, just your `values.local.yaml`:

```bash
helm upgrade --install cubeplex oci://ghcr.io/cubeplexai/charts/cubeplex \
  --version 0.11.0 \
  --namespace cubeplex --create-namespace \
  --values values.local.yaml \
  --wait --timeout 10m
```

Pick the chart version from the
[releases page](https://github.com/cubeplexai/cubeplex/releases). The published
chart bundles the infra templates and the OpenSandbox subchart, and its default
image tags match the chart version — so you only supply `values.local.yaml`
(grab the template from the repo or the release assets).

### Alternative: from a repo checkout

For a customized chart or a development build:

```bash
deploy/kubernetes/scripts/helm-install.sh
```

equivalent to:

```bash
# vendor/opensandbox has nested subcharts, so build its deps first
helm dependency update deploy/kubernetes/charts/cubeplex/vendor/opensandbox
helm dependency update deploy/kubernetes/charts/cubeplex
helm upgrade --install cubeplex deploy/kubernetes/charts/cubeplex \
  --namespace cubeplex --create-namespace \
  -f deploy/kubernetes/charts/cubeplex/values.yaml \
  -f deploy/kubernetes/charts/cubeplex/values.local.yaml
```

### Upgrading without interrupting running conversations

The chart configures zero-downtime rolling upgrades so long-running agent runs
finish naturally without blocking releases:

- **Rolling surge (`maxUnavailable: 0`, `maxSurge: 5`)**: Kubernetes starts the
  new backend Pod and waits for `/health/ready` before removing the old Pod from
  `Service` endpoints. Setting `maxSurge: 5` lets up to five older Pods stay
  `Terminating` in the background while draining, so consecutive upgrades are
  not blocked.
- **Aligned long drain (`backend.gracefulDrain.timeoutSeconds: 21600`)**: The
  chart writes `lifecycle.graceful_drain_timeout_seconds` to the backend
  ConfigMap and automatically sets `terminationGracePeriodSeconds` to
  `timeoutSeconds + terminationHeadroomSeconds` (`21720s` / ~6h by default).
  Increase `timeoutSeconds` if your agent runs regularly exceed 6 hours.
- **Endpoint drain grace (`preStopSleepSeconds: 5`)**: Both backend and frontend
  containers sleep briefly before receiving `SIGTERM` so kube-proxy and Ingress
  finish removing the old Pod from endpoints, preventing transient 502s.
- **Seamless SSE resume**: Once the old backend Pod closes its HTTP/SSE
  transport (`transport_shutdown_timeout_seconds: 10`), browsers automatically
  reconnect to the new Pod and resume reading the same Redis Stream via
  `Last-Event-ID` while the old Pod keeps executing to completion.

**Upgrade procedure (best practices):**

1. **Do not pass `--wait` to `helm upgrade`** during normal upgrades. Helm's
   `--wait` waits for old `Terminating` backend Pods to disappear, which will
   block and time out whenever an in-flight agent run is draining.
2. **Wait for the new ReplicaSet to become Ready**, not for old Pods to exit.
   `deploy/kubernetes/scripts/helm-install.sh` does this automatically. If you
   upgrade directly from the OCI chart:

   ```bash
   helm upgrade --install cubeplex oci://ghcr.io/cubeplexai/charts/cubeplex \
     --version <new-version> \
     --namespace cubeplex --create-namespace \
     --values values.local.yaml

   # Verify the new Pod is Running & Ready (old Pods may stay Terminating while draining)
   kubectl -n cubeplex get pods -l app.kubernetes.io/instance=cubeplex
   ```

3. **Monitor draining Pods (optional)**: Check how many runs remain on a
   `Terminating` backend Pod via its logs (`Still draining: N run(s) remaining`):

   ```bash
   kubectl -n cubeplex logs <terminating-backend-pod> --tail=20
   ```

4. **Force-exit only when necessary**: If you must abort a stuck drain
   immediately (for example, an emergency rollback), force-delete that Pod.
   In-flight runs on that Pod will stop and be marked `stale` after
   `lifecycle.stale_run_threshold_seconds` (default `180s`):

   ```bash
   kubectl -n cubeplex delete pod <terminating-backend-pod> --grace-period=0 --force
   ```

5. **Keep database migrations backward-compatible**: Because the new Pod's
   `migrate` init container runs before old Pods finish draining, custom
   deployments or patches should follow expand-and-contract migrations (add new
   columns/tables before dropping old ones in a later release).
6. **Frontend-only upgrades**: Restarting the frontend Pod never interrupts
   agent runs; browsers briefly show `reconnecting` and resume from
   `Last-Event-ID` once the new frontend Pod is Ready.

### Upgrading a database from before the task-lifecycle cutover

The backend init container will refuse this one transition instead of trying
to migrate underneath old pods during a rolling update. Run a two-step
maintenance upgrade:

```bash
# Stop every old API/worker first and wait until no backend pod remains.
kubectl -n cubeplex scale deployment/cubeplex-backend --replicas=0
kubectl -n cubeplex wait --for=delete pod \
  -l app.kubernetes.io/component=backend --timeout=5m

# Upgrade with the one-shot, lock-guarded maintenance hook. Keep replicas at 0.
helm upgrade cubeplex oci://ghcr.io/cubeplexai/charts/cubeplex \
  --version <new-version> --namespace cubeplex --values values.local.yaml \
  --set backend.replicaCount=0 \
  --set backend.lifecycleMaintenance.enabled=true \
  --wait --timeout 20m

# After the hook succeeds, disable it and restore the intended replica count.
helm upgrade cubeplex oci://ghcr.io/cubeplexai/charts/cubeplex \
  --version <new-version> --namespace cubeplex --values values.local.yaml \
  --set backend.lifecycleMaintenance.enabled=false \
  --wait --timeout 10m
```

The maintenance Job stops on active legacy run-lifetime commands, monitors, or
commands whose original sandbox instance or provider process handle was not
recorded. Resolve or stop those items and rerun the same command. It preserves
unknown provider handles instead of polling or killing the current sandbox by
guesswork. Fresh installs and databases that already passed this cutover
continue to use the normal one-command install/upgrade flow.

### Uninstall

```bash
helm uninstall cubeplex -n cubeplex
# StatefulSet PVCs are not auto-deleted:
kubectl delete pvc -n cubeplex -l app.kubernetes.io/name=cubeplex
```

## 6. Post-install verification

### 6.1 Pods

```bash
kubectl -n cubeplex get pods
# Expected:
#   cubeplex-backend-...     1/1  Running
#   cubeplex-frontend-...    1/1  Running
#   cubeplex-postgresql-0    1/1  Running
#   cubeplex-redis-master-0  1/1  Running
#   cubeplex-rustfs-0        1/1  Running
```

### 6.2 Smoke test (deployment correctness)

```bash
INGRESS_IP=<your node IP> deploy/kubernetes/scripts/smoke-test.sh
```

Checks: rollout complete, health endpoints respond, ingress routes backend
+ frontend, Next.js renders HTML. Does **not** hit the LLM.

The backend Pod has `prometheus.io/scrape`, `prometheus.io/path`, and
`prometheus.io/port` annotations for annotation-based Pod discovery. Configure
your Prometheus installation to use those annotations. `/metrics` is available
through the backend ClusterIP Service, not the public Ingress. To inspect it:

```bash
kubectl -n cubeplex port-forward svc/cubeplex-backend 18000:http
curl http://localhost:18000/metrics
```

See the [metric list](./overview.md#metrics) for names and counting rules.

### 6.3 End-to-end test (LLM round-trip)

```bash
HOST=cubeplex.local IP=<your node IP> PORT=30019 \
PROMPT="Say the word hello and nothing else." \
  deploy/kubernetes/scripts/e2e.sh
```

Drives the full path:

```
GET  /api/v1/system/info     — confirm deployment_mode
POST /api/v1/auth/register   — single-tenant auto-setup
POST /api/v1/auth/login      — cookie jar
GET  /api/v1/auth/me         — receive CSRF cookie (safe methods only)
POST /api/v1/onboarding      — only if this is the deployment's first user
POST /ws/{ws}/conversations  — conv_id
POST .../conversations/{conv}/messages — run_id
GET  .../runs/{run}/stream   — SSE; assert text_delta arrives
```

The first user registered on a fresh deployment lands in pending-owner state
with no workspace, so the script runs onboarding to create one. Every later
user is attached to the singleton org at registration and skips that step.

To exercise the sandbox path too:

```bash
PROMPT='List the contents of /workspace (run `ls -la /workspace`).' \
  deploy/kubernetes/scripts/e2e.sh
# Expected: SSE contains tool_call / tool_result events.
```

### 6.4 Manual browser check

```bash
# On the operator workstation
echo "<node IP> cubeplex.local" | sudo tee -a /etc/hosts
# Then visit http://cubeplex.local:<ingress NodePort>/
```

Find the ingress NodePort with
`kubectl -n ingress-nginx get svc ingress-nginx-controller`.

## 7. Troubleshooting

### Backend CrashLoopBackOff

```bash
kubectl -n cubeplex logs deploy/cubeplex-backend -c backend --previous
```

| Symptom | Fix |
|---|---|
| `PermissionError: '/app/logs'` | Image is older than `75da36fb`; rebuild. |
| `CUBEPLEX_AUTH__VAULT_KEY is required` | Add `backend.secrets.auth.vault_key` to `values.local.yaml`. |
| `Could not connect to 'cubeplex-postgresql:5432'` | Postgres still starting; usually self-heals. |
| `Provider 'X' not found` | A model preset references a provider not in `providers`. |
| `tiers must contain at least one tier` | `backend.secrets.llm.model_presets.tiers` is `{}` — add at least one tier. See [§4.4](#44-llm-providers). |

### PVC stays `Pending`

```bash
kubectl get pods -A | grep init-pvc
# ErrImagePull on openebs/linux-utils → pre-pull on every node:
docker pull openebs/linux-utils:3.5.0
# or use an existing StorageClass instead of the chart's openebs SC
```

### `ImageInspectError` / `short name mode is enforcing... returns ambiguous list`

CRI-O (used by some managed node pools, e.g. OCI Container Engine's
non-virtual nodes) refuses to resolve unqualified image references — no
registry host prefix — under its default short-name policy. The chart's
`postgres.image` (`cubeplex/postgresql-pgroonga-pgvector:...`), `redis.image`
(`redis:7-alpine`), and `rustfs.mcImage` (`minio/mc:...`) ship without a
`docker.io/` prefix by default. If your nodes run CRI-O and hit this, fully
qualify them in `values.local.yaml`:

```yaml
postgres: { image: "docker.io/cubeplex/postgresql-pgroonga-pgvector:18.2-pgroonga4.0.6-pgvector0.8.2" }
redis:    { image: "docker.io/library/redis:7-alpine" }
rustfs:   { mcImage: "docker.io/minio/mc:RELEASE.2025-04-08T15-39-49Z" }
```

### Login cookie missing / API 403

- HTTP installs need `backend.configOverrides.auth.cookie_secure: false`.
- 403 on mutating endpoints = CSRF: send any GET first to receive
  `cubeplex_csrf`, then pass it as `X-CSRF-Token` header on
  POST/PUT/PATCH/DELETE.

### Ingress 502

- Backend pod is still in Init / not Ready.
- The ingress controller NodePort lives on the node, not on 127.0.0.1 —
  check `kubectl -n ingress-nginx get svc`.

### LLM responses empty / errors

- Watch the backend log:
  `kubectl -n cubeplex logs deploy/cubeplex-backend -c backend -f`
- Typical causes: invalid `api_key`, wrong `preset` name, model retired.
- Validate the provider out-of-band:
  `curl https://<base_url>/v1/models -H "Authorization: Bearer <key>"`.

## 8. Values reference

Abridged tree of chart values:

```yaml
image:
  registry: "ghcr.io"
  repository: "cubeplexai"
  pullPolicy: "IfNotPresent"
  backend:  { name: "cubeplex-backend",  tag: "" }     # tag required (e.g. v0.11.0)
  frontend: { name: "cubeplex-frontend", tag: "" }     # tag required (e.g. v0.11.0)

backend:
  replicaCount: 1
  strategy:
    type: RollingUpdate
    rollingUpdate: { maxUnavailable: 0, maxSurge: 5 }
  gracefulDrain:
    timeoutSeconds: 21600           # RunManager.drain() cap (6h)
    terminationHeadroomSeconds: 120 # added to terminationGracePeriodSeconds
    preStopSleepSeconds: 5          # endpoint removal grace before SIGTERM
  service: { port: 8000 }
  sandbox:                          # see §4.5
    provider: "cubepod"             # "cubepod" | "opensandbox" | "local"
    use_server_proxy: false
    cubepod: { base_url, default_template, warm_pool }
  resources: { requests, limits }
  env: { ENV_FOR_DYNACONF: production }
  configOverrides:                  # ConfigMap, non-secret
    api: { host, port, public_url }
    deployment: { mode }
    public_base_url
    frontend_base_url
    auth: { cookie_secure }
    # …any backend/config.yaml key
  secrets:                          # Secret
    auth:    { jwt_secret, csrf_secret, vault_key }     # required
    llm:     { model_presets, providers }             # model_presets needs at least one tier, see §4.4
    sandbox: { domain, image, api_key }

frontend:
  replicaCount: 1
  strategy:
    type: RollingUpdate
    rollingUpdate: { maxUnavailable: 0, maxSurge: 1 }
  preStopSleepSeconds: 5
  service: { port: 3000 }
  resources: { ... }

ingress:
  enabled: true
  className: "nginx"
  host: "cubeplex.local"
  tls: { enabled: false }
  annotations: { ... }              # SSE-friendly defaults included

storageClass:
  create: true
  name: "cubeplex-work-hostpath"
  basePath: "/work/cubeplex"

postgres:
  enabled: true
  # postgres:18 + PGroonga + pgvector; required by conversation-search
  image: "cubeplex/postgresql-pgroonga-pgvector:18.2-pgroonga4.0.6-pgvector0.8.2"
  auth: { username, database, password }
  persistence: { storageClass, size }
  resources: { ... }

redis:
  enabled: true
  image: "redis:7-alpine"
  auth: { password }
  persistence: { storageClass, size }
  resources: { ... }

rustfs:
  enabled: true
  image: "rustfs/rustfs:1.0.0-beta.4"
  mcImage: "minio/mc:..."
  auth: { accessKey, secretKey }
  defaultBucket: "cubeplex"
  persistence: { storageClass, size }
  resources: { ... }

docling:                            # optional, see §4.11
  enabled: false
  image: "ghcr.io/docling-project/docling-serve-cpu:v1.16.1"
  service: { port: 5001 }
  persistence: { storageClass, size }
  env: { }                          # e.g. HF_ENDPOINT, HF_TOKEN
  resources: { ... }

tempo:                              # default on, see §4.12
  enabled: true
  image: "grafana/tempo:3.0.3"
  retention: 168h
  recordContent: false
  networkPolicy: { enabled: true }
  persistence: { storageClass, size }
  resources: { ... }

opensandbox:
  enabled: false
  base:
    fastSandbox:
      namespaces: { createSystem: false, create: false }
  ingress-gateway: { enabled: false }
  opensandbox-node-agent: { enabled: false }
  fast-sandbox: { enabled: false }
  opensandbox-server:     { server:     { replicaCount: 1 } }
  opensandbox-controller: { controller: { replicaCount: 1 } }
```

### Minimal `values.local.yaml`

```yaml
image:
  backend:  { tag: "v0.11.0" }
  frontend: { tag: "v0.11.0" }

backend:
  sandbox:
    cubepod:
      base_url: "http://cubepod-gateway:8080"
  configOverrides:
    api:
      public_url: "http://cubeplex.local"
    public_base_url: "http://cubeplex.local"
    frontend_base_url: "http://cubeplex.local"
    auth:
      cookie_secure: false
  secrets:
    auth:
      jwt_secret: "<openssl rand -hex 32>"
      csrf_secret: "<openssl rand -hex 32>"
      vault_key: "<Fernet.generate_key()>"
    llm:
      model_presets:
        tiers:
          lite:  { enabled: true, primary: "openai/gpt-5.6-terra", fallbacks: [] }
          flash: { enabled: true, primary: "openai/gpt-5.6-terra", fallbacks: [] }
          pro:   { enabled: true, primary: "openai/gpt-5.6-terra", fallbacks: [] }
          max:   { enabled: false, primary: null, fallbacks: [] }
        default_preset: pro
      providers:
        openai:               # any OpenAI-compatible endpoint
          base_url: "https://api.openai.com/v1"
          api_key: "sk-..."
          api: "openai-completions"
          models:
            - { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", input: ["text", "image"],
                context_window: 128000, max_tokens: 16384 }

postgres: { auth: { password: "<openssl rand -hex 16>" } }
redis:    { auth: { password: "<openssl rand -hex 16>" } }
rustfs:   { auth: { secretKey: "<openssl rand -hex 16>" } }
```

A fuller annotated template lives at
`deploy/kubernetes/charts/cubeplex/values.local.yaml.example` in the repo.

## 9. Cloud Provider Compatibility

CubePlex requires a Kubernetes node pool with a full kubelet, specifically for
**init container** and **subPath volume mount** support (see above). The
tables below summarize compatibility by provider and service.

### Verified

| Provider | Service | Status | Notes |
|---|---|---|---|
| OCI | Container Engine for Kubernetes — managed node pool | ✅ Supported | Deployed and tested end-to-end, including chat, sandbox, and egress. |
| OCI | Container Engine for Kubernetes — virtual nodes | ❌ Not supported | Pods fail to start (`Pending` / `CrashLoopBackOff`) — no init container or subPath support. |

### Expected to work

The following run a full kubelet and implement the standard Pod API, so init
containers and subPath mounts are expected to work the same way as on OCI's
managed node pools. These have not been independently verified against a live
CubePlex deployment.

| Provider | Service |
|---|---|
| EKS (AWS) | Elastic Kubernetes Service, EC2-backed node groups |
| GKE (Google) | Google Kubernetes Engine, Standard or Autopilot |
| AKS (Azure) | Azure Kubernetes Service, standard (VM-backed) node pools |
| k3s | Lightweight Kubernetes |
| kubeadm | Self-managed Kubernetes |

### Not supported

| Provider | Service | Status | Details |
|---|---|---|---|
| OCI | Container Engine — virtual nodes | ❌ Not supported | See Verified, above. |
| Azure | AKS virtual nodes (ACI-backed) | ❌ Not supported | Init containers are listed as unsupported in [Microsoft's virtual-nodes documentation](https://learn.microsoft.com/en-us/azure/aks/virtual-nodes#limitations); PersistentVolumeClaims are also unsupported (only an inline Azure Files mount is available). |
| AWS | EKS on Fargate | ⚠️ Partial | Fargate supports init containers, but only static PV provisioning, not dynamic (see [Fargate storage](https://docs.aws.amazon.com/eks/latest/userguide/fargate-pod-configuration.html#fargate-storage)). The chart's default StorageClass requires dynamic provisioning, so Fargate would need a manually pre-provisioned PV, which this guide does not cover. Standard EC2-backed EKS node groups do not have this restriction. |

**OCI Virtual Nodes:** If your OCI cluster uses only virtual nodes, you must add a managed
node pool to run CubePlex. Virtual nodes are optimized for stateless microservices and burst
workloads, not for database-backed applications like CubePlex.

**To add a managed node pool to OCI Kubernetes** (CLI, via `oci ce node-pool create` —
the OCI Console → Container Engine → your cluster → Node Pools → Create Node Pool wizard
does the same thing interactively):

```bash
oci ce node-pool create \
  --cluster-id <cluster-ocid> --compartment-id <compartment-ocid> \
  --name cubeplex-workload --kubernetes-version v1.36.1 \
  --cni-type OCI_VCN_IP_NATIVE --node-shape VM.Standard.E5.Flex \
  --node-shape-config '{"ocpus":2,"memoryInGBs":16}' \
  --node-source-details '{"sourceType":"IMAGE","imageId":"<Oracle-Linux-x.y-OKE-<k8s-version> image OCID>","bootVolumeSizeInGBs":50}' \
  --placement-configs '[{"availabilityDomain":"<AD>","subnetId":"<node-subnet-ocid>"}]' \
  --pod-subnet-ids '["<node-subnet-ocid>"]' \
  --size 2 --ssh-public-key "$(cat ~/.ssh/id_rsa.pub)"
```

Find the right image OCID for your region/k8s version with
`oci ce node-pool-options get --node-pool-option-id <cluster-ocid> --compartment-id <compartment-ocid>`
and filter for `Oracle-Linux-*-OKE-<version>` (non-`aarch64`, non-`GPU` unless you need
those). If a shape returns `Out of host capacity`, just retry with a different shape —
`VM.Standard.E5.Flex` succeeded after `VM.Standard.E3.Flex` failed on capacity in one run.

**The chart does not support `nodeSelector`/`nodeAffinity`** on the backend/frontend
Deployments — there's no values field for it. Don't try to target the new node pool that
way. Instead, keep CubePlex pods off the virtual nodes by making the virtual nodes
unschedulable for **new** pods, which is enough since CubePlex's own pods carry no
special tolerations:

```bash
kubectl taint node <virtual-node-ip> virtual-node=true:NoSchedule   # once per virtual node
```

`kubectl cordon` also works for this (blocks new scheduling regardless of taints/tolerations)
and is simpler if you don't need the taint to persist across node restarts.

**This is not sufficient if you also deploy OpenSandbox** (§4.5): its per-conversation
sandbox pods carry a blanket `tolerations: [{operator: "Exists"}]`, which bypasses taints
entirely, and `oci-bv`'s topology-aware `WaitForFirstConsumer` binding mode still offers
virtual nodes as scheduling candidates even when cordoned — PVC provisioning then fails
outright with `error getting CSINode for selected node "<virtual-node-ip>": csinode.storage.k8s.io "<virtual-node-ip>" not found`
(virtual nodes never run a CSI node plugin), and the BatchSandbox controller loops
forever creating fresh pods that hit the same wall. **If you need OpenSandbox, delete
the virtual node pool entirely** rather than relying on taints/cordon:

```bash
oci ce virtual-node-pool delete --virtual-node-pool-id <virtual-node-pool-ocid> --force
```

Move anything still running on the virtual nodes (e.g. ingress-nginx) to the real pool
first — `kubectl delete pod` on it after cordoning the virtual nodes is enough; it
reschedules onto a schedulable (real) node automatically.

After the node pool is ready (and, if using OpenSandbox, after the virtual node pool is
gone), the standard installation should succeed.
