# skillprism-hub Helm Chart

Deploys the centralized SkillPrism Progressive JIT Gateway, shared Redis L2 embedding/receipt cache, and FinOps Prometheus metrics endpoint (`/metrics`).

## Redis Authentication (Required for Production)

No default Redis password is committed in `values.yaml`. Configure Redis credentials using an existing Kubernetes `Secret` (recommended) or via `--set` at deploy time:

### Option 1: Existing Secret (Recommended)

```bash
kubectl create secret generic skillprism-redis-auth \
  --from-literal=redis-password="$(openssl rand -base64 32)"

helm upgrade --install skillprism-hub ./helm/skillprism-hub \
  --set redis.auth.existingSecret=skillprism-redis-auth \
  --set redis.auth.existingSecretPasswordKey=redis-password
```

### Option 2: Helm `--set` Override

```bash
helm upgrade --install skillprism-hub ./helm/skillprism-hub \
  --set redis.password="$(openssl rand -base64 32)"
```

## Endpoints

- `GET /healthz` — Liveness probe
- `GET /ready` — Readiness probe
- `GET /metrics` — Prometheus / OTLP FinOps telemetry (`?format=otlp` for JSON)
- `POST /mcp` — MCP JSON-RPC 2.0 endpoint
- `GET /sse` — MCP Server-Sent Events stream
