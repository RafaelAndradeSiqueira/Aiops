# AIOps Commander

Plataforma SaaS multi-tenant em que agentes de IA investigam incidentes de produção: coletam evidências reais (métricas, logs, deployments, banco), correlacionam, ranqueiam hipóteses de causa raiz, propõem um plano de recuperação a partir de um **catálogo fechado** de operações e **só executam após aprovação humana explícita**, verificando a recuperação e auditando tudo.

> **Estado honesto do projeto** (detalhes em [`PROJECT_STATE.md`](PROJECT_STATE.md) e no relatório final):
> - O modo `openrouter` (agentes LLM reais) está implementado, mas **nunca foi executado**: nenhuma `OPENROUTER_API_KEY` esteve disponível no desenvolvimento.
> - Todas as execuções verificadas usaram `LLM_MODE=rule-based`, um modo determinístico controlado que roda sem LLM. A interface rotula esse modo explicitamente.
> - As métricas de avaliação publicadas em [`docs/evaluation/`](docs/evaluation/) valem **apenas para o modo rule-based** contra o laboratório local.
>   Com o laboratório limpo, o modo rule-based acertou 5 dos 8 cenários, sem falsos positivos ([`RESULTS.md`](docs/evaluation/RESULTS.md)).
> - O relatório técnico final está em [`docs/RELATORIO_FINAL.md`](docs/RELATORIO_FINAL.md).

## Arquitetura em uma tela

```
            ┌──────────── apps/web (React/Vite) ────────────┐
            │ incidentes · investigação ao vivo (SSE) ·     │
            │ hipóteses · evidências · aprovações · auditoria│
            └───────────────────────┬───────────────────────┘
                                    │ REST + SSE (JWT, X-Organization-Id)
            ┌───────────────────────▼───────────────────────┐
            │ apps/api (NestJS): auth, tenancy, RBAC,        │
            │ catálogo, integrações (segredos AES-GCM),      │
            │ incidentes, aprovações, relatórios, auditoria  │
            └──────┬──────────────────────────────┬─────────┘
                   │ BullMQ (Redis)               │ Postgres + pgvector
            ┌──────▼──────────────────────────────▼─────────┐
            │ apps/workers → apps/ai-engine (LangGraph)      │
            │  Investigation Graph ─► Validation Subgraph    │
            │  Recovery Approval Graph (interrupt/resume)    │
            │  Executor (código, não LLM) ─► Recovery MCP    │
            └──────┬────────────────────────────────────────┘
                   │ MCP stdio (somente leitura para agentes)
   observability · logs · deployment · database · github · sentry │ recovery (só executor)
                   │
            ┌──────▼──────── laboratório ───────────────────┐
            │ apps/demo-api (8 cenários reais) · Prometheus  │
            │ · Loki · Grafana · Postgres do lab             │
            └───────────────────────────────────────────────┘
```

Documentação detalhada:

| Tema | Documento |
|---|---|
| Arquitetura e fluxos | [`docs/architecture/overview.md`](docs/architecture/overview.md) |
| Agentes e grafos LangGraph | [`docs/agents/README.md`](docs/agents/README.md) |
| Servidores MCP e convenção de métricas | [`docs/mcp/README.md`](docs/mcp/README.md) |
| API REST/SSE | [`docs/api/README.md`](docs/api/README.md) (Swagger em `http://localhost:3000/docs`) |
| Modelo de segurança | [`docs/security/README.md`](docs/security/README.md) |
| Avaliação (metodologia e resultados) | [`docs/evaluation/README.md`](docs/evaluation/README.md) |
| Decisões de arquitetura | [`docs/decisions/`](docs/decisions/) |

## Requisitos

- Node.js ≥ 24 e pnpm 12 (via `corepack enable`)
- Docker com Compose v2+
- Porta **5433** livre para o Postgres; o compose não usa a 5432. Também precisam estar livres 6379, 9090, 3100, 3001, 3000, 4000 e 5173.

## Instalação

```bash
corepack enable
pnpm install
cp .env.example .env        # preencha os valores (veja abaixo)
docker compose up -d        # postgres+pgvector, redis, prometheus, loki, grafana
pnpm build
pnpm db:migrate && pnpm db:seed
```

### Configuração (`.env`)

O `.env.example` não traz nenhum valor secreto. O `.env` está no `.gitignore`. Os valores obrigatórios são:

| Variável | Como obter |
|---|---|
| `JWT_SECRET` | `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` |
| `ENCRYPTION_KEY` | 32 bytes em base64: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
| `LAB_ADMIN_TOKEN` | Qualquer valor aleatório longo. É o token que o Recovery MCP usa nos endpoints administrativos do laboratório. |
| `LLM_MODE` | `openrouter` (precisa de `OPENROUTER_API_KEY`) ou `rule-based` (modo controlado, sem LLM) |
| `OPENROUTER_MODEL` / `OPENROUTER_FALLBACK_MODELS` | Modelo principal e fallbacks (separados por vírgula), tentados em ordem pela OpenRouter |
| `OPENROUTER_PROVIDER_SORT` | Roteamento de provedor: `price`, `throughput` ou `latency` |
| `LLM_STRUCTURED_STRATEGY` | `provider` (JSON schema nativo) ou `tool` (para modelos sem suporte nativo) |

Variáveis opcionais:
- `OPENROUTER_API_KEY` e `OPENROUTER_MODEL`.
- `LANGSMITH_API_KEY`, para tracing.
- `GITHUB_TOKEN` e `SENTRY_AUTH_TOKEN`, usados só como padrão do seed.
- `INTEGRATION_ALLOWED_HOSTS` e `HEALTHCHECK_ALLOWED_HOSTS`, as allowlists de egress.

Sem credencial, a integração responde `not_configured` e nunca simula dados.

## Execução

Em terminais separados:

```bash
pnpm dev:demo      # laboratório :4000 (gera tráfego sintético ~6 req/s)
pnpm dev:api       # API :3000 (Swagger em /docs)
pnpm dev:workers   # filas BullMQ (investigação, recuperação, verificação, embeddings)
pnpm dev:web       # dashboard :5173
```

Usuários do seed:
- `owner@aiops.local`, `admin@aiops.local`, `responder@aiops.local` e `viewer@aiops.local`, todos na organização `aiops-lab`.
- `outsider@outra.local`, em outra organização.

A senha é `SEED_PASSWORD` (o padrão está documentado em `packages/database/prisma/seed.ts`). Ela serve **apenas para o laboratório local**.

## Uso (fluxo principal)

1. Ative uma falha real no laboratório:
   ```bash
   pnpm --filter @aiops/demo-api scenario list
   pnpm --filter @aiops/demo-api scenario deadlock on
   ```
   Cenários disponíveis: `http-500`, `slow-query`, `connection-pool`, `high-cpu`, `bad-deployment`, `dependency-timeout`, `deadlock` e `latency-degradation`.
2. Aguarde cerca de 1–2 min, até as métricas aparecerem no Prometheus.
3. Na UI (`http://localhost:5173`), entre como `owner@aiops.local` e crie um incidente para o serviço `demo-api`. Depois clique em **Iniciar investigação**.
4. Acompanhe ao vivo os agentes, as chamadas de ferramenta, as evidências e as hipóteses.
5. Se a causa raiz for confirmada, o plano de recuperação aparece com hash, riscos e pré-condições. Um OWNER ou ADMIN **aprova** ou **rejeita** o plano.
6. O worker revalida RBAC, expiração, hash e pré-condições. Em seguida executa via Recovery MCP, verifica as métricas e marca o incidente como `RESOLVED`.
7. O relatório pode ser exportado em Markdown pela página do incidente. A auditoria fica em **Auditoria**.

Para desligar todos os cenários: `pnpm --filter @aiops/demo-api scenario <id> off`.

## Testes e qualidade

```bash
pnpm lint && pnpm format:check
pnpm --filter @aiops/ai-engine test               # 28 testes unitários (autorização, validação, schemas, cripto, detectores)
pnpm --filter @aiops/api test                     # 13 testes de API (tenancy, RBAC, segredos, aprovações adulteradas/expiradas)
pnpm --filter @aiops/ai-engine test:integration   # 8 testes MCP contra o laboratório real (requer stack de pé)
pnpm test:e2e                                     # 5 testes Playwright (Edge; requer stack de pé)
pnpm eval                                         # avaliação dos 8 cenários + controle (~55 min)
```

## Estrutura

```
apps/        api · workers · ai-engine · demo-api · web
packages/    config · logger · shared-types · shared-schemas · database · observability
mcp-servers/ common · observability · logs · deployment · database · github · sentry · recovery
infrastructure/ prometheus · loki · grafana · postgres · redis
docs/        architecture · agents · mcp · api · security · evaluation · decisions
```

## Continuidade

`IMPLEMENTATION_PLAN.md`, `PROJECT_STATE.md` e `CONTINUATION.md` registram o progresso, as pendências e a forma de retomar o trabalho. `CLAUDE.md` traz as convenções para sessões futuras.
