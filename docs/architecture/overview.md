# Arquitetura — AIOps Commander

## Componentes

| Componente | Papel | Tecnologia |
|---|---|---|
| `apps/api` | REST + SSE. Cuida de autenticação, tenancy, RBAC, catálogo (projetos/serviços), integrações, incidentes, investigações, aprovações, relatórios, auditoria, health e `/metrics`. | NestJS 12 (ESM), Prisma 7, BullMQ, ioredis, Swagger |
| `apps/workers` | Consumidores das filas `investigation`, `recovery-execution`, `post-recovery-verification` e `embeddings`. Também mantêm a DLQ e o reconciliador de decisões. | BullMQ 6 |
| `apps/ai-engine` | Biblioteca usada pelos workers e pelo harness de avaliação. Contém o cliente LLM, os agentes, os 3 grafos, o hub MCP, a memória pgvector e o executor de recuperação. | LangGraph.js 1.7, `@langchain/langgraph-checkpoint-postgres`, MCP SDK |
| `apps/demo-api` | Laboratório com falhas reais e controláveis: 8 cenários, tráfego sintético, métricas Prometheus, logs no Loki, registro de deployments e endpoints administrativos de recuperação. | NestJS, pg, prom-client, pino |
| `apps/web` | Dashboard do operador. | React 19, Vite, TanStack Query |
| `mcp-servers/*` | Um servidor MCP stdio por domínio. `common` concentra o envelope, o timeout, a auditoria e a sanitização de erros. | MCP SDK, Zod 4 |
| `packages/*` | `config` (env validado com Zod), `logger` (pino com redaction), `shared-types` (sem dependências, usado no browser), `shared-schemas` (contratos Zod e hash canônico), `database` (Prisma, pgvector, AES-256-GCM), `observability` (OTel). | — |

Infraestrutura (`docker-compose.yml`):
- Postgres 17 com pgvector, na porta 5433. Guarda o banco da plataforma `aiops` e o banco do laboratório `aiops_lab`.
- Redis 7.
- Prometheus, que coleta o demo-api.
- Loki, que recebe os logs do demo-api via HTTP push.
- Grafana na porta 3001, com datasources provisionados.

## Fluxo principal

```
Operador ──POST /incidents/:id/investigations──► API
   API: valida tenancy/RBAC, idempotência (idempotencyKey), 409 se já houver investigação ativa
   API ──enqueue investigation (jobId = investigationId)──► Redis
Worker investigation ──► InvestigationEngine.runInvestigation()
   Investigation Graph (checkpoint Postgres, thread = investigationId)
     load_context → supervisor_plan → [investigator × N em paralelo, Send] → collect
       → root_cause → validate (subgrafo) ─┬─ diagnosis → recovery_planner → create_approval → END
                                           ├─ insuficiente e iteração < máx → reinvestigate → investigator…
                                           └─ insuficiente e iteração = máx → finalize (inconclusivo)
   Engine.ensureApproval() (após o grafo terminar; idempotente)
     Recovery Approval Graph: receive_plan → validate_operations → assess_risk → create_approval
       → wait_decision  ◄── interrupt() persistido no PostgresSaver
Operador ──POST /approvals/:id/approve──► API
   API: PENDING? não expirada? papel approvals:decide? hash recalculado == hash aprovado?
        (senão marca INVALIDATED/EXPIRED) → APPROVED → enqueue recovery-execution (jobId decision-<id>)
Worker recovery ──► Command({resume}) no grafo de aprovação
   revalidate (checkExecutionAuthorization: status, expiração, papel ATUAL do aprovador, org,
               versão do plano, serviço/ambiente, hash, operações do catálogo)
     → execute (Recovery MCP, um passo por vez, auditado) → verify (Prometheus/health, N tentativas)
     → audit_and_update (RESOLVED ou volta a INVESTIGATING)
   onRecovered → fila embeddings (memória) + fila verification (checagem de estabilidade tardia)
```

Cada transição publica um evento no Redis (canal por investigação). A API repassa esses eventos ao browser via SSE em `GET /investigations/:id/events`.

## Estados

- **Incidente:** `OPEN → INVESTIGATING → AWAITING_APPROVAL → RECOVERING → RESOLVED`. `CLOSED` é manual. Uma rejeição, um bloqueio ou uma verificação que falha devolvem o incidente a `INVESTIGATING`.
- **Investigação:** `QUEUED → RUNNING → AWAITING_APPROVAL → EXECUTING → COMPLETED`. Também pode terminar em `FAILED` ou `CANCELLED`. Numa falha que ainda não é a tentativa final do job, a investigação volta a `QUEUED` e o retry retoma do checkpoint.
- **Plano:** `PENDING_APPROVAL → APPROVED → EXECUTING → EXECUTED`. Também pode ir para `FAILED`, `REJECTED` ou `SUPERSEDED`.
- **Aprovação:** `PENDING → APPROVED → EXECUTED`. Também pode ir para `REJECTED`, `EXPIRED` ou `INVALIDATED`.

## Confiabilidade

- **Checkpoints:** o LangGraph usa `PostgresSaver` no schema `langgraph`. Uma investigação interrompida retoma da última etapa concluída. A pausa da aprovação sobrevive a reinícios.
- **Idempotência:**
  - O jobId é determinístico (`investigationId`, `decision-<approvalId>`, `embed-<incidentId>`, `stability-<planId>`).
  - Os jobIds não contêm `:`, que o BullMQ 6 não aceita.
  - `ensureApproval` é idempotente.
  - Na API, a idempotência usa `idempotencyKey` com escopo por organização.
- **Outbox/reconciliador:** a cada 60 s, os workers re-enfileiram decisões já gravadas cujo job de recuperação não existe. O jobId determinístico impede execução duplicada.
- **DLQ:** jobs com tentativas esgotadas, ou com `UnrecoverableError`, vão para a fila `dead-letter` com o erro truncado.
- **Verificação tardia:** cerca de 5 min após uma recuperação, o worker consulta a taxa de erro (5xx e 409, em janela de 5 min) e `p95_latency_seconds` e registra estabilidade ou instabilidade no histórico e na auditoria.

## Multi-tenancy

- Toda requisição autenticada carrega o header `X-Organization-Id`. O `AccessGuard` confirma que o usuário é membro dessa organização e lê o papel dele.
- Toda query filtra por esse `organizationId`, vindo do contexto autenticado e nunca do corpo da requisição.
- Os MCPs recebem, por investigação, apenas as integrações da organização dona.
- O MCP de observabilidade exige `job="<serviço da org>"` em todo seletor PromQL.
- A memória pgvector filtra por `organizationId`.

## Modos de LLM

- `LLM_MODE=openrouter`: `OpenRouterService` (`ChatOpenAI` apontando para OpenRouter, com modelos de fallback e roteamento de provedor; saída estruturada via `createAgent` + `providerStrategy`). Detalhes em `docs/agents/LLM_E_LANGGRAPH.md`. Inclui timeout, retry, orçamento de chamadas, tokens e custo, e tracing LangSmith opcional. **Este modo nunca foi exercitado neste repositório**, porque não havia chave.
- `LLM_MODE=rule-based`: implementação determinística da mesma interface `LlmClient` (`apps/ai-engine/src/llm/rule-based.ts`). Ela escolhe ferramentas e propõe hipóteses a partir de padrões nas evidências reais. É útil para testar o pipeline de ponta a ponta sem custo, mas **não é um modelo de IA**. A UI mostra o badge do modo e troca o rótulo "Chamadas LLM" por "Chamadas ao motor de regras".

Os dois modos passam pelos mesmos validadores Zod, pelo mesmo subgrafo de validação e pelas mesmas barreiras de autorização.

Decisões registradas: [ADR-001](../decisions/ADR-001-esm-monorepo.md) (ESM), [ADR-002](../decisions/ADR-002-typescript-6.md) (TS 6), [ADR-003](../decisions/ADR-003-prisma-pgvector.md) (Prisma + pgvector) e [ADR-004](../decisions/ADR-004-mcp-isolation-and-approval.md) (isolamento MCP e aprovação por hash).
