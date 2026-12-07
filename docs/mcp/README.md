# Servidores MCP

Cada domínio tem seu próprio servidor MCP stdio em `mcp-servers/<domínio>`. O hub do motor (`apps/ai-engine/src/mcp/hub.ts`) abre **uma sessão por investigação**. Cada processo filho recebe, pelo `env`, apenas a configuração e os segredos descriptografados das integrações da organização dona da investigação, montados por `mcp/launch-config.ts`. O LLM só vê o nome das ferramentas e os argumentos. **Segredos nunca entram no prompt.**

## Contrato comum (`mcp-servers/common`)

- **Entrada:** validada com Zod. Argumentos inválidos voltam como erro e a ferramenta não é executada.
- **Saída:** sempre no envelope abaixo.
  ```json
  { "status": "ok | not_configured | error", "provider": "...", "resource": "...", "sourceReference": "query/URL usada", "data": { }, "message": "opcional" }
  ```
- **Integração ausente:** devolve `not_configured` com uma mensagem explícita. **Nunca há dados simulados.**
- **Timeout:** 15 s por ferramenta, configurável por ferramenta.
- **Tamanho:** o texto é truncado em cerca de 14 KB.
- **Erros:** `sanitizeError` devolve só a mensagem, sem stack. Ela é truncada em 500 caracteres, e tokens `Bearer …` e senhas em URLs `postgres://` são mascarados.
- **Auditoria:** cada chamada é registrada em JSON no stderr. O stdout fica reservado ao protocolo.
- **Escopo multi-tenant:** a env `ALLOWED_SERVICES` recebe a lista de serviços da organização. `assertServiceAllowed` rejeita qualquer serviço fora dela.

## Servidores e ferramentas

| Servidor | Ferramentas | Backend | Escrita? |
|---|---|---|---|
| `observability` | `query_metrics`, `get_service_metrics`, `compare_metric_windows`, `get_service_availability` | Prometheus HTTP API | não |
| `logs` | `search_logs`, `get_log_context`, `aggregate_errors` | Loki (`query_range`) | não |
| `deployment` | `get_deployment_history`, `get_deployment_details`, `compare_deployments` | registro de deployments do laboratório, via adaptador extensível | não |
| `database` | `get_connection_stats`, `get_slow_queries`, `get_database_metrics`, `get_database_locks` | Postgres (`pg_stat_activity`, `pg_stat_statements`, `pg_locks`) | **não** |
| `github` | `get_recent_commits`, `get_commit_changes`, `get_pull_request`, `get_recent_deployments` | GitHub REST (`GITHUB_TOKEN` e `GITHUB_REPO`) | não |
| `sentry` | `get_error_details`, `search_issues`, `get_issue_events` | Sentry REST (`SENTRY_AUTH_TOKEN`) | não |
| `recovery` | `disable_feature_flag`, `rollback_deployment`, `reset_connection_pool`, `cancel_blocking_queries` | endpoints administrativos do laboratório | **sim: só para o executor** |

### Garantias específicas

- **`observability.query_metrics`:**
  - Faz o parse do PromQL e exige que **todo** seletor tenha `job="<serviço>"` ou `service="<serviço>"`, por igualdade exata, com um serviço da organização.
  - Regex, negação ou seletor sem escopo são rejeitados com `ScopeError`.
  - O teste de integração cobre tentativas de bypass.
- **`database`:**
  - Usa um role com `pg_monitor` e `default_transaction_read_only=on`.
  - Cada consulta roda em `BEGIN READ ONLY` com `statement_timeout`.
  - As consultas são fixas: nenhuma ferramenta aceita SQL do chamador.
- **`recovery`:**
  - Só existe na configuração do executor (`buildRecoveryServer`). Nunca entra em `AGENT_TOOL_ALLOWLIST`.
  - Exige `approvalId` (UUID) e `planHash` (SHA-256) em cada chamada, para auditoria.
  - Só executa se `RECOVERY_EXECUTION_ENABLED=true`, valor que o executor define no processo filho.
  - Os parâmetros são enumerados ou têm regex:
    - flags: os 8 cenários;
    - versão: `vX.Y.Z`;
    - duração: de 1 a 3600 s.
  - Não há shell, SQL genérico nem código vindo do LLM.
  - `cancel_blocking_queries` usa `pg_cancel_backend` e só atua sobre backends do próprio serviço do laboratório.

## Convenção de métricas (Prometheus)

As ferramentas de alto nível assumem a convenção RED abaixo. O laboratório a segue em `apps/demo-api/src/lab/metrics.ts`. Um serviço real precisa expor métricas com os mesmos nomes e labels, ou usar `query_metrics` com PromQL próprio, que continua sujeito ao escopo por `job`.

| Métrica | Tipo | Labels |
|---|---|---|
| `http_requests_total` | counter | `job`, `method`, `route`, `status` |
| `http_request_duration_seconds` | histogram | `job`, `method`, `route`, `status` |
| `db_pool_connections` | gauge | `state` = `total`, `idle`, `in_use` ou `waiting` |
| `db_pool_max_connections` | gauge | — |
| `db_query_duration_seconds` | histogram | `query` |
| `db_errors_total` | counter | `code` (SQLSTATE ou classificação local) |
| `dependency_request_duration_seconds` | histogram | `dependency`, `outcome` |
| `cache_requests_total` | counter | `result` = `hit` ou `miss` |
| `app_build_info` | gauge | `version` |
| `process_*`, `nodejs_*` | padrão do `prom-client` | — |

Consultas derivadas (`serviceQueries` em `mcp-servers/observability/src/server.ts`):

| Nome | PromQL (com `sel = job="<serviço>"`) |
|---|---|
| `request_rate_rps` | `sum(rate(http_requests_total{sel}[1m]))` |
| `error_rate_ratio` | 5xx / total, com `clamp_min` no denominador |
| `p95_latency_seconds` | `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{sel}[1m])))` |
| `cpu_cores` | `sum(rate(process_cpu_seconds_total{sel}[1m]))` |
| `memory_rss_bytes` | `sum(process_resident_memory_bytes{sel})` |
| `event_loop_lag_p99_seconds` | `max(nodejs_eventloop_lag_p99_seconds{sel})` |

Logs (Loki): o seletor é `{service="<serviço>"}`, com linhas JSON do pino (`level`, `msg`, `err`, `route` e `status`).

## Executar um servidor isoladamente

```bash
pnpm build
PROMETHEUS_URL=http://localhost:9090 ALLOWED_SERVICES=demo-api node mcp-servers/observability/dist/index.js
```

O protocolo é JSON-RPC MCP via stdio. Os testes de integração em `apps/ai-engine/test/mcp-lab.integration.test.ts` mostram o uso com o cliente do SDK.
