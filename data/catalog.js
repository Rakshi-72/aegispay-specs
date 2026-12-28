// Single source of truth for the AegisPay Specifications Portal.
// RULE: Update this file whenever APIs, Kafka topics, MongoDB collections, SDK modules, or deploy config change!
window.AEGISPAY_CATALOG = {
  meta: {
    platform: "AegisPay",
    version: "0.1.0-SNAPSHOT",
    lastUpdated: "2026-12-28",
    javaVersion: "25 LTS (Eclipse Temurin)",
    quarkusVersion: "3.40.2.1 LTS",
    mongoVersion: "8.0 (Replica Set rs0)",
    kafkaVersion: "3.8.0 (KRaft)",
    redisVersion: "7.4",
    reposCount: 7,
    testsPassing: 62,
    note: "All 62 automated tests pass (including PaymentMongoKafkaIT against real mongo:8.0 rs0 and real Quarkus OIDC/JWKS/RBAC checks). Full local stack verified live: 11 Docker containers + 4 Quarkus microservices (%mtls TLS 1.3), Envoy :8443 -> Payment -> gRPC mTLS :9001 -> Risk -> Redis 7.4 Lua -> MongoDB rs0 -> Outbox -> Kafka -> Ledger ($97.00/$3.00) + Notification retry ladder (1m->10m->1h->DLQ). ADR-013 defines external PII Vault (planned)."
  },

  components: {
    "client": {
      id: "client",
      name: "Merchant / Client",
      short: "External Caller",
      category: "external",
      badge: "EXT",
      badgeClass: "b-obs",
      summary: "External merchant backend initiating payments, reading balances, or receiving signed webhook notifications.",
      repo: "External",
      ports: ["Outbound HTTPS :443 -> Envoy :8443"],
      protocols: ["HTTPS (TLS 1.3)", "OAuth 2.1 Bearer JWT", "Idempotency-Key header"],
      responsibilities: [
        "Obtains short-lived RS256 access token (5 min TTL) from Keycloak aegispay realm.",
        "Sends unique Idempotency-Key (8-128 chars) on every mutating payment request.",
        "Verifies X-AegisPay-Signature dual-secret HMAC-SHA256 header with 5-minute replay guard on incoming webhooks."
      ],
      inbound: [],
      outbound: [
        { target: "keycloak", via: "OAuth 2.1 client_credentials token request" },
        { target: "envoy", via: "TLS 1.3 HTTPS /v1/* and /v2/* with Bearer JWT" }
      ],
      security: ["TLS 1.3 enforced at edge", "No tenantId header trusted from client", "HMAC-SHA256 + timestamp replay protection on webhooks"],
      storage: [],
      kafka: { produces: [], consumes: [] },
      configKeys: ["Authorization: Bearer <jwt>", "Idempotency-Key", "X-Correlation-Id"]
    },

    "keycloak": {
      id: "keycloak",
      name: "Keycloak 26 Identity Provider",
      short: "OAuth 2.1 / OIDC",
      category: "security",
      badge: "OIDC",
      badgeClass: "b-sec",
      summary: "Issues RS256 JWT tokens with custom tenant claim (`tid`), audience `aegispay-api`, and RBAC roles.",
      repo: "aegispay-platform-sdk/infra/keycloak/aegispay-realm.json",
      ports: ["HTTP :8180 (container :8080)"],
      protocols: ["OAuth 2.1 / OpenID Connect", "JWKS rotation"],
      responsibilities: [
        "Manages `aegispay` realm imported via `--import-realm` in Docker Compose.",
        "Emits `tid` claim (`merchant-a`, `merchant-b`) via `oidc-hardcoded-claim-mapper`.",
        "Emits `aud=aegispay-api` via `oidc-audience-mapper` and 300s access token lifespan.",
        "Assigns roles: `payment:read`, `payment:write`, `ledger:read`, `risk:admin`."
      ],
      inbound: [
        { from: "client", via: "M2M client_credentials token exchange" },
        { from: "envoy", via: "JWKS fetch (/realms/aegispay/protocol/openid-connect/certs)" }
      ],
      outbound: [],
      security: ["RS256 signing", "5-minute access token TTL", "Dev client secrets must move to Vault/ESO outside local dev"],
      storage: ["Keycloak dev DB (local compose)"],
      kafka: { produces: [], consumes: [] },
      configKeys: ["KC_BOOTSTRAP_ADMIN_USERNAME", "KC_BOOTSTRAP_ADMIN_PASSWORD", "merchant-a-client", "merchant-b-client"]
    },

    "envoy": {
      id: "envoy",
      name: "Envoy API Gateway",
      short: "Edge TLS 1.3 + JWT",
      category: "edge",
      badge: "GW",
      badgeClass: "b-sec",
      summary: "Zero-trust edge gateway terminating TLS 1.3, rate-limiting, validating Keycloak JWTs, canary-splitting `/v1/payments`, and opening upstream mTLS connections.",
      repo: "aegispay-platform-sdk/infra/envoy/envoy.yaml",
      ports: ["TLS 1.3 Edge :8443", "Admin (localhost only) :9901"],
      protocols: ["HTTPS (TLS 1.3)", "Upstream mTLS (TLS 1.3)", "Local token bucket rate limit"],
      responsibilities: [
        "Terminates client TLS 1.3 using `envoy-server.{pem,key}`.",
        "Applies token-bucket local rate limiting (100 max tokens, 50/sec refill) with `Retry-After: 1`.",
        "Validates JWT issuer, audience `aegispay-api`, and JWKS from Keycloak; forwards `Authorization` header for double verification.",
        "Routes `/v1/payments` with weighted canary split (90% primary / 10% canary) and `/v1/ledger` to `ledger-edsa`.",
        "Presents `envoy-client.{pem,key}` and validates internal servers against dual-CA `ca-bundle.pem`."
      ],
      inbound: [{ from: "client", via: "TLS 1.3 + Bearer JWT" }],
      outbound: [
        { target: "keycloak", via: "JWKS cache (300s)" },
        { target: "payment-svc", via: "mTLS TLS 1.3 (:8081)" },
        { target: "ledger-svc", via: "mTLS TLS 1.3 (:8082)" }
      ],
      security: ["Minimum TLSv1.3 downstream & upstream", "Dual-CA truststore (`ca-bundle.pem`)", "No route to `risk-soa-svc` or `notification-eda-svc`"],
      storage: [],
      kafka: { produces: [], consumes: [] },
      configKeys: ["tls_minimum_protocol_version: TLSv1_3", "local_ratelimit (100/50 per 1s)", "weighted_clusters 90/10"]
    },

    "payment-svc": {
      id: "payment-svc",
      name: "aegispay-payment-edsa-svc",
      short: "Payment Orchestrator",
      category: "service",
      badge: "EDSA",
      badgeClass: "b-edsa",
      summary: "Hybrid synchronous REST (`/v1` deprecated + `/v2`) + gRPC risk client + async Kafka Transactional Outbox payment orchestrator backed by MongoDB Replica Set.",
      repo: "D:\\coding\\aegispay-payment-edsa-svc",
      tests: "6/6 unit/OIDC + 1/1 PaymentMongoKafkaIT (real mongo:8.0 rs0)",
      ports: ["HTTP :8081 (mTLS in %mtls)", "gRPC client -> :9001"],
      protocols: ["REST / OpenAPI 3.1 (v1 & v2)", "gRPC / Protobuf client", "Kafka Avro producer"],
      responsibilities: [
        "Executes payment Saga (`Initiated -> Authorized -> Captured -> Voided / RefundRequested / Failed`) in pure Java 25.",
        "Enforces idempotency (`Idempotency-Key` SHA-256 hash check, `422 IDEMPOTENCY_PAYLOAD_MISMATCH`, `409 IDEMPOTENCY_IN_FLIGHT`, `X-Idempotent-Replayed: true`).",
        "Calls `aegispay-risk-soa-svc` over gRPC with `@Timeout(200ms)`, `@CircuitBreaker`, `@Bulkhead(32)`, and `FailurePolicy` fallback (`SOFT_REVIEW` / `FAIL_CLOSED` / `FAIL_OPEN`).",
        "Commits payment doc + `outbox_events` atomically in a single MongoDB snapshot/majority ACID transaction.",
        "Coexists `/v1/payments` (emits RFC 8594 `Deprecation`, `Sunset`, `Link` headers) and `/v2/payments` sharing the exact same `PaymentOrchestrator`."
      ],
      endpoints: [
        "POST /v1/payments (deprecated)", "GET /v1/payments/{paymentId} (deprecated)",
        "POST /v1/payments/{paymentId}/capture (deprecated)", "POST /v1/payments/{paymentId}/refund (deprecated)",
        "POST /v2/payments", "GET /v2/payments/{paymentId}"
      ],
      inbound: [{ from: "envoy", via: "HTTPS mTLS (:8081)" }],
      outbound: [
        { target: "risk-svc", via: "gRPC ScorePayment (200ms deadline, mTLS in %mtls)" },
        { target: "mongo-payments", via: "Replica set ACID TX + TenantScopedCollection" },
        { target: "kafka", via: "Outbox relay -> aegis.payment.events.v1 (Avro)" }
      ],
      security: ["Fail-closed `RequestContextHttpFilter` (JWT `tid` required in prod)", "Cross-tenant GET returns 404 (BOLA guard)", "TLS 1.3 mTLS reload-period 30s (`%mtls`)", "ArchUnit enforced (`domainMustBeFrameworkFree`, `noRawMongoCollection`, `noThreadLocal`)"],
      storage: ["payments_db: payments, idempotency_keys, outbox_events, distributed_locks"],
      kafka: { produces: ["aegis.payment.events.v1 (PaymentEventV1)"], consumes: [] },
      configKeys: ["aegis.sdk.arch=EDSA", "aegis.risk.failure-policy=SOFT_REVIEW (FAIL_CLOSED in PCI/pdt/prd)", "aegis.sdk.deprecation-enabled=true", "quarkus.grpc.clients.risk-scoring.{host,port,tls-configuration-name}"]
    },

    "risk-svc": {
      id: "risk-svc",
      name: "aegispay-risk-soa-svc",
      short: "Risk Scoring Engine",
      category: "service",
      badge: "SOA",
      badgeClass: "b-soa",
      summary: "Pure synchronous SOA fraud-scoring engine (gRPC + REST admin + YAML Rule AST + L1 Caffeine / L2 Redis + Redis Pub/Sub). ZERO Kafka dependency enforced by extension & ArchUnit & K8s NetworkPolicy.",
      repo: "D:\\coding\\aegispay-risk-soa-svc",
      tests: "4/4 passing (test HTTP: 0, gRPC: 19001)",
      ports: ["HTTP Admin :8083", "gRPC Server :9001"],
      protocols: ["gRPC / Protobuf v3 (Mutiny @Blocking)", "REST / OpenAPI 3.1 Admin", "Redis RESP + Pub/Sub + Lua"],
      responsibilities: [
        "Evaluates sealed immutable YAML rule AST (`MaxAmountRule`, `VelocityRule`, `BlockedCountryRule`) with ZERO `eval()` scripting.",
        "Caches tenant rule sets in `TwoTierCache` (L1 Caffeine 1000 entries, soft 30s / hard 5m / negative 15s / ±15% jitter + L2 Redis + single-flight stampede guard).",
        "Publishes & subscribes to Redis Pub/Sub channel `aegis:risk:rules:invalidate` for cross-pod L1 eviction without Kafka.",
        "Executes atomic Redis Lua sliding-window velocity counter (`SLIDING_WINDOW_RATE_LIMIT_LUA`).",
        "Persists tenant rule sets & 30-day TTL `Decimal128` scoring audit docs in `risk_db`."
      ],
      endpoints: ["gRPC aegispay.risk.v1.RiskScoringService/ScorePayment", "GET /v1/risk/rules (ETag)", "PUT /v1/risk/rules"],
      inbound: [{ from: "payment-svc", via: "gRPC :9001 (mTLS in %mtls)" }],
      outbound: [
        { target: "redis", via: "L2 cache, Lua velocity script, Pub/Sub invalidation" },
        { target: "mongo-risk", via: "TenantScopedDatabase (rules + 30d TTL audit)" }
      ],
      security: ["Zero Kafka enforced at build-time (`AegisSdkProcessor`), ArchUnit (`soaServiceMustNotUseKafka`), and K8s NetworkPolicy", "Fail-closed JWT `tid` extraction", "mTLS `client-auth: required` on HTTP & gRPC in `%mtls`"],
      storage: ["risk_db: risk_rule_sets, risk_scoring_audit (30d TTL), distributed_locks"],
      kafka: { produces: [], consumes: [] },
      configKeys: ["aegis.sdk.arch=SOA", "quarkus.grpc.server.port=9001", "aegis.risk.redis.enabled=true", "risk-rules/default-rules.yaml"]
    },

    "ledger-svc": {
      id: "ledger-svc",
      name: "aegispay-ledger-edsa-svc",
      short: "Double-Entry Ledger",
      category: "service",
      badge: "EDSA",
      badgeClass: "b-edsa",
      summary: "Immutable double-entry accounting engine consuming `aegis.payment.events.v1` with Inbox deduplication (`E11000`), sorted account locking, `Decimal128` precision, optimistic versioning, and ETag/keyset-paginated REST reads.",
      repo: "D:\\coding\\aegispay-ledger-edsa-svc",
      tests: "4/4 passing (concurrent test-port: 0)",
      ports: ["HTTP :8082 (mTLS in %mtls)"],
      protocols: ["Kafka Avro consumer & producer", "REST / OpenAPI 3.1 (ETag + keyset cursor)"],
      responsibilities: [
        "Consumes payment events (`aegis.payment.events.v1`) and guards at-least-once delivery via `InboxDeduplicator` (`E11000` unique `{consumerName, eventId}`).",
        "Posts immutable balanced `journal_entries` with embedded `lines[]` (`Decimal128`, sum of debits == credits).",
        "Updates `accounts` balances in ascending lexical account-ID order (`TreeMap`) with optimistic `version` check to eliminate deadlocks & lost updates.",
        "Runs distributed-lock reconciliation job verifying total system balance invariant (0 drift).",
        "Serves account balance (`ETag` / `304 Not Modified`) and keyset cursor paginated entries (no `.skip()`)."
      ],
      endpoints: ["GET /v1/ledger/accounts/{accountId}/balance", "GET /v1/ledger/accounts/{accountId}/entries?cursor=&limit="],
      inbound: [
        { from: "envoy", via: "HTTPS mTLS (:8082)" },
        { from: "kafka", via: "aegis.payment.events.v1 (manual ack after TX)" }
      ],
      outbound: [
        { target: "mongo-ledger", via: "Replica set ACID TX + TenantScopedCollection" },
        { target: "kafka", via: "Outbox relay -> aegis.ledger.events.v1 (Avro)" }
      ],
      security: ["Fail-closed JWT `tid` extraction", "Tenant-isolated balances & entries", "TLS 1.3 mTLS reload-period 30s (`%mtls`)", "Never uses double/float for money"],
      storage: ["ledger_db: journal_entries, accounts, inbox_events, outbox_events, distributed_locks"],
      kafka: { produces: ["aegis.ledger.events.v1 (LedgerEventV1)"], consumes: ["aegis.payment.events.v1 (PaymentEventV1)"] },
      configKeys: ["aegis.sdk.arch=EDSA", "aegis.ledger.fee-bps=300", "enable.auto.commit=false"]
    },

    "notification-svc": {
      id: "notification-svc",
      name: "aegispay-notification-eda-svc",
      short: "Webhook Delivery Engine",
      category: "service",
      badge: "EDA",
      badgeClass: "b-eda",
      summary: "Pure event-driven webhook engine consuming Kafka domain events and a pure-EDA replay command topic. ZERO inbound business HTTP endpoints (enforced by ArchUnit & K8s NetworkPolicy).",
      repo: "D:\\coding\\aegispay-notification-eda-svc",
      tests: "3/3 passing (concurrent test-port: 0)",
      ports: ["Health/metrics probes only :8084"],
      protocols: ["Kafka Avro consumer & producer", "Outbound HTTPS (+ optional mTLS `webhook-outbound`)"],
      responsibilities: [
        "Consumes `aegis.payment.events.v1` (upcasts v1 -> `PaymentEventV2` in memory) and `aegis.ledger.events.v1`.",
        "Deduplicates via `InboxDeduplicator.tryClaim` and renders JSON-escaped YAML templates (`default-templates.yaml`).",
        "Runs `SsrfGuard.validateOutboundUrl` BEFORE signing or opening any socket; SSRF violations go straight to DLQ.",
        "Signs payloads with dual-secret `WebhookSignature` (`X-AegisPay-Signature: t=...,v1=active,v1=prev`).",
        "Routes retryable failures across non-blocking delayed topics `1m -> 10m -> 1h -> DLQ` and replays DLQ items solely via Kafka command topic `aegis.webhook.replay.cmd.v1`."
      ],
      endpoints: ["/q/health/live", "/q/health/ready", "/q/health/started (NO business HTTP APIs!)"],
      inbound: [{ from: "kafka", via: "payment, ledger, retry 1m/10m/1h, and replay.cmd.v1 topics" }],
      outbound: [
        { target: "kafka", via: "retry 1m/10m/1h + dlq topics" },
        { target: "mongo-webhooks", via: "inbox_events + webhook_deliveries (90d TTL)" },
        { target: "webhook-sink", via: "Signed HTTPS POST (+ optional mTLS `webhook-outbound`)" }
      ],
      security: ["Env-backed secrets (`AEGIS_WEBHOOK_ACTIVE_SECRET` / `PREVIOUS_SECRET`)", "Token-only webhooks per ADR-013 (never detokenizes or persists raw PII)", "SSRF blocks loopback, RFC1918, `169.254.0.0/16`, CGNAT, ULA, IPv4-mapped IPv6", "ArchUnit `edaServiceMustNotExposeHttpEndpoints`", "K8s NetworkPolicy blocks Envoy ingress & private/metadata egress"],
      storage: ["webhooks_db: inbox_events, webhook_deliveries (90d TTL), distributed_locks"],
      kafka: {
        produces: ["aegis.webhook.retry.1m.v1", "aegis.webhook.retry.10m.v1", "aegis.webhook.retry.1h.v1", "aegis.webhook.dlq.v1"],
        consumes: ["aegis.payment.events.v1", "aegis.ledger.events.v1", "aegis.webhook.retry.1m.v1", "aegis.webhook.retry.10m.v1", "aegis.webhook.retry.1h.v1", "aegis.webhook.replay.cmd.v1"]
      },
      configKeys: ["aegis.sdk.arch=EDA", "AEGIS_WEBHOOK_ACTIVE_SECRET", "AEGIS_WEBHOOK_PREVIOUS_SECRET", "AEGIS_WEBHOOK_DEFAULT_TARGET_URL"]
    },

    "webhook-sink": {
      id: "webhook-sink",
      name: "Merchant Webhook Endpoint",
      short: "External HTTPS Sink",
      category: "external",
      badge: "EXT",
      badgeClass: "b-obs",
      summary: "External public HTTPS URL operated by a merchant to receive signed payment and ledger event notifications.",
      repo: "External",
      ports: ["HTTPS :443 only (public IPs only)"],
      protocols: ["HTTPS POST", "Optional mutual TLS", "X-AegisPay-Signature HMAC-SHA256"],
      responsibilities: [
        "Verifies `t=<epochSec>,v1=<hex>` against active/previous shared secret within 5-minute replay window.",
        "Returns 2xx quickly to acknowledge receipt; 408/429/5xx trigger delayed Kafka retry topics."
      ],
      inbound: [{ from: "notification-svc", via: "Signed HTTPS POST" }],
      outbound: [],
      security: ["Public HTTPS enforced by `SsrfGuard` and K8s egress `NetworkPolicy` `ipBlock.except`"],
      storage: [],
      kafka: { produces: [], consumes: [] },
      configKeys: ["X-AegisPay-Signature", "X-Correlation-Id"]
    },

    "mongo-payments": {
      id: "mongo-payments", name: "MongoDB: payments_db", short: "payments_db", category: "data", badge: "MONGO", badgeClass: "b-data",
      summary: "Isolated MongoDB 8.0 Replica Set database owned exclusively by `aegispay-payment-edsa-svc`.",
      repo: "aegispay-payment-edsa-svc/.../PaymentMongoAdapter.java",
      ports: ["TCP :27017 (Replica Set rs0)"],
      protocols: ["MongoDB Wire Protocol", "SNAPSHOT read / MAJORITY write TX"],
      responsibilities: ["Stores `payments` (`$jsonSchema` MODERATE, `Decimal128` amount), TTL `idempotency_keys`, transactional `outbox_events`, and `distributed_locks`."],
      inbound: [{ from: "payment-svc", via: "TenantScopedDatabase + MoneyCodec" }], outbound: [],
      security: ["DB-per-service isolation", "Compound indexes prefixed by `tenantId`", "No raw `MongoCollection` outside SDK"],
      storage: ["payments", "idempotency_keys (TTL expiresAt)", "outbox_events", "distributed_locks"],
      kafka: { produces: [], consumes: [] }, configKeys: ["quarkus.mongodb.database=payments_db"]
    },

    "mongo-risk": {
      id: "mongo-risk", name: "MongoDB: risk_db", short: "risk_db", category: "data", badge: "MONGO", badgeClass: "b-data",
      summary: "Isolated MongoDB 8.0 database owned exclusively by `aegispay-risk-soa-svc`.",
      repo: "aegispay-risk-soa-svc/.../RiskMongoAdapter.java",
      ports: ["TCP :27017"], protocols: ["MongoDB Wire Protocol"],
      responsibilities: ["Stores tenant-specific declarative rule sets (`risk_rule_sets`) and 30-day TTL scoring audit records (`risk_scoring_audit`)."],
      inbound: [{ from: "risk-svc", via: "TenantScopedDatabase" }], outbound: [],
      security: ["Unique index `{tenantId, ruleSetKey}`", "Decimal128 audit amounts", "30-day TTL auto-purge"],
      storage: ["risk_rule_sets", "risk_scoring_audit (30d TTL)", "distributed_locks"],
      kafka: { produces: [], consumes: [] }, configKeys: ["quarkus.mongodb.database=risk_db"]
    },

    "mongo-ledger": {
      id: "mongo-ledger", name: "MongoDB: ledger_db", short: "ledger_db", category: "data", badge: "MONGO", badgeClass: "b-data",
      summary: "Isolated MongoDB 8.0 Replica Set database owned exclusively by `aegispay-ledger-edsa-svc`.",
      repo: "aegispay-ledger-edsa-svc/.../LedgerMongoAdapter.java",
      ports: ["TCP :27017 (Replica Set rs0)"], protocols: ["MongoDB Wire Protocol", "SNAPSHOT read / MAJORITY write TX"],
      responsibilities: ["Stores immutable `journal_entries` (embedded balanced `lines[]`), versioned `accounts`, `inbox_events` (`E11000`), `outbox_events`, and `distributed_locks`."],
      inbound: [{ from: "ledger-svc", via: "TenantScopedDatabase + MoneyCodec" }], outbound: [],
      security: ["`$jsonSchema` requires >= 2 lines per entry", "Unique `{consumerName, eventId}` inbox guard", "Optimistic `version` lock"],
      storage: ["journal_entries", "accounts", "inbox_events", "outbox_events", "distributed_locks"],
      kafka: { produces: [], consumes: [] }, configKeys: ["quarkus.mongodb.database=ledger_db"]
    },

    "mongo-webhooks": {
      id: "mongo-webhooks", name: "MongoDB: webhooks_db", short: "webhooks_db", category: "data", badge: "MONGO", badgeClass: "b-data",
      summary: "Isolated MongoDB 8.0 database owned exclusively by `aegispay-notification-eda-svc`.",
      repo: "aegispay-notification-eda-svc/.../NotificationMongoAdapter.java",
      ports: ["TCP :27017"], protocols: ["MongoDB Wire Protocol"],
      responsibilities: ["Stores `inbox_events` for deduplication and `webhook_deliveries` (90-day TTL) enabling pure-EDA DLQ replay lookup."],
      inbound: [{ from: "notification-svc", via: "TenantScopedDatabase + InboxDeduplicator" }], outbound: [],
      security: ["Unique `{tenantId, deliveryId}`", "Unique `{consumerName, eventId}`", "90-day TTL expiry"],
      storage: ["inbox_events", "webhook_deliveries (90d TTL)", "distributed_locks"],
      kafka: { produces: [], consumes: [] }, configKeys: ["quarkus.mongodb.database=webhooks_db"]
    },

    "redis": {
      id: "redis", name: "Redis 7.4", short: "L2 Cache + Pub/Sub", category: "data", badge: "REDIS", badgeClass: "b-data",
      summary: "Provides L2 distributed rule caching, atomic Lua sliding-window velocity counters, and Pub/Sub L1 invalidation for `risk-soa-svc` (keeping it Kafka-free).",
      repo: "aegispay-platform-sdk/infra/docker-compose.yml",
      ports: ["TCP :6379"], protocols: ["RESP3", "Redis Lua", "Redis Pub/Sub"],
      responsibilities: ["Stores `t:{tenantId}:risk-rules:v1:active` with jittered TTL.", "Executes `SLIDING_WINDOW_RATE_LIMIT_LUA` atomically.", "Broadcasts rule evictions on `aegis:risk:rules:invalidate`."],
      inbound: [{ from: "risk-svc", via: "Quarkus RedisDataSource" }], outbound: [],
      security: ["Tenant-prefixed cache keys prevent cross-tenant collisions", "Graceful degradation to L1 Caffeine + MongoDB if unavailable"],
      storage: ["AOF persistence enabled in local Compose"],
      kafka: { produces: [], consumes: [] }, configKeys: ["quarkus.redis.hosts=redis://localhost:6379"]
    },

    "kafka": {
      id: "kafka", name: "Apache Kafka 3.8 KRaft + Apicurio", short: "Event Backbone", category: "messaging", badge: "KAFKA", badgeClass: "b-eda",
      summary: "ZooKeeper-less KRaft broker + Apicurio Registry 3 (`kafkasql`) carrying Avro domain events, delayed webhook retries, DLQ, and replay commands.",
      repo: "aegispay-platform-sdk/platform-contracts/asyncapi/events-v1.yaml",
      ports: ["Kafka Outer :9092", "Kafka Inner :9093", "Apicurio Registry :8085"],
      protocols: ["Kafka Binary (KRaft)", "Avro 1.12.2", "Apicurio BACKWARD_TRANSITIVE"],
      responsibilities: [
        "Decouples `payment-edsa-svc`, `ledger-edsa-svc`, and `notification-eda-svc`.",
        "Preserves per-entity order via key `tenantId:paymentId` / `tenantId:accountId`.",
        "Completely isolated from `aegispay-risk-soa-svc` (pure `soa`)."
      ],
      inbound: [
        { from: "payment-svc", via: "aegis.payment.events.v1 (acks=all, idempotence=true)" },
        { from: "ledger-svc", via: "aegis.ledger.events.v1" },
        { from: "notification-svc", via: "retry 1m/10m/1h + dlq" }
      ],
      outbound: [
        { target: "ledger-svc", via: "aegis.payment.events.v1 (manual ack)" },
        { target: "notification-svc", via: "payment, ledger, retry, replay.cmd.v1" }
      ],
      security: ["Avro `ClassSecurityValidator` restricts deserialization to `com.aegispay.contract.events.*`"],
      storage: ["7 Kafka topics + Apicurio kafkasql topic"],
      kafka: { produces: [], consumes: [] },
      configKeys: ["acks=all", "enable.idempotence=true", "enable.auto.commit=false"]
    },

    "otel": {
      id: "otel", name: "OTel Collector & Observability Plane", short: "Traces/Logs/Metrics", category: "obs", badge: "OBS", badgeClass: "b-obs",
      summary: "OpenTelemetry Collector routing OTLP signals to Tempo (traces), Loki (JSON logs), Prometheus (metrics + 6 alerts), Grafana (overview dashboard), or optional Splunk HEC.",
      repo: "aegispay-platform-sdk/infra/observability/",
      ports: ["OTLP gRPC :4317", "OTLP HTTP :4318", "Prometheus :9090", "Loki :3100", "Tempo :3200", "Grafana :3000", "Splunk HEC (optional) :8088"],
      protocols: ["OTLP gRPC/HTTP", "Prometheus scrape", "Loki push", "Splunk HEC"],
      responsibilities: [
        "Aggregates distributed W3C traces, JSON logs with MDC correlation/tenant tags, and RED/Kafka/Ledger metrics.",
        "Evaluates 6 SRE alert rules (`AegisLedgerReconciliationDrift`, `AegisPaymentHighErrorRate`, `AegisKafkaConsumerLagHigh`, etc.).",
        "Supports drop-in `--profile splunk` exporter via `otel-collector-splunk.yaml`."
      ],
      inbound: [{ from: "payment-svc", via: "OTLP" }, { from: "risk-svc", via: "OTLP" }, { from: "ledger-svc", via: "OTLP" }, { from: "notification-svc", via: "OTLP" }],
      outbound: [],
      security: ["PII scrubbed via `SensitiveDataMasker` & `@Masked` before logs leave services"],
      storage: ["Prometheus, Loki, Tempo, optional Splunk volume"],
      kafka: { produces: [], consumes: [] },
      configKeys: ["alerts.yml", "grafana-provisioning/dashboards/aegispay-overview.json", "otel-collector-splunk.yaml"]
    },

    "pii-vault-svc": {
      id: "pii-vault-svc",
      name: "aegispay-pii-vault-soa-svc (Planned — ADR-013)",
      short: "External PII Bank / Vault",
      category: "security",
      badge: "PLANNED · SOA",
      badgeClass: "b-sec",
      summary: "Planned isolated tokenization vault implementing `PiiVaultPort` from `aegispay-sdk-security`. Stores all raw customer PII outside core DBs/Kafka/Redis using AES-256-GCM envelope encryption, KMS KEK wrapping, tenant-scoped HMAC blind indexes, and GDPR crypto-shredding.",
      repo: "Planned: D:\\coding\\aegispay-pii-vault-soa-svc (not yet scaffolded)",
      tests: "SDK primitives verified (PiiVaultSdkTest: 3/3 passing)",
      ports: ["Planned isolated namespace: `aegispay-pii-zone` (TLS 1.3 mTLS only)"],
      protocols: ["REST / mTLS (planned)", "KMS / HashiCorp Vault KeyWrapper SPI"],
      responsibilities: [
        "Issues opaque surrogate tokens (`pii_tok_<uuidv7>`) so core services store tokens in existing `customerId` fields with zero v1 breaking changes.",
        "Encrypts every PII field with a unique 256-bit DEK (`AES/GCM/NoPadding`, AAD `{tenantId}:{token}:{fieldName}`) wrapped via pluggable `KeyWrapper`.",
        "Supports zero-rewriting KEK rotation (`reWrapDataKey`) and GDPR right-to-erasure via DEK deletion (crypto-shredding).",
        "Computes tenant- & field-scoped `HMAC-SHA256` blind indexes for exact-match deduplication and Risk velocity keys without plaintext.",
        "Separates `pii:tokenize` from `pii:detokenize` (denied by default) and audits every detokenize with caller, purpose, and correlation ID (never PII values)."
      ],
      endpoints: ["Planned: POST /v1/pii/tokenize", "Planned: POST /v1/pii/detokenize (purpose required)", "Planned: DELETE /v1/pii/{token} (crypto-shred)"],
      inbound: [{ from: "envoy", via: "Planned mTLS edge tokenize route" }],
      outbound: [{ target: "pii-vault-db", via: "Planned isolated DB (zero Kafka, zero Redis)" }],
      security: ["`aegis.sdk.arch=SOA` forbids Kafka on classpath", "Zero Redis caching of raw PII", "Token-only webhooks (`notification-eda-svc` never detokenizes)", "Separate K8s namespace + strict default-deny NetworkPolicy"],
      storage: ["Planned pii_vault_db: pii_records, wrapped_deks, pii_access_audit"],
      kafka: { produces: [], consumes: [] },
      configKeys: ["ADR-013", "PiiVaultPort", "PiiToken", "BlindIndexService", "EnvelopeEncryptor", "KeyWrapper"]
    },

    "pii-vault-db": {
      id: "pii-vault-db",
      name: "pii_vault_db (Planned — ADR-013)",
      short: "Encrypted PII Vault DB",
      category: "data",
      badge: "PLANNED · DB",
      badgeClass: "b-data",
      summary: "Planned isolated MongoDB database inside `aegispay-pii-zone`. Stores only AES-256-GCM ciphertext, KMS-wrapped DEKs, tenant-scoped HMAC blind indexes, and non-PII access audit records — never plaintext customer info.",
      repo: "Planned: aegispay-pii-vault-soa-svc",
      ports: ["Isolated cluster / namespace only"],
      protocols: ["TLS MongoDB wire protocol (isolated SA)"],
      responsibilities: [
        "Stores `pii_records` (ciphertext + IV + AAD metadata + blind index).",
        "Stores `wrapped_deks` (KMS-wrapped per-subject DEKs; deleted for GDPR crypto-shredding).",
        "Stores `pii_access_audit` (caller, principal, tenant, token, purpose, correlationId — zero plaintext PII)."
      ],
      inbound: [{ from: "pii-vault-svc", via: "Isolated mTLS MongoDB driver" }],
      outbound: [],
      security: ["Never reachable from payment, ledger, risk, or notification services", "Zero plaintext customer fields persisted", "Crypto-shredding via wrapped DEK deletion"],
      storage: ["pii_records", "wrapped_deks", "pii_access_audit"],
      kafka: { produces: [], consumes: [] },
      configKeys: ["ADR-013", "aegispay-pii-zone"]
    }
  },

  apis: [
    { protocol: "REST", method: "POST", path: "/v1/payments", umlId: "op-01", service: "aegispay-payment-edsa-svc", contract: "payment-v1.yaml", deprecated: true, auth: "OIDC JWT tid + role payment:write", notes: "Idempotent create + authorize. Calls risk gRPC, commits payment + outbox atomically. Emits RFC 8594 Deprecation, Sunset, Link -> /v2/payments." },
    { protocol: "REST", method: "GET", path: "/v1/payments/{paymentId}", umlId: "op-04", service: "aegispay-payment-edsa-svc", contract: "payment-v1.yaml", deprecated: true, auth: "OIDC JWT tid + role payment:read (404 cross-tenant)", notes: "Tenant-scoped lookup; cross-tenant IDs return 404 to prevent BOLA enumeration." },
    { protocol: "REST", method: "POST", path: "/v1/payments/{paymentId}/capture", umlId: "op-02", service: "aegispay-payment-edsa-svc", contract: "payment-v1.yaml", deprecated: true, auth: "OIDC JWT tid + role payment:write + Idempotency-Key", notes: "Full or partial capture; emits CAPTURED outbox event." },
    { protocol: "REST", method: "POST", path: "/v1/payments/{paymentId}/refund", umlId: "op-03", service: "aegispay-payment-edsa-svc", contract: "payment-v1.yaml", deprecated: true, auth: "OIDC JWT tid + role payment:write + Idempotency-Key", notes: "Returns 202 Accepted; emits REFUND_REQUESTED outbox event." },
    { protocol: "REST", method: "POST", path: "/v2/payments", umlId: "op-01", service: "aegispay-payment-edsa-svc", contract: "payment-v2.yaml", deprecated: false, auth: "OIDC JWT tid + role payment:write + Idempotency-Key", notes: "Successor contract with merchantOrderId, riskDecision, clientMetadata, schemaVersion: 2. Reuses same PaymentOrchestrator; omits Deprecation header." },
    { protocol: "REST", method: "GET", path: "/v2/payments/{paymentId}", umlId: "op-04", service: "aegispay-payment-edsa-svc", contract: "payment-v2.yaml", deprecated: false, auth: "OIDC JWT tid + role payment:read (404 cross-tenant)", notes: "Returns v2 representation with riskDecision & schemaVersion: 2." },
    { protocol: "REST", method: "GET", path: "/v1/ledger/accounts/{accountId}/balance", umlId: "op-05", service: "aegispay-ledger-edsa-svc", contract: "ledger-v1.yaml", deprecated: false, auth: "OIDC JWT tid + role ledger:read", notes: "Exact Decimal128 balance with HTTP ETag / If-None-Match (200 / 304)." },
    { protocol: "REST", method: "GET", path: "/v1/ledger/accounts/{accountId}/entries", umlId: "op-05", service: "aegispay-ledger-edsa-svc", contract: "ledger-v1.yaml", deprecated: false, auth: "OIDC JWT tid + role ledger:read", notes: "Keyset cursor pagination (`cursor`, `limit` 1..100). Never uses .skip()." },
    { protocol: "REST", method: "GET", path: "/v1/risk/rules", umlId: "op-06", service: "aegispay-risk-soa-svc", contract: "risk-admin-v1.yaml", deprecated: false, auth: "OIDC JWT tid + role risk:admin", notes: "Returns active declarative YAML/Mongo rule set with ETag." },
    { protocol: "REST", method: "PUT", path: "/v1/risk/rules", umlId: "op-06", service: "aegispay-risk-soa-svc", contract: "risk-admin-v1.yaml", deprecated: false, auth: "OIDC JWT tid + role risk:admin", notes: "Validates sealed Rule AST, persists to risk_db, updates L1/L2 cache, publishes Redis Pub/Sub invalidation." },
    { protocol: "gRPC", method: "RPC", path: "aegispay.risk.v1.RiskScoringService/ScorePayment", umlId: "op-06", service: "aegispay-risk-soa-svc", contract: "risk_scoring_v1.proto", deprecated: false, auth: "mTLS in %mtls (port 9001)", notes: "Mutiny @Blocking RPC. Returns RiskDecision (ALLOW/REVIEW/BLOCK), score (0-100), ruleSetVersion, triggeredRuleIds[]. Uses DecimalMoney strings." }
  ],

  kafkaTopics: [
    { topic: "aegis.payment.events.v1", umlId: "op-07", producer: "aegispay-payment-edsa-svc (Outbox)", consumers: "ledger-edsa-svc, notification-eda-svc", key: "tenantId:paymentId", schema: "PaymentEventV1 (Avro; upcast to V2 on consume)", notes: "Types: AUTHORIZED, CAPTURED, VOIDED, REFUND_REQUESTED, FAILED. acks=all, enable.idempotence=true." },
    { topic: "aegis.ledger.events.v1", umlId: "op-08", producer: "aegispay-ledger-edsa-svc (Outbox)", consumers: "notification-eda-svc", key: "tenantId:accountId", schema: "LedgerEventV1 (Avro)", notes: "Types: ENTRY_POSTED, RECONCILIATION_MISMATCH." },
    { topic: "aegis.webhook.retry.1m.v1", umlId: "op-08", producer: "aegispay-notification-eda-svc", consumers: "aegispay-notification-eda-svc", key: "tenantId:deliveryId", schema: "WebhookDeliveryV1 (Avro)", notes: "First backoff rung after attempt 1 retryable failure (408/429/5xx/IO)." },
    { topic: "aegis.webhook.retry.10m.v1", umlId: "op-08", producer: "aegispay-notification-eda-svc", consumers: "aegispay-notification-eda-svc", key: "tenantId:deliveryId", schema: "WebhookDeliveryV1 (Avro)", notes: "Second backoff rung after attempt 2 retryable failure." },
    { topic: "aegis.webhook.retry.1h.v1", umlId: "op-08", producer: "aegispay-notification-eda-svc", consumers: "aegispay-notification-eda-svc", key: "tenantId:deliveryId", schema: "WebhookDeliveryV1 (Avro)", notes: "Final backoff rung after attempt 3 retryable failure." },
    { topic: "aegis.webhook.dlq.v1", umlId: "op-08", producer: "aegispay-notification-eda-svc", consumers: "Ops / Audit tooling", key: "tenantId:deliveryId", schema: "WebhookDeliveryV1 (Avro)", notes: "Receives exhausted deliveries (attempt 4), PermanentFailure (4xx), and SSRF violations (immediately, zero retries)." },
    { topic: "aegis.webhook.replay.cmd.v1", umlId: "op-08", producer: "Operator CLI / Admin job", consumers: "aegispay-notification-eda-svc", key: "tenantId:deliveryId", schema: "WebhookReplayCommandV1 (Avro)", notes: "Pure-EDA replay command topic — recovers DLQ entries without exposing HTTP endpoints." }
  ],

  avroSchemas: [
    { name: "PaymentEventV1", pkg: "com.aegispay.contract.events.v1", file: "schemas/avro/PaymentEventV1.avsc", fields: "eventId, eventType (enum), schemaVersion=1, occurredAtEpochMs, tenantId, correlationId, paymentId, customerId, amountDecimal, currency, riskScore?, reason?" },
    { name: "PaymentEventV2", pkg: "com.aegispay.contract.events.v2", file: "schemas/avro/PaymentEventV2.avsc", fields: "Adds optional riskDecision? (default null) and merchantOrderId? (default null); schemaVersion=2. Upcast in memory via PaymentEventV1ToV2Upcaster." },
    { name: "LedgerEventV1", pkg: "com.aegispay.contract.events.v1", file: "schemas/avro/LedgerEventV1.avsc", fields: "eventId, eventType (ENTRY_POSTED|RECONCILIATION_MISMATCH), schemaVersion=1, occurredAtEpochMs, tenantId, correlationId, entryId, paymentId, amountDecimal, currency, driftDecimal?" },
    { name: "WebhookDeliveryV1", pkg: "com.aegispay.contract.events.v1", file: "schemas/avro/WebhookDeliveryV1.avsc", fields: "deliveryId, schemaVersion=1, tenantId, correlationId, sourceEventId, sourceEventType, targetUrl, payloadJson, attempt=1, nextAttemptAtEpochMs=0, lastError?" },
    { name: "WebhookReplayCommandV1", pkg: "com.aegispay.contract.events.v1", file: "schemas/avro/WebhookReplayCommandV1.avsc", fields: "commandId, schemaVersion=1, tenantId, correlationId, deliveryId, requestedBy, requestedAtEpochMs" }
  ],

  databases: [
    {
      db: "payments_db", service: "aegispay-payment-edsa-svc", tx: "SNAPSHOT / MAJORITY ACID TX + MongoRetryExecutor(3)",
      collections: [
        { name: "payments", indexes: "{ tenantId: 1, _id: 1 }", ttl: "None", validation: "$jsonSchema MODERATE (amount.amount=decimal, schemaVersion>=1)", notes: "Stores Money as Decimal128 + currency via MoneyCodec. PaymentV1ToV2DocumentUpcaster upgrades v1 referenceId -> v2 merchantOrderId." },
        { name: "idempotency_keys", indexes: "UNIQUE { tenantId: 1, idempotencyKey: 1 }, { expiresAt: 1 }", ttl: "0s after expiresAt (24h)", validation: "App-enforced state machine (IN_FLIGHT -> COMPLETED)", notes: "Stores SHA-256 requestHash, statusCode, bodyJson." },
        { name: "outbox_events", indexes: "{ status: 1, nextAttemptAt: 1 }", ttl: "None", validation: "Managed by OutboxStore", notes: "Claimed atomically via findOneAndUpdate lease (PENDING -> LEASED -> SENT/DEAD)." },
        { name: "distributed_locks", indexes: "_id (lockName)", ttl: "Lease check in query", validation: "Managed by MongoMigrationRunner", notes: "Coordinates schema migrations across replicas." }
      ]
    },
    {
      db: "ledger_db", service: "aegispay-ledger-edsa-svc", tx: "SNAPSHOT / MAJORITY ACID TX + MongoRetryExecutor(4)",
      collections: [
        { name: "journal_entries", indexes: "{ tenantId: 1, 'lines.accountId': 1, postedAt: -1, _id: -1 }", ttl: "None (immutable)", validation: "$jsonSchema MODERATE (lines minItems: 2, schemaVersion>=1)", notes: "Embedded balanced DEBIT/CREDIT lines guarantee atomic double-entry." },
        { name: "accounts", indexes: "UNIQUE { tenantId: 1, accountId: 1 }", ttl: "None", validation: "Optimistic lock filter { _id, version }", notes: "Updated in sorted lexical accountId order to prevent deadlocks." },
        { name: "inbox_events", indexes: "UNIQUE { consumerName: 1, eventId: 1 }", ttl: "None", validation: "E11000 duplicate guard", notes: "Converts Kafka at-least-once delivery into effectively-once posting." },
        { name: "outbox_events", indexes: "{ status: 1, nextAttemptAt: 1 }", ttl: "None", validation: "Managed by OutboxStore", notes: "Publishes LedgerEventV1 to aegis.ledger.events.v1." },
        { name: "distributed_locks", indexes: "_id (lockName)", ttl: "Lease check in query", validation: "MongoDistributedLock", notes: "Guards LedgerReconciliationJob & migrations." }
      ]
    },
    {
      db: "risk_db", service: "aegispay-risk-soa-svc", tx: "Single-doc atomic upsert (no multi-doc TX needed)",
      collections: [
        { name: "risk_rule_sets", indexes: "UNIQUE { tenantId: 1, ruleSetKey: 1 }", ttl: "None", validation: "$jsonSchema MODERATE (version=int, rules=array)", notes: "Stores per-tenant declarative rule AST overrides." },
        { name: "risk_scoring_audit", indexes: "{ tenantId: 1, paymentId: 1 }, { createdAt: 1 }", ttl: "30 days", validation: "$jsonSchema MODERATE (amountDecimal=decimal)", notes: "Best-effort scoring audit trail auto-purged via Mongo TTL." },
        { name: "distributed_locks", indexes: "_id (lockName)", ttl: "Lease check in query", validation: "MongoMigrationRunner", notes: "Guards startup migrations." }
      ]
    },
    {
      db: "webhooks_db", service: "aegispay-notification-eda-svc", tx: "Single-doc atomic upsert + Inbox E11000",
      collections: [
        { name: "inbox_events", indexes: "UNIQUE { consumerName: 1, eventId: 1 }", ttl: "None", validation: "$jsonSchema MODERATE", notes: "Prevents duplicate outbound merchant webhooks." },
        { name: "webhook_deliveries", indexes: "UNIQUE { tenantId: 1, deliveryId: 1 }, { createdAt: 1 }", ttl: "90 days", validation: "$jsonSchema MODERATE", notes: "Stores DLQ payload/targetUrl so Kafka replay command can recover it. Token-only per ADR-013 (no raw PII)." },
        { name: "distributed_locks", indexes: "_id (lockName)", ttl: "Lease check in query", validation: "MongoMigrationRunner", notes: "Guards startup migrations." }
      ]
    },
    {
      db: "pii_vault_db (Planned — ADR-013)", service: "aegispay-pii-vault-soa-svc (planned)", tx: "Isolated aegispay-pii-zone namespace; zero Kafka, zero Redis",
      collections: [
        { name: "pii_records", indexes: "UNIQUE { tenantId: 1, token: 1 }, UNIQUE { tenantId: 1, fieldName: 1, blindIndex: 1 }", ttl: "None (crypto-shredded)", validation: "Ciphertext + IV + AAD metadata only", notes: "Never stores plaintext customer data; stores AES-256-GCM ciphertext and tenant-scoped HMAC-SHA256 blind index." },
        { name: "wrapped_deks", indexes: "UNIQUE { tenantId: 1, token: 1 }", ttl: "Deleted on GDPR erasure", validation: "KMS-wrapped DEK bytes + keyId", notes: "Deleting a record's wrapped DEK permanently shreds all linked ciphertext including immutable backups." },
        { name: "pii_access_audit", indexes: "{ tenantId: 1, token: 1, occurredAt: -1 }", ttl: "Immutable retention policy", validation: "No plaintext PII allowed", notes: "Logs caller, principalId, tenantId, token, purpose, and correlationId for every detokenize call." }
      ]
    }
  ],

  sdkModules: [
    { name: "aegispay-sdk-core", tests: "7/7", desc: "Pure Java 25: Money, TenantId, RequestContext, ProblemDetail (RFC 9457), sealed Result, UUIDv7 IdGenerator." },
    { name: "aegispay-sdk-context", tests: "2/2", desc: "Java 25 ScopedValue (JEP 506) RequestContextHolder, defensive MDC bridge, ContextHeaders." },
    { name: "aegispay-sdk-observability", tests: "2/2", desc: "SensitiveDataMasker PII scrubbing, AuditLogger (AEGISPAY_AUDIT), MetricTags." },
    { name: "aegispay-sdk-persistence-mongo", tests: "5/5", desc: "MoneyCodec (Decimal128), TenantScopedDatabase/Collection, UpcasterChain, CursorCodec, MongoRetryExecutor, MongoDistributedLock, MongoMigrationRunner." },
    { name: "aegispay-sdk-messaging", tests: "3/3", desc: "EventEnvelope, AvroBinaryCodec (ClassSecurityValidator), KafkaContextHeaders, OutboxStore, InboxDeduplicator, RetryTopicPolicy." },
    { name: "aegispay-sdk-api-compat", tests: "3/3", desc: "ProblemException, RFC 8594 DeprecationPolicy, ApiVersionResolver, IdempotencyStore SPI." },
    { name: "aegispay-sdk-security", tests: "8/8", desc: "@Masked, ApiKeyService (HMAC-SHA256 constant-time), WebhookSignature (dual-secret), TenantClaimExtractor, ResourceAccessGuard (403/404), SsrfGuard, TlsCertExpiryCheck, PiiToken, PiiVaultPort, BlindIndexService, KeyWrapper, EnvelopeEncryptor (AES-256-GCM + AAD + reWrapDataKey)." },
    { name: "aegispay-sdk-ext (runtime + deployment)", tests: "3/3", desc: "Custom Quarkus build-time extension: fail-closed JWT tid RequestContextHttpFilter, ProblemDetailExceptionMapper, DeprecationHeaderFilter, TolerantObjectMapperCustomizer, SOA Kafka build guard, contract stub Jandex indexing, Avro parentFirstArtifacts." },
    { name: "aegispay-sdk-testing", tests: "2/2", desc: "AegisArchRules (domain purity, no raw MongoCollection, no ThreadLocal, SOA no Kafka, EDA no @Path), TestMtlsCerts, TestJwtIssuer (ephemeral RS256 + JWKS), AegisContainerImages." },
    { name: "aegispay-sdk-caching", tests: "3/3", desc: "TwoTierCache (L1 Caffeine + L2 Redis, stampede guard, negative cache, stale-while-revalidate), CacheKey, TtlJitter, RedisScripts (Lua sliding window)." },
    { name: "aegispay-sdk-resilience", tests: "2/2", desc: "FailurePolicy (FAIL_CLOSED / SOFT_REVIEW / FAIL_OPEN), RetryBackoff (jitter), RateLimitDecision headers." },
    { name: "aegispay-contract-models-java", tests: "2/2", desc: "Framework-agnostic OpenAPI v1/v2 DTOs + Avro v1/v2 event classes." },
    { name: "aegispay-contract-quarkus-stubs", tests: "2/2", desc: "Generated JAX-RS APIs (PaymentsApi, PaymentsV2Api, LedgerApi, RiskRulesApi) + Quarkus gRPC Mutiny stubs." }
  ],

  repos: [
    { name: "aegispay-platform-sdk", branch: "main", role: "BOM, parent (JaCoCo 0.8.16), contracts, 11 SDK libs, PKI/Envoy/Keycloak/OTel infra, load/chaos tests, ADRs 001-012, runbooks" },
    { name: "aegispay-payment-edsa-svc", branch: "main", role: "EDSA payment orchestrator (REST v1/v2, gRPC risk client, Mongo ACID Outbox, Kafka, -Pdocker-it CI)" },
    { name: "aegispay-ledger-edsa-svc", branch: "main", role: "EDSA double-entry ledger (Kafka Inbox E11000, Decimal128, optimistic lock, ETag/cursor REST)" },
    { name: "aegispay-risk-soa-svc", branch: "main", role: "SOA fraud-scoring engine (gRPC :9001, REST admin, YAML Rule AST, L1/L2 cache + Pub/Sub, zero Kafka)" },
    { name: "aegispay-notification-eda-svc", branch: "main", role: "EDA webhook engine (retry ladder, DLQ, Kafka replay command, dual-secret HMAC, SSRF guard, zero business HTTP)" },
    { name: "aegispay-deploy", branch: "iso -> qcp -> uat -> pdt -> prd", role: "GitOps umbrella Helm chart, layered values-default.yaml + namespaces/*.yaml, Argo CD ApplicationSet, automountServiceAccountToken=false, imageDigest" },
    { name: "aegispay-specs", branch: "main", role: "This static HTML/CSS/JS interactive architecture & specs portal (auto-updated on every change)" }
  ],

  adrs: [
    "001 — Domain choice & soa / eda / edsa naming convention",
    "002 — Contract-first YAML toolchain (OpenAPI, AsyncAPI, Avro, Protobuf)",
    "003 — MongoDB multi-tenancy & replica-set ACID transactions",
    "004 — Decimal128 double-entry ledger modeling",
    "005 — Java 25 ScopedValue over ThreadLocal",
    "006 — Two-tier caching & Redis Pub/Sub invalidation",
    "007 — MongoDB Transactional Outbox vs Change Streams (Debezium)",
    "008 — Kafka partitioning, retry ladder, DLQ & pure-EDA replay topic",
    "009 — Zero-trust mTLS & Quarkus TLS Registry",
    "010 — Backward compatibility & Expand-and-Contract policy",
    "011 — Custom Quarkus extension vs plain JAR",
    "012 — JVM (Temurin 25) vs Mandrel Native deployment benchmarks",
    "013 — External PII Vault, Envelope Encryption, Blind Indexing & Crypto-Shredding"
  ],

  operations: {
    "op-01": {
      code: "OP-01",
      title: "Create & Authorize Payment (v1 / v2)",
      service: "aegispay-payment-edsa-svc",
      componentId: "payment-svc",
      summary: "Accepts a new payment request on `/v1/payments` (deprecated, emits RFC 8594 headers) or `/v2/payments`, enforces idempotency via SHA-256 request hashing, scores fraud synchronously over gRPC, and atomically commits the payment plus a Kafka outbox event inside one MongoDB replica-set transaction.",
      steps: [
        { label: "Auth & tenant context", detail: "`RequestContextHttpFilter` verifies the JWT `tid` claim (fails closed with `401` if absent outside `%test`) and binds `RequestContext` into Java 25 `ScopedValue`." },
        { label: "Idempotency gate", detail: "`PaymentOrchestrator.executeIdempotent` computes `SHA-256(CREATE:customerId:amount:currency:ref)` and calls `idempotency.tryAcquire(tenantId, key, hash, 24h)`. Replays return stored status/body with `X-Idempotent-Replayed: true`; mismatched hashes throw `422`; in-flight keys throw `409`." },
        { label: "Domain initiate & risk RPC", detail: "Generates a UUIDv7 `paymentId`, builds `Payment.initiate(...)`, and calls `risk-soa-svc` `ScorePayment` via gRPC (`@Timeout(200ms)`, `@CircuitBreaker`, `@Bulkhead(32)`, `FailurePolicy` fallback)." },
        { label: "Risk block branch", detail: "If `!risk.allowed()`, transitions payment to `Failed`, atomically persists `payments` + `outbox_events` (`FAILED`), writes `PAYMENT_AUTHORIZE=BLOCKED` audit log, aborts idempotency slot, and throws `422 RISK_BLOCKED`." },
        { label: "ACID authorize + outbox", detail: "Transitions to `Authorized(riskScore)` and runs `store.inTransaction` (`SNAPSHOT` read / `MAJORITY` write) saving `payments` and enqueueing `AUTHORIZED` in `outbox_events` together." },
        { label: "Idempotency commit & relay", detail: "Stores the serialized `201` response JSON in `idempotency_keys` (24h TTL) and returns `201 Created`. `OutboxRelay` asynchronously publishes `PaymentEventV1` to `aegis.payment.events.v1`." }
      ],
      inputs: [
        { name: "Authorization", rule: "Bearer RS256 JWT with `tid` claim (`aud=aegispay-api`)." },
        { name: "Idempotency-Key", rule: "Required unique string (8-128 chars), scoped per `tenantId`." },
        { name: "X-Correlation-Id", rule: "Optional trace correlation header (generated if absent)." },
        { name: "JSON Body", rule: "`customerId`, `amount { amount, currency }` (string decimal), plus `referenceId` (v1) or `merchantOrderId` (v2)." }
      ],
      outputs: [
        { code: "201", cls: "b-data", desc: "Payment authorized (`v1` adds `Deprecation`, `Sunset`, `Link` -> `/v2/payments`)." },
        { code: "201 Replay", cls: "b-get", desc: "Cached original body with `X-Idempotent-Replayed: true`." },
        { code: "401", cls: "b-sec", desc: "`AUTHENTICATION_REQUIRED` when JWT/`tid` is missing." },
        { code: "409", cls: "b-eda", desc: "`IDEMPOTENCY_IN_FLIGHT` if duplicate key is still executing." },
        { code: "422", cls: "b-sec", desc: "`RISK_BLOCKED` (also persisted as `Failed` + `FAILED` outbox) or `IDEMPOTENCY_PAYLOAD_MISMATCH`." },
        { code: "Kafka", cls: "b-eda", desc: "`aegis.payment.events.v1` -> `AUTHORIZED` or `FAILED` (`key=tenantId:paymentId`)." }
      ],
      invariant: "Both `v1` and `v2` REST resources delegate to the exact same `PaymentOrchestrator`, so state transitions, risk policy, and outbox guarantees never diverge.",
      source: "aegispay-payment-edsa-svc/.../application/PaymentOrchestrator.java · adapters/in/rest/PaymentRestResource.java · PaymentV2RestResource.java"
    },

    "op-02": {
      code: "OP-02",
      title: "Capture Authorized Payment",
      service: "aegispay-payment-edsa-svc",
      componentId: "payment-svc",
      summary: "Captures the full or a partial amount of an `Authorized` payment for the authenticated tenant, guarded by idempotency and pure-domain money/state invariants, then atomically emits a `CAPTURED` outbox event for ledger posting.",
      steps: [
        { label: "Auth & idempotency acquire", detail: "Binds tenant `tid` from JWT and hashes `CAPTURE:{paymentId}:{amount}:{currency}` against `Idempotency-Key` (24h TTL)." },
        { label: "Tenant-scoped fetch", detail: "Calls `getPayment(paymentId)` via `TenantScopedCollection`; absent or cross-tenant IDs return `404 PAYMENT_NOT_FOUND`." },
        { label: "Domain guard check", detail: "`Payment.capture(amount, now)` verifies current state is `Authorized`, currency matches exactly, and `0 < amount <= authorizedAmount` using `BigDecimal`." },
        { label: "Atomic save + outbox", detail: "Commits the `Captured` document and `CAPTURED` outbox record in one MongoDB replica-set transaction, then audits `PAYMENT_CAPTURE=SUCCESS`." },
        { label: "Idempotency complete & relay", detail: "Caches the `200 OK` JSON response for retries and returns `200 OK`. `OutboxRelay` later publishes `CAPTURED` to `aegis.payment.events.v1`, which triggers double-entry ledger posting (`OP-07`)." }
      ],
      inputs: [
        { name: "Authorization", rule: "Bearer JWT with `tid` matching payment owner." },
        { name: "Idempotency-Key", rule: "Required unique key scoped per tenant." },
        { name: "paymentId", rule: "Path parameter (UUIDv7 string)." },
        { name: "amount", rule: "`{ amount, currency }` — must match authorized currency and be `<= authorized`." }
      ],
      outputs: [
        { code: "200", cls: "b-data", desc: "Payment updated to `CAPTURED` (`v1` emits deprecation headers)." },
        { code: "200 Replay", cls: "b-get", desc: "Previous capture response with `X-Idempotent-Replayed: true`." },
        { code: "404", cls: "b-sec", desc: "`PAYMENT_NOT_FOUND` (missing or owned by another tenant)." },
        { code: "409 / 422", cls: "b-sec", desc: "Invalid state transition, currency mismatch, amount exceeded, or idempotency conflict." },
        { code: "Kafka", cls: "b-eda", desc: "`aegis.payment.events.v1` -> `CAPTURED` (consumed by ledger & notification)." }
      ],
      invariant: "On any `RuntimeException` inside the transaction, the idempotency slot is aborted so a transient failure never locks the caller's retry key.",
      source: "aegispay-payment-edsa-svc/.../application/PaymentOrchestrator.java (capture) · domain/Payment.java"
    },

    "op-03": {
      code: "OP-03",
      title: "Request Payment Refund (Async 202)",
      service: "aegispay-payment-edsa-svc",
      componentId: "payment-svc",
      summary: "Initiates an asynchronous full or partial refund against a `Captured` payment, persists `RefundRequested` plus a `REFUND_REQUESTED` outbox event atomically, and immediately returns `202 Accepted` while ledger reversal runs over Kafka.",
      steps: [
        { label: "Auth & idempotency acquire", detail: "Validates JWT `tid` and hashes `REFUND:{paymentId}:{amount}:{currency}:{reason}` with `Idempotency-Key`." },
        { label: "Tenant-scoped lookup", detail: "Loads the payment under the caller's `tenantId`; missing or foreign IDs fail with `404 PAYMENT_NOT_FOUND`." },
        { label: "Domain refund validation", detail: "`Payment.requestRefund(amount, reason, now)` enforces `state == Captured`, matching currency, and `0 < amount <= capturedAmount`." },
        { label: "Atomic persist + outbox", detail: "Saves `RefundRequested` and enqueues `REFUND_REQUESTED` in `outbox_events` within a single MongoDB ACID transaction, then logs `PAYMENT_REFUND=ACCEPTED`." },
        { label: "202 Accepted & async settlement", detail: "Stores the `202` payload in `idempotency_keys` and responds `202 Accepted`. Downstream `ledger-edsa-svc` posts the reversing journal entry on `OP-07`." }
      ],
      inputs: [
        { name: "Authorization", rule: "Bearer JWT with `tid` claim." },
        { name: "Idempotency-Key", rule: "Required unique key scoped per tenant." },
        { name: "paymentId", rule: "Path parameter pointing to a `Captured` payment." },
        { name: "amount & reason", rule: "Exact decimal amount `<= capturedAmount` plus free-text refund reason." }
      ],
      outputs: [
        { code: "202", cls: "b-data", desc: "Refund accepted asynchronously (`status=REFUNDED` in DTO, `RefundRequested` in domain)." },
        { code: "202 Replay", cls: "b-get", desc: "Replayed refund acceptance with `X-Idempotent-Replayed: true`." },
        { code: "404", cls: "b-sec", desc: "`PAYMENT_NOT_FOUND` (missing or cross-tenant)." },
        { code: "409 / 422", cls: "b-sec", desc: "Payment not `Captured`, amount exceeds captured balance, or idempotency conflict." },
        { code: "Kafka", cls: "b-eda", desc: "`aegis.payment.events.v1` -> `REFUND_REQUESTED`." }
      ],
      invariant: "Returning `202 Accepted` decouples HTTP latency from downstream reversing ledger entries and merchant webhook delivery.",
      source: "aegispay-payment-edsa-svc/.../application/PaymentOrchestrator.java (refund) · domain/Payment.java"
    },

    "op-04": {
      code: "OP-04",
      title: "Get Payment by ID (BOLA 404 Guard)",
      service: "aegispay-payment-edsa-svc",
      componentId: "payment-svc",
      summary: "Reads a single payment strictly scoped to the verified JWT tenant (`tid`). Returning `404` instead of `403` for payments owned by another tenant prevents Broken Object Level Authorization (BOLA) ID enumeration.",
      steps: [
        { label: "Fail-closed JWT filter", detail: "`RequestContextHttpFilter` rejects unauthenticated requests or tokens missing `tid` with `401 AUTHENTICATION_REQUIRED`. Any spoofed client `X-Aegis-Tenant-Id` header is ignored in production." },
        { label: "ScopedValue bind", detail: "Binds the verified `TenantId`, `correlationId`, and `principalId` in Java 25 `ScopedValue` for the virtual thread handling the request." },
        { label: "Tenant-scoped query", detail: "`TenantScopedCollection` injects `{ tenantId: JWT.tid }` into the MongoDB filter alongside `_id: paymentId` (defense-in-depth — no raw `MongoCollection` access allowed)." },
        { label: "Response mapping", detail: "`v1` maps to `PaymentResponse` (plus RFC 8594 deprecation headers); `v2` adds `merchantOrderId`, `riskDecision` (`ALLOW`/`REVIEW`/`BLOCK`), and `schemaVersion: 2`." }
      ],
      inputs: [
        { name: "Authorization", rule: "Bearer JWT carrying verified `tid` claim." },
        { name: "paymentId", rule: "Path parameter (UUIDv7)." },
        { name: "X-Aegis-Tenant-Id", rule: "Ignored unless `aegis.sdk.allow-internal-tenant-header=true` (`%test` only)." }
      ],
      outputs: [
        { code: "200", cls: "b-get", desc: "Payment JSON (`v1` or `v2` schema)." },
        { code: "401", cls: "b-sec", desc: "`AUTHENTICATION_REQUIRED` — missing or unverified JWT `tid`." },
        { code: "404", cls: "b-sec", desc: "`PAYMENT_NOT_FOUND` for both non-existent and cross-tenant IDs." }
      ],
      invariant: "Defense-in-depth: even if application code forgot a tenant check, `TenantScopedCollection` mechanically injects `tenantId` on every query.",
      source: "aegispay-platform-sdk/.../RequestContextHttpFilter.java · TenantScopedCollection.java · PaymentV2RestResource.java"
    },

    "op-05": {
      code: "OP-05",
      title: "Ledger Account Balance (ETag) & Entries (Keyset Cursor)",
      service: "aegispay-ledger-edsa-svc",
      componentId: "ledger-svc",
      summary: "Exposes read-only double-entry accounting views: exact `Decimal128` account balances protected by conditional `ETag`/`304 Not Modified` caching, and O(pageSize) keyset cursor pagination over immutable `journal_entries` (zero `.skip()`).",
      steps: [
        { label: "Balance read + ETag check", detail: "`GET /balance` loads the tenant-scoped `LedgerAccount` from `ledger_db` (`404 LEDGER_ACCOUNT_NOT_FOUND` if missing) and computes `ETag: \"v{account.version}\"`." },
        { label: "Conditional 304 short-circuit", detail: "If `If-None-Match` matches `\"vN\"` (quoted or unquoted), returns `304 Not Modified` with an empty body to save bandwidth." },
        { label: "Cursor decode", detail: "`GET /entries` validates the optional opaque `cursor` token via `CursorCodec.decode(...)` into `(postedAt, _id)`. Malformed tokens return `400 INVALID_CURSOR`." },
        { label: "Keyset range scan", detail: "Queries `{ tenantId, 'lines.accountId': accountId }` with compound index sort `postedAt: -1, _id: -1` and `limit(pageSize + 1)` (default `pageSize = 25`, no `.skip()`)." },
        { label: "Page envelope", detail: "Emits `{ items[], nextCursor, hasMore }`, encoding the last returned entry's `(postedAt, _id)` only when an extra row proves another page exists." }
      ],
      inputs: [
        { name: "Authorization", rule: "Bearer JWT with `tid` claim." },
        { name: "accountId", rule: "Path parameter identifying the ledger account within the tenant." },
        { name: "If-None-Match", rule: "Optional ETag (e.g. `\"v4\"`) on `/balance`." },
        { name: "cursor & limit", rule: "Optional opaque keyset token and page size (`limit` defaults to `25`, range `1..100`)." }
      ],
      outputs: [
        { code: "200", cls: "b-get", desc: "Balance JSON with `ETag: \"vN\"`, or keyset page `{ items, nextCursor, hasMore }`." },
        { code: "304", cls: "b-data", desc: "`Not Modified` when `If-None-Match` matches current account version." },
        { code: "400", cls: "b-sec", desc: "`INVALID_CURSOR` when cursor token fails decoding." },
        { code: "404", cls: "b-sec", desc: "`LEDGER_ACCOUNT_NOT_FOUND` (missing or cross-tenant)." }
      ],
      invariant: "Keyset pagination runs in constant `O(pageSize)` index time regardless of how deep into accounting history the caller scrolls.",
      source: "aegispay-ledger-edsa-svc/.../adapters/in/rest/LedgerRestResource.java · application/LedgerService.java"
    },

    "op-06": {
      code: "OP-06",
      title: "Risk Rules Admin & gRPC ScorePayment (Zero Kafka)",
      service: "aegispay-risk-soa-svc",
      componentId: "risk-svc",
      summary: "Pure synchronous SOA fraud-scoring engine. `ScorePayment` evaluates a sealed YAML/Mongo rule AST using a two-tier Caffeine/Redis cache and atomic Redis Lua velocity counter. `PUT /v1/risk/rules` persists tenant overrides and broadcasts cache eviction over Redis Pub/Sub — completely Kafka-free.",
      steps: [
        { label: "gRPC ScorePayment — Rule lookup", detail: "`RiskScoringUseCase.score` reads `t:{tid}:risk-rules:v1:active` from `TwoTierCache` (L1 Caffeine: 1000 entries, 30s soft / 5m hard / 15s negative / ±15% jitter; L2 Redis single-flight; falls back to `risk_db` then bundled `default-rules.yaml`)." },
        { label: "Sliding-window velocity", detail: "Runs `SLIDING_WINDOW_RATE_LIMIT_LUA` atomically in Redis over a 1-minute window using `velocityKey` (or `customerId` if blank) against the rule set's max velocity limit (default `1000`)." },
        { label: "Pure AST evaluation", detail: "`RiskEvaluator.evaluate` runs the sealed immutable rule AST (`MaxAmountRule`, `VelocityRule`, `BlockedCountryRule`) with zero `eval()` scripting, returning `ALLOW`/`REVIEW`/`BLOCK`, score `0-100`, and `triggeredRuleIds[]`." },
        { label: "Best-effort audit", detail: "Persists a `Decimal128` audit record into `risk_scoring_audit` (30-day TTL). Failures log a warning without blocking the synchronous payment score." },
        { label: "REST PUT /v1/risk/rules", detail: "`RiskRulesRestResource` validates the DTO into the sealed AST, upserts `risk_rule_sets` in `risk_db`, updates L1+L2 cache, publishes `aegis:risk:rules:invalidate` on Redis Pub/Sub for peer pods, and returns `200` with `ETag: \"vN\"`." }
      ],
      inputs: [
        { name: "gRPC ScorePayment", rule: "`tenantId`, `paymentId`, `customerId`, `DecimalMoney amount`, `countryCode`, optional `velocityKey` (mTLS in `%mtls` on `:9001`)." },
        { name: "GET /v1/risk/rules", rule: "Bearer JWT `tid`. Returns active `RiskRuleSetDto` + `ETag: \"vN\"`." },
        { name: "PUT /v1/risk/rules", rule: "Bearer JWT `tid` + validated `RiskRuleSetDto` JSON (unique rule IDs, valid sealed rule variants)." }
      ],
      outputs: [
        { code: "gRPC OK", cls: "b-grpc", desc: "`RiskDecision` (`ALLOW` / `REVIEW` / `BLOCK`), `score` (0-100), `ruleSetVersion`, `triggeredRuleIds[]`." },
        { code: "200", cls: "b-get", desc: "Active or updated `RiskRuleSetDto` with `ETag: \"vN\"`." },
        { code: "400", cls: "b-sec", desc: "Rejected rule set (e.g. duplicate rule ID or invalid rule parameter)." },
        { code: "Pub/Sub", cls: "b-data", desc: "Redis channel `aegis:risk:rules:invalidate` evicts L1 Caffeine across all pods." }
      ],
      invariant: "Zero Kafka dependency is enforced three ways: build-time `AegisSdkProcessor`, ArchUnit `soaServiceMustNotUseKafka`, and Kubernetes `NetworkPolicy`.",
      source: "aegispay-risk-soa-svc/.../application/RiskScoringUseCase.java · RiskAdminUseCase.java · adapters/in/rest/RiskRulesRestResource.java"
    },

    "op-07": {
      code: "OP-07",
      title: "Kafka PaymentEventV1 -> Double-Entry Ledger Posting",
      service: "aegispay-ledger-edsa-svc",
      componentId: "ledger-svc",
      summary: "Converts at-least-once Kafka delivery on `aegis.payment.events.v1` into effectively-once immutable double-entry ledger postings using an `InboxDeduplicator` (`E11000`), sorted lexical account locking, optimistic `version` checks, and transactional outbox publishing.",
      steps: [
        { label: "Decode & restore context", detail: "`PaymentEventConsumer` decodes Avro bytes (`ClassSecurityValidator` allowlist) into `PaymentEventV1`, extracts `KafkaContextHeaders` (falling back to envelope fields), and binds `RequestContext` in `ScopedValue`." },
        { label: "Begin ACID TX & inbox claim", detail: "Opens a MongoDB replica-set transaction and calls `tryClaimInbox(\"ledger-payment-events-v1\", eventId, tenantId)`. Duplicate `{consumerName, eventId}` hits unique index `E11000` and returns `false` so processing skips cleanly." },
        { label: "Build balanced journal entry", detail: "`PostingPlan.forCapture` (splits `platformFeeBps`, default `300`) or `PostingPlan.forRefund` constructs an immutable `JournalEntry` with embedded `DEBIT`/`CREDIT` lines where `sum(debits) == sum(credits)`. Other event types commit only the inbox marker." },
        { label: "Deadlock-free account updates", detail: "Inserts `journal_entries` and updates touched `accounts` balances in ascending lexical `accountId` order (`TreeMap`) guarded by optimistic `{ _id, version }` filters." },
        { label: "Outbox & manual ack", detail: "Enqueues `ENTRY_POSTED` in `outbox_events`, commits the TX, logs `LEDGER_POST=POSTED`, and calls `message.ack()` ONLY after commit. Any exception calls `message.nack(ex)` so Kafka redelivers safely." }
      ],
      inputs: [
        { name: "Topic", rule: "`aegis.payment.events.v1` (partition key `tenantId:paymentId` preserves per-payment ordering)." },
        { name: "Payload", rule: "Avro binary `PaymentEventV1` (`CAPTURED` and `REFUND_REQUESTED` post entries)." },
        { name: "Headers", rule: "`KafkaContextHeaders` propagating `tenantId`, `correlationId`, and trace context." }
      ],
      outputs: [
        { code: "Mongo TX", cls: "b-data", desc: "Inserts `inbox_events`, immutable `journal_entries`, updated `accounts`, and `outbox_events` atomically." },
        { code: "Duplicate", cls: "b-get", desc: "`E11000` skips posting and calls `msg.ack()` safely." },
        { code: "Outbox", cls: "b-eda", desc: "Publishes `LedgerEventV1` (`ENTRY_POSTED`) to `aegis.ledger.events.v1`." },
        { code: "Error", cls: "b-sec", desc: "Transaction rolls back and `message.nack(ex)` leaves offset uncommitted." }
      ],
      invariant: "Manual Kafka acknowledgement happens strictly after MongoDB TX commit, guaranteeing zero lost postings and zero double-counted money.",
      source: "aegispay-ledger-edsa-svc/.../adapters/in/kafka/PaymentEventConsumer.java · application/LedgerService.java"
    },

    "op-08": {
      code: "OP-08",
      title: "Webhook Delivery, Retry Ladder & Pure-EDA Replay",
      service: "aegispay-notification-eda-svc",
      componentId: "notification-svc",
      summary: "Pure event-driven webhook dispatcher with zero inbound business HTTP APIs. Upcasts `PaymentEventV1` to `V2`, deduplicates via inbox, blocks SSRF before signing, signs payloads with dual-secret HMAC-SHA256, escalates transient failures across `1m -> 10m -> 1h -> DLQ`, and replays DLQ items solely via Kafka command topic.",
      steps: [
        { label: "Consume & upcast", detail: "`NotificationEventConsumer` decodes `PaymentEventV1` (upcasting in memory to `PaymentEventV2`), `LedgerEventV1` (mapping `ENTRY_POSTED` -> `LEDGER_POSTED`), retry topics, or `WebhookReplayCommandV1`." },
        { label: "Inbox dedup & template render", detail: "`NotificationProcessor` checks `tryMarkEventProcessed(\"notification-eda-svc\", eventId, tenantId)`, resolves the tenant's target URL, and renders a JSON-escaped YAML template from `default-templates.yaml`." },
        { label: "SSRF gate (pre-sign)", detail: "`SsrfGuard.validateOutboundUrl` rejects loopback, RFC1918, `169.254.0.0/16`, CGNAT, ULA, and IPv4-mapped IPv6 before signing or opening a socket, routing violations straight to `aegis.webhook.dlq.v1`." },
        { label: "Dual-secret HMAC & POST", detail: "Signs payload with `WebhookSignature.signHeader` (`t=...,v1=active,v1=prev`) and sends HTTPS POST (+ optional `%mtls` `webhook-outbound`). `2xx` records delivery in `webhooks_db` (90d TTL)." },
        { label: "Retry ladder / DLQ", detail: "Permanent `4xx` goes straight to DLQ. Retryable `408`/`429`/`5xx`/IO uses `RetryTopicPolicy.nextRoute(attempt)` to publish non-blocking delayed hops `1m -> 10m -> 1h -> dlq.v1`." },
        { label: "Pure-EDA replay", detail: "An operator publishes `WebhookReplayCommandV1` to `aegis.webhook.replay.cmd.v1`; the consumer loads the saved DLQ doc from `webhooks_db`, marks replayed, resets `attempt=1`, and re-attempts delivery." }
      ],
      inputs: [
        { name: "Domain Topics", rule: "`aegis.payment.events.v1`, `aegis.ledger.events.v1` (manual `msg.ack()`)." },
        { name: "Retry / Replay", rule: "`aegis.webhook.retry.{1m,10m,1h}.v1` and `aegis.webhook.replay.cmd.v1` (`WebhookReplayCommandV1`)." },
        { name: "Secrets", rule: "Env-backed `AEGIS_WEBHOOK_ACTIVE_SECRET` / `AEGIS_WEBHOOK_PREVIOUS_SECRET`." }
      ],
      outputs: [
        { code: "2xx", cls: "b-data", desc: "Recorded delivered in `webhooks_db.webhook_deliveries` (90d TTL); `WEBHOOK_DELIVER=SUCCESS`." },
        { code: "Retry", cls: "b-eda", desc: "Transient failures routed to `retry.1m` -> `retry.10m` -> `retry.1h`." },
        { code: "DLQ", cls: "b-sec", desc: "Attempt 4 exhaustion, permanent `4xx`, or SSRF block routed to `aegis.webhook.dlq.v1`." }
      ],
      invariant: "Zero inbound business HTTP endpoints enforced by ArchUnit `edaServiceMustNotExposeHttpEndpoints` and Kubernetes `NetworkPolicy`.",
      source: "aegispay-notification-eda-svc/.../adapters/in/kafka/NotificationEventConsumer.java · application/NotificationProcessor.java"
    },

    "op-09": {
      code: "OP-09",
      title: "State Machine — Sealed PaymentState Saga",
      service: "aegispay-payment-edsa-svc",
      componentId: "payment-svc",
      summary: "Models the entire payment lifecycle as a Java 25 `sealed interface PaymentState`. Every state carries only the data valid for that phase, and exhaustive pattern-matching `switch` expressions fail compilation if a new state is unhandled.",
      steps: [
        { label: "Initiated", detail: "Created by `Payment.initiate(...)` before synchronous risk scoring completes." },
        { label: "Authorized(riskScore)", detail: "Reached when risk returns `ALLOW` or `REVIEW` (or `SOFT_REVIEW` fallback). Holds integer `riskScore`." },
        { label: "Captured(capturedAmt, riskScore)", detail: "Reached via `capture()` with `0 < amt <= authorized` and matching currency." },
        { label: "RefundRequested(captured, refunded, reason, riskScore)", detail: "Terminal async settlement state reached from `Captured` via `requestRefund()`." },
        { label: "Voided / Failed", detail: "`Voided` cancels an `Authorized` payment before capture. `Failed(reason, riskScore)` captures declines from `Initiated` (risk `BLOCK`) or `Authorized`." }
      ],
      inputs: [
        { name: "Transitions", rule: "`initiate()`, `authorize(score)`, `capture(amount)`, `requestRefund(amount, reason)`, `voidPayment()`, `fail(reason, score)`." },
        { name: "Return Type", rule: "Pure `Result<Payment, PaymentError>` (zero framework exceptions thrown inside domain)." }
      ],
      outputs: [
        { code: "Ok", cls: "b-data", desc: "New immutable `Payment` record with updated `PaymentState` and `updatedAt`." },
        { code: "Err", cls: "b-sec", desc: "Typed `PaymentError` carrying HTTP status (`409`/`422`), code, title, and detail." }
      ],
      invariant: "Illegal states (like a `Captured` payment missing `capturedAmount`, or an `Initiated` payment carrying a `refundReason`) are unrepresentable at compile time.",
      source: "aegispay-payment-edsa-svc/.../domain/Payment.java · domain/PaymentState.java"
    },

    "op-10": {
      code: "OP-10",
      title: "Domain Class Diagram — Pure Java 25 Core",
      service: "All microservices & aegispay-sdk-core",
      componentId: null,
      summary: "Shows the framework-free immutable Java 25 records and sealed hierarchies shared across services. ArchUnit guarantees zero imports of Quarkus, MongoDB, Kafka, or Jackson inside any `domain` package.",
      steps: [
        { label: "Money", detail: "Exact `BigDecimal` + ISO `Currency` value object. Rejects currency mismatches and never uses `double`/`float`. Serialized to MongoDB `Decimal128` via `MoneyCodec`." },
        { label: "Payment", detail: "Aggregate record embedding `Money` and sealed `PaymentState` with pure transition methods returning `Result<Payment, PaymentError>`." },
        { label: "JournalEntry & JournalLine", detail: "Immutable double-entry record enforcing `sum(DEBIT) == sum(CREDIT)` across `1..2+` lines before any MongoDB write." },
        { label: "RiskRule & RiskRuleSet", detail: "Sealed AST (`MaxAmountRule`, `VelocityRule`, `BlockedCountryRule`) preventing duplicate rule IDs and eliminating script injection." },
        { label: "WebhookDelivery", detail: "Immutable outbound delivery record with `nextRetry()` and `forReplay()` helpers keeping attempt counts explicit." },
        { label: "RequestContext", detail: "Propagated via Java 25 `ScopedValue` (JEP 506) instead of `ThreadLocal` so virtual threads never leak tenant data." }
      ],
      inputs: [
        { name: "ArchUnit Rule", rule: "`AegisArchRules.domainMustBeFrameworkFree` blocks framework, driver, and JSON library imports." },
        { name: "Context Rule", rule: "`noThreadLocal` forces `ScopedValue` (`RequestContextHolder`) everywhere." }
      ],
      outputs: [
        { code: "Immutable", cls: "b-data", desc: "Thread-safe records usable freely on Java 25 virtual threads." },
        { code: "Decimal128", cls: "b-get", desc: "Zero binary floating-point rounding drift from HTTP edge to MongoDB to Avro." }
      ],
      invariant: "Pure domain models compile and unit-test in milliseconds without starting Quarkus, MongoDB, Kafka, or Redis.",
      source: "aegispay-sdk-core/.../Money.java · RequestContext.java · */src/main/java/.../domain/*.java"
    }
  }
};
