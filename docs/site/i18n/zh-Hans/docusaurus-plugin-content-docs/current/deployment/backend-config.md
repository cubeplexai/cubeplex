---
sidebar_position: 4
title: 后端配置
---

# 后端配置参考

后端使用 [dynaconf](https://www.dynaconf.com/) 配置：一组 YAML 文件加环境
变量，按固定顺序合并。本页是完整的字段参考。[Docker Compose](./docker-compose.md)
和 [Kubernetes](./kubernetes.md) 指南只覆盖跑起来必须设置的少数几个 key，其余
都链接回这里。

## 配置的分层方式

活动环境由 `ENV_FOR_DYNACONF` 决定（部署镜像把它设为 `production`）。对该
环境，dynaconf 会按以下顺序加载并**深度合并**——后面的来源优先：

| 顺序 | 来源 | 是否提交 | 放什么 |
|---|---|---|---|
| 1 | `config.yaml`（`default:` 块） | 是 | 每个 key 的基础默认值。不要改。 |
| 2 | `config.production.yaml`（`production:` 块） | 是 | 生产专属默认值（如 `cookie_secure: true`）。不要改。 |
| 3 | `config.production.local.yaml` | 否（gitignored） | **你的非密钥覆盖**——URL、模式、调优。 |
| 4 | `config.production.secrets.yaml` | 否（gitignored） | **你的密钥**——密码、API key、JWT/CSRF/vault 材料。 |
| 5 | 环境变量（`CUBEPLEX_…`） | — | 最高优先级，可覆盖任何 key。 |

你只需编写第 3–5 层。`local` 与 `secrets` 的拆分纯粹是组织上的（可见 vs 敏感）
——dynaconf 对两者的合并方式相同。

:::note 环境段包裹
两个操作者文件都以环境名为顶层 key，并设置 `dynaconf_merge: true`，使其值
合并到（而非替换）默认值之上：

```yaml
dynaconf_merge: true
production:
  api:
    public_url: "https://cubeplex.example.com"
  auth:
    cookie_secure: true
```
:::

### 两种部署模式如何呈现这些文件

- **Docker Compose** 直接把 `config.production.local.yaml` 和
  `config.production.secrets.yaml` 挂载进后端容器。你直接编辑文件（见
  [Compose 指南](./docker-compose.md)）。
- **Kubernetes** 帮你渲染：`values.local.yaml` 里的 `backend.configOverrides`
  变成 local（ConfigMap）文件，`backend.secrets` 变成 secrets（Secret）文件。
  你不用手写 YAML——见 [Kubernetes 指南](./kubernetes.md#42-backend-非密钥配置)。

## 环境变量

任何 key 都可以被环境变量覆盖：前缀 `CUBEPLEX_`，嵌套层级用**双下划线** `__`
连接。

| 配置 key | 环境变量 |
|---|---|
| `auth.jwt_secret` | `CUBEPLEX_AUTH__JWT_SECRET` |
| `auth.csrf_secret` | `CUBEPLEX_AUTH__CSRF_SECRET` |
| `redis.url` | `CUBEPLEX_REDIS__URL` |
| `sandbox.domain` | `CUBEPLEX_SANDBOX__DOMAIN` |
| `parsers.docling_serve.base_url` | `CUBEPLEX_PARSERS__DOCLING_SERVE__BASE_URL` |
| `social_login.google.client_id` | `CUBEPLEX_SOCIAL_LOGIN__GOOGLE__CLIENT_ID` |

环境变量优先于所有文件，因此适合放你不想落盘的密钥。

## 生产环境必填

以下为空时安装会直接失败。认证签名密钥若使用已知占位符或少于 32 个字符，
后端也会拒绝启动：

| Key | 用途 |
|---|---|
| `auth.jwt_secret` | 签发会话 JWT。`openssl rand -hex 32`；占位符和少于 32 个字符的值会被拒绝。 |
| `auth.csrf_secret` | CSRF 双提交 cookie。`openssl rand -hex 32`；占位符和少于 32 个字符的值会被拒绝。 |
| `auth.vault_key` | 加密 MCP / 凭证 vault 的 Fernet key。 |
| `database.password` | Postgres 密码（与你的基础设施一致）。 |
| `redis.url` | 包含 Redis 密码。 |
| `objectstore.access_key` / `access_secret` | S3 / rustfs 凭证。 |
| `llm.providers.*` | 至少一个可用 provider——见 [LLM Provider 配置](./overview.md#llm-provider-配置)。 |

`sandbox.enabled` 必须为 `true`（agent 工具执行），且需根据 `sandbox.provider`
额外设置对应配置：

- **`cubepod`（部署默认）：** 必须设置 `sandbox.cubepod.base_url` 和
  `sandbox.cubepod.default_template`（默认为 `cubeplex-ubuntu24-desktop`）。
  `sandbox.cubepod.api_key` 可选（若填写则拒绝占位符）。
- **`opensandbox`：** 必须设置 `sandbox.domain`、`sandbox.image` 和
  `sandbox.api_key`（拒绝占位符）。
- **`local`：** 仅用于本地开发与测试（直接在后端进程所在目录中执行命令，
  无容器隔离）；不需要外部地址或 API key。

---

## 部署与 API

```yaml
deployment:
  mode: single_tenant     # single_tenant | multi_tenant
api:
  host: "0.0.0.0"
  port: 8000
  public_url: "https://cubeplex.example.com"
  transport_shutdown_timeout_seconds: 10
public_base_url: "https://cubeplex.example.com"
frontend_base_url: "https://cubeplex.example.com"
```

| Key | 默认 | 说明 |
|---|---|---|
| `deployment.mode` | `single_tenant` | `single_tenant` 首次注册时自动建一个 org（OSS）。`multi_tenant` 每个用户一个 org（云端）。 |
| `api.host` / `api.port` | `0.0.0.0` / `8000` | 容器内绑定地址。 |
| `api.public_url` | `""` | 客户端访问后端的 URL。有反代时用**反代**的 URL。 |
| `api.transport_shutdown_timeout_seconds` | `10` | 进入 Agent drain 前，等待 HTTP 请求和 SSE 流关闭的最长时间。 |
| `public_base_url` | `http://localhost:8000` | 用于生成绝对 URL（OAuth 重定向等）。 |
| `frontend_base_url` | `http://localhost:3000` | 后端重定向浏览器的目标。 |

## 认证与会话

```yaml
auth:
  jwt_secret: "…"          # 必填
  csrf_secret: "…"         # 必填
  vault_key: "…"           # 必填（Fernet key）
  cookie_secure: true      # 纯 HTTP 必须设为 false
  jwt_lifetime_seconds: 2592000
  cookie_samesite: "lax"
  password_policy: "high"  # high | low
  rate_limit:
    login_per_minute: 5
    register_per_minute: 3
  email_verification:
    enabled: "auto"        # auto | true | false（auto = 仅当 email.backend == smtp 时开启）
    code_length: 6
    code_ttl_seconds: 600
    max_attempts: 5
```

| Key | 默认 | 说明 |
|---|---|---|
| `auth.cookie_secure` | `true`（生产） | **纯 HTTP 下必须设为 `false`**，否则浏览器会静默丢弃 auth cookie。 |
| `auth.jwt_lifetime_seconds` | `2592000` | 会话时长（30 天）。 |
| `auth.cookie_name` / `csrf_cookie_name` | `cubeplex_auth` / `cubeplex_csrf` | Cookie 名。 |
| `auth.password_policy` | `high` | `high` 强制更强的密码；`low` 放宽。 |
| `auth.rate_limit.*` | 5 / 3 每分钟 | 登录 / 注册限流。 |
| `auth.email_verification.enabled` | `auto` | OTP 邮件验证；`auto` 仅在配置了 SMTP 邮件时开启。 |

## LLM providers

完整字段参考——providers、preset、`default_model` / `fallback_models`——见
[LLM Provider 配置](./overview.md#llm-provider-配置)。这里补充配置层定义的两项：

```yaml
llm:
  model_presets:
    tiers:
      lite: { enabled: true, primary: "provider/model-id", fallbacks: [] }
      pro:  { enabled: true, primary: "provider/model-id", fallbacks: ["provider/backup"] }
    default_preset: pro
```

`model_presets` 把 lite/flash/pro/max 分层预设写入系统 org 的设置（即模型选择器
里用户可选的项）；每个分层是一个主模型 ref 加有序 fallback。`default_preset`
是未选择时使用的分层。

## 数据库、Redis 与对象存储

```yaml
database:
  host: "postgres"        # Docker/K8s 服务名
  port: 5432
  user: "cubeplex"
  name: "cubeplex"
  password: "…"           # 必填
  pool_size: 10
  max_overflow: 20
redis:
  url: "redis://:<password>@redis:6379/0"   # 必填
  key_prefix: "cubeplex"
objectstore:
  provider: "s3"          # s3 | oss
  endpoint: "rustfs:9000"
  bucket: "cubeplex"
  region: "us-east-2"
  access_key: "…"         # 必填
  access_secret: "…"      # 必填
```

使用内置基础设施时，`database.host`、`redis.url`、`objectstore.endpoint` 指向
集群内的服务名——除非你改了服务名或用外部后端，否则不要动。Postgres 必须是
`pgroonga + pgvector` 镜像（conversation-search 会执行 `CREATE EXTENSION`）；
内置 chart 已经用了它。

## Sandbox

控制 agent 工具执行。用户侧行为见 [sandbox 指南](../guides/conversations/sandboxes.md)，
接线方式见各部署指南。

```yaml
sandbox:
  enabled: true
  provider: "opensandbox" # "opensandbox" | "cubepod" | "local"
  domain: "…"             # OpenSandbox API 地址（不带 scheme）
  image: "ghcr.io/cubeplexai/cubeplex-sandbox:v0.11.0"
  api_key: "…"
  command_default_timeout_seconds: 3600 # 新托管任务预留层的默认超时
  use_server_proxy: false # 后端无法直连 sandbox pod/端口时设为 true
  secure_access: false    # docker-runtime OpenSandbox 下必须为 false
  ttl: 1800               # 空闲多少秒后清理
  ready_timeout: 300      # 等待 sandbox 就绪（覆盖冷拉镜像）
  run_user: "cubeplex"    # 容器内 agent shell 的身份
  run_uid: 1000           # 容器内命令执行 UID（null = root）
  run_gid: 1000
  resource:
    cpu: "2"
    memory: "4Gi"
```

使用 CubePod 提供商（`sandbox.provider: "cubepod"`）时，配置 `sandbox.cubepod`
即可，无需设置 OpenSandbox 专属字段（`domain`、`image`、`api_key`、
`use_server_proxy`、`secure_access`）；通用配置（`ttl`、`pause_on_idle`、
`idle_ttl_seconds`、`paused_ttl_seconds`、`ready_timeout`、
`command_default_timeout_seconds`、`run_user` / `run_uid` / `run_gid`、
`resource`）同样生效：

```yaml
sandbox:
  enabled: true
  provider: "cubepod"
  cubepod:
    base_url: "http://cubepod-gateway:8080"
    api_key: ""                                 # 可选 Bearer token
    default_template: "cubeplex-ubuntu24-desktop"
    warm_pool: ""                               # 可选 PodWarmPool 名称
```

| Key | 默认 | 说明 |
|---|---|---|
| `sandbox.enabled` | `true` | 必填。不是 `true` 时 backend 会拒绝启动。 |
| `sandbox.provider` | `cubepod`（部署默认）/ `opensandbox`（`config.yaml`） | 沙箱运行时提供商：`cubepod`、`opensandbox` 或 `local`（`local` 仅用于本地开发与测试，无容器隔离）。Helm `values.yaml` 与 Docker Compose 示例配置均默认使用 `cubepod`。环境变量覆盖：`CUBEPLEX_SANDBOX__PROVIDER`。 |
| `sandbox.domain` / `image` / `api_key` | — | 仅 OpenSandbox 使用。当 `sandbox.provider` 为 `opensandbox` 时三项均必填（拒绝占位符）。环境变量覆盖：`CUBEPLEX_SANDBOX__DOMAIN`、`CUBEPLEX_SANDBOX__IMAGE`、`CUBEPLEX_SANDBOX__API_KEY`。 |
| `sandbox.use_server_proxy` | `true` | 仅 OpenSandbox 使用。直连 pod 设 `false`；Docker 桥接 / 隔离网络设 `true`。 |
| `sandbox.secure_access` | `false` | 仅 OpenSandbox 使用。设为 `true` 时启用 Kubernetes ingress 网关签名 URL。docker-runtime OpenSandbox 下**必须 `false`**。 |
| `sandbox.cubepod.base_url` | `""` | CubePod 网关基础 URL（例如 `http://cubepod-gateway:8080`）。当 `sandbox.provider` 为 `cubepod` 时必填。环境变量覆盖：`CUBEPLEX_SANDBOX__CUBEPOD__BASE_URL`。 |
| `sandbox.cubepod.api_key` | `""` | CubePod 网关的可选 Bearer token（若填写则拒绝占位符）。环境变量覆盖：`CUBEPLEX_SANDBOX__CUBEPOD__API_KEY`。 |
| `sandbox.cubepod.default_template` | `cubeplex-ubuntu24-desktop` | 默认 CubePod 模板名称。当 `sandbox.provider` 为 `cubepod` 时必填。环境变量覆盖：`CUBEPLEX_SANDBOX__CUBEPOD__DEFAULT_TEMPLATE`。 |
| `sandbox.cubepod.warm_pool` | `""` | 创建沙箱时可选使用的 CubePod `PodWarmPool` 名称。环境变量覆盖：`CUBEPLEX_SANDBOX__CUBEPOD__WARM_POOL`。 |
| `sandbox.ttl` | `1800` | 当 `pause_on_idle` 为 `false` 或提供商不支持 `pause` 时，运行中沙箱空闲多少秒后被销毁。 |
| `sandbox.pause_on_idle` | `true` | 在支持 `pause` 的提供商（如 CubePod）上，空闲时暂停沙箱而非直接销毁。环境变量覆盖：`CUBEPLEX_SANDBOX__PAUSE_ON_IDLE`。 |
| `sandbox.idle_ttl_seconds` | `1800` | `pause_on_idle` 将运行中沙箱置为暂停前的空闲秒数。环境变量覆盖：`CUBEPLEX_SANDBOX__IDLE_TTL_SECONDS`。 |
| `sandbox.paused_ttl_seconds` | `0` | 已暂停沙箱被自动销毁前的保留秒数（`<= 0` 表示永不自动销毁，保留系统盘与 `/workspace` 直至沙箱、工作区或账号被删除）。环境变量覆盖：`CUBEPLEX_SANDBOX__PAUSED_TTL_SECONDS`。 |
| `sandbox.ready_timeout` | `300` | 等待新建沙箱就绪的秒数（覆盖冷拉镜像耗时）。 |
| `sandbox.command_default_timeout_seconds` | `3600` | 正整数秒数，上限 `2147483647`（32 位秒数技术上限）。启动时若为超范围值、非整数、布尔值或 `null`，后端会直接拒绝启动。环境变量覆盖：`CUBEPLEX_SANDBOX__COMMAND_DEFAULT_TIMEOUT_SECONDS`。 |
| `sandbox.run_user` / `run_uid` / `run_gid` | `cubeplex` / `1000` / `1000` | agent 命令和上传文件以此用户身份运行，需与沙箱镜像匹配。将 `run_uid` 设为 `null` 可保留原先的 root 默认身份。浏览器组件仍以 root 启动。 |
| `sandbox.resource.cpu` / `memory` | `2` / `4Gi` | 单个 sandbox 的限额。 |
| `sandbox.browser.turn_url` / `turn_username` / `turn_credential` | `""` / `""` / `""` | 沙箱实时浏览器（Neko）使用的 WebRTC TURN 中继配置。后端启动浏览器时以 `NEKO_WEBRTC_ICESERVERS_{FRONTEND,BACKEND}` 运行时注入，使沙箱镜像保持环境无关。示例：`turn:<host>:3478`。环境变量覆盖：`CUBEPLEX_SANDBOX__BROWSER__TURN_URL`、`CUBEPLEX_SANDBOX__BROWSER__TURN_USERNAME`、`CUBEPLEX_SANDBOX__BROWSER__TURN_CREDENTIAL`。 |

当执行任务未提供 `timeout_seconds` 时，后台任务预留层使用 `command_default_timeout_seconds`。
显式传入的正数超时优先，且可超过一小时，但同样不能超过该技术上限。超大值会被直接拒绝，
不会被截断，也不会视为无限制。绝对截止时间只在创建时保存一次；修改配置不会延长已有预留。
关闭完成通知不会移除该期限。monitor 期限、持久 monitor、HTTP 超时、沙箱 TTL 以及前台等待预算各自独立配置。

这是生命周期演进的存储与预留基础。现有 agent 执行路径和协调器尚未切换到该层；仅仅添加此配置本身不会改变它们的行为，也不会启用归属于对话的后台执行。已有命令记录不会被补填猜测的期限。

## 流式（Streaming）

```yaml
streaming:
  run_event_ttl_seconds: 43200   # 12h——一次 run 的事件可回放多久
  run_stream_block_ms: 5000      # SSE 心跳节奏；必须 < redis socket 超时
  run_stream_max_events: 1000000 # DoS 安全上限（裁剪 = 静默丢失回放）
```

`run_event_ttl_seconds` 同时是一次进行中的 run 能保持活动的上限——超长 agent
run 需调大它。

## 对话上下文压缩

```yaml
compaction:
  enabled: true
  threshold_ratio: 0.7           # 在 context_window * ratio 处压缩
  keep_tail_tokens: 8000         # 逐字保留的近期 token
  max_summary_tokens: null       # null = cubeloop 动态预算
  fallback_context_window: 128000
```

## 对话搜索

对历史对话的混合检索（词法 + 向量）。

```yaml
search:
  enabled: true
  lexical:
    backend: "pgroonga"          # pgroonga | pg_bigm
  embedding:
    enabled: false               # 未开启前为纯词法模式
    base_url: "https://api.openai.com/v1"
    api_key: ""                  # 经 CUBEPLEX_SEARCH__EMBEDDING__API_KEY 提供
    model: "text-embedding-3-small"
    vector_dim: 1024
```

词法搜索开箱即用。向量搜索在你设置 `embedding.enabled: true` 并提供一个
OpenAI 兼容的 `/v1/embeddings` 端点之前保持关闭。`vector_dim` 在迁移时冻结——
之后要改需重建表。

## 文件解析（docling）

```yaml
parsers:
  docling_serve:
    base_url: "http://docling-serve-cpu:5001"
    api_key: ""
    timeout_sync_seconds: 30
    async_threshold_mb: 3
```

`read` 工具通过 docling-serve 实例把 PDF / office 文档转成 markdown。
可选——部署方式见各指南的 docling 章节。

## 附件

```yaml
attachments:
  max_file_bytes: 52428800            # 单文件 50 MiB
  max_per_message: 10
  max_per_conversation_bytes: 524288000  # 500 MiB
  allowed_mime_types: [ image/png, application/pdf, … ]
```

管控上传。`allowed_mime_types` 是允许列表（默认含图片、PDF、office 文档、
文本、压缩包）；`thumbnail` / `view_images` 控制图片如何为模型缩放。

## 邮件与社交登录

```yaml
email:
  backend: "log"          # log | smtp
  from_address: "noreply@cubeplex.local"
  smtp_host: "…"
  smtp_port: 587
  smtp_user: "…"          # 经 env / secrets 提供
  smtp_password: "…"
social_login:
  google:
    enabled: false
    client_id: "…"        # 经 env / secrets 提供
    client_secret: "…"
```

`email.backend: log` 只是把邮件打印到 stdout（开发用）。设为 `smtp` 并填好
凭证（经 env 或 secrets 文件）才能真正发送验证 / 找回密码邮件。Google 登录
在你启用并提供 OAuth 凭证前保持关闭。

## 记忆（Memory）

```yaml
memory:
  short_term_enabled: true
  long_term_enabled: false
```

对话记忆。短期（对话内工作记忆）默认开启；长期（跨对话回忆）默认关闭，需手动
开启。

## MCP 工具

```yaml
mcp:
  outbound_policy: "public_and_allowlist"
  allowed_schemes: ["https"]
  allowed_hosts: []
  allowed_cidrs: []
  progressive_disclosure:
    enabled: "auto"        # auto | on | off
    threshold_pct: 10.0    # 可延迟 schema ≥ 上下文的此百分比时折叠
    min_servers: 2
  icons:
    allow_remote: true     # UI 可渲染远程 https 图标
    fetch_remote: true     # 发现时可外联拉取图标 → data: 缓存
    fetch_timeout_ms: 2500
    max_bytes: 262144      # 每个图标 256 KiB
```

| Key | 默认 | 说明 |
|---|---|---|
| `mcp.progressive_disclosure.enabled` | `auto` | 当可延迟的工具 schema 挤占上下文时折叠它们；`auto` 按下面的阈值判断。 |
| `mcp.progressive_disclosure.threshold_pct` | `10.0` | 可延迟 schema 超过上下文窗口的此比例时折叠。 |
| `mcp.icons.fetch_remote` | `true` | 离线部署把两个图标开关都设 `false`；目录品牌图标仍可从内置资源渲染。 |
| `mcp.outbound_policy` | `public_and_allowlist` | 控制 MCP 连接器触发的后端出站请求。该默认值允许公网目标及显式 allowlist 中的目标；还可选 `public_only`、`allowlist_only`、`disabled`、`unrestricted`。 |
| `mcp.allowed_schemes` | `[https]` | MCP 连接器请求允许的 URL scheme。除非可信部署确有明文 HTTP 需求，否则保持默认值。 |
| `mcp.allowed_hosts` / `mcp.allowed_cidrs` | `[]` | `public_and_allowlist` 或 `allowlist_only` 下可显式放行的内部 MCP 目标。`allowed_cidrs` 接受 IPv4 和 IPv6 CIDR 格式，例如 `10.20.0.0/16`、`10.20.1.4/32`、`fd00:1234::/64`；DNS 名称使用 `allowed_hosts`。 |

连接器本身在 DB 目录里管理，不在这里。

## 技能（Skills）

```yaml
skills:
  cache_root: "skills_cache"            # 本地解压缓存
  preinstalled_dir: "skills/preinstalled"
registry:
  skills_sh:
    github_token: ""     # 可选——把 GitHub API 限额从 60 提到 5000/h
```

`preinstalled_dir` 在启动时播种进全局技能目录。技能发现撞到 GitHub 限额时，
设置 `registry.skills_sh.github_token`（经 env / secrets）。

## 图片生成

```yaml
image_generation:
  enabled: false
  api: "openai-images"
  model: "gpt-image-2"
  api_key: null          # 经 CUBEPLEX_IMAGE_GENERATION__API_KEY
  base_url: null
```

驱动 `generate_image` 工具（受 sandbox 门控）。默认关闭，需启用并提供 `api_key`。

## Tracing

```yaml
tracing:
  enabled: false
  directory: "./cubeloop-traces"
  record_content: false  # true 会捕获完整 prompt/响应/工具 I/O（更大、敏感）
  jsonl:
    enabled: true        # 本地开发 JSONL；Helm/Compose 会设为 false
  otlp:
    endpoint: null       # 如 http://localhost:4318/v1/traces 以外发 span
    headers: null
  tempo:
    query_endpoint: null # 设置后启用 admin trace 查看器
```

JSONL 开启时把每次 run 的 cubeloop span 写到磁盘，并可选外发到 OTLP
collector（Grafana Tempo 等）。Helm / Compose 在内置 Tempo 开启时会填好
`otlp.endpoint` 和 `tempo.query_endpoint`，并把 `jsonl.enabled` 设为
`false`，避免撑满 backend 可写层。`query_endpoint` 为 null 时 admin traces
仍返回 503。`record_content: true` 对调试很有用，但会捕获可能敏感的
prompt/工具数据。

## 日志

```yaml
logging:
  third_party_level: "WARNING"   # 压制吵闹的 botocore/httpcore/… logger
  verbose_modules: []            # 为特定 logger 名重新开启 DEBUG
  access_log: true               # 每个 HTTP 请求一行
```

前面已有反代记录请求时，把 `access_log` 设为 `false`。往 `verbose_modules` 加
部分 logger 名可选择性重开 DEBUG。

关机时，超过 `api.transport_shutdown_timeout_seconds` 仍未结束的 HTTP 请求和
SSE 流会被 Uvicorn 取消。只有异常类型为 `CancelledError`，且取消原因恰好为
`Task cancelled, timeout graceful shutdown exceeded` 时，Uvicorn 的 ASGI 异常
日志才会以 INFO 级别输出，不附带堆栈。其他取消和应用异常保留原来的级别与堆栈。
Uvicorn 的超时摘要（`Cancel N running task(s), timeout graceful shutdown exceeded`）
仍为 ERROR，让强制关闭传输连接的情况保持可见。这只改变日志；取消仍会继续传播，
agent run 的排空流程不变。

## 生命周期

```yaml
lifecycle:
  graceful_drain_timeout_seconds: 3600   # 关机时等待进行中 run 的最大时间
  stale_run_threshold_seconds: 180
```

`graceful_drain_timeout_seconds` 限定后端关机前等待活动 agent run 完成的时长——
请根据最长预期 run 设置。编排器的终止宽限期还必须包含较短的 HTTP 传输关闭时间
和最终资源清理时间。

## Egress 密钥注入监听器

```yaml
egress_exchange:
  auth:
    mode: mtls           # mtls（生产）| dev（共享密钥，仅 dev/test）
  listener:
    enabled: false       # 由 egress bundle 开启
    port: 8443
    certfile: ""
    keyfile: ""
    ca_certs: ""
```

[egress 密钥注入](./kubernetes.md#410-egress-密钥注入可选)功能的后端侧。除非你
部署了 egress bundle（它会帮你设好监听器及其 mTLS 材料），否则保持关闭。

## 下一步

- [Docker Compose 安装指南](./docker-compose.md)
- [Kubernetes 安装指南](./kubernetes.md)
- [LLM Provider 配置](./overview.md#llm-provider-配置)
