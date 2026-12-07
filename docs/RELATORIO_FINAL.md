# Relatório técnico final — AIOps Commander

Data: 2026-12-07. Estado do código: branch `main` (ver `git log`). Documentação complementar: [`README.md`](../README.md) e [`docs/`](.).

> **Resumo honesto:**
> - O sistema está implementado de ponta a ponta e roda localmente com Docker Compose.
> - O fluxo completo foi validado contra falhas reais do laboratório: investigação → causa raiz → plano → aprovação humana → execução → verificação → auditoria.
> - **Todas as execuções usaram `LLM_MODE=rule-based`**, um modo determinístico sem LLM. Não havia `OPENROUTER_API_KEY` disponível, então o modo OpenRouter está implementado mas **nunca foi executado**.
> - Por isso não existe neste repositório nenhuma métrica de precisão de um modelo de IA.

---

## 1. O que foi desenvolvido

| Módulo | Funcionalidades |
|---|---|
| **API** (`apps/api`, NestJS 12) | Autenticação JWT (login e registro); organizações e membros com hierarquia de papéis; RBAC por permissão; projetos e serviços; integrações com segredos AES-256-GCM, allowlist de egress e probe de conectividade; incidentes; investigações (enfileiramento idempotente, 409 se já houver uma ativa); eventos ao vivo via SSE; aprovações com verificação de hash e expiração; relatórios (dashboard com MTTR e relatório por incidente em JSON ou Markdown); auditoria; `/health`; `/metrics`; Swagger em `/docs`; rate limit; filtro global de exceções sem vazamento de stack. |
| **Workers** (`apps/workers`, BullMQ 6) | Filas `investigation` (retry retomando do checkpoint), `recovery-execution` (retoma o grafo de aprovação), `post-recovery-verification` (checagem de estabilidade tardia), `embeddings` (memória) e `dead-letter`. Reconciliador outbox das decisões. Desligamento gracioso. |
| **Motor de IA** (`apps/ai-engine`) | `LlmClient` com dois modos (OpenRouter e rule-based); `Budget` de chamadas, tokens e custo; 7 agentes; 3 grafos LangGraph (investigação, validação, aprovação de recuperação); hub MCP por investigação; registro de evidências com delimitação de dados não confiáveis; memória de incidentes com pgvector; executor de recuperação com revalidação; harness de avaliação. |
| **MCP** (`mcp-servers/*`) | 7 servidores stdio (observability, logs, deployment, database, github, sentry, recovery) com 25 ferramentas e um contrato comum (envelope, timeout, auditoria, sanitização e escopo por organização). |
| **Laboratório** (`apps/demo-api`) | Serviço "loja" com Postgres próprio, tráfego sintético (cerca de 6 req/s), métricas RED no Prometheus e logs JSON no Loki. **8 cenários de falha reais**, ativados por flag e não simulados no dado: exceção HTTP 500, consulta lenta sem índice, vazamento de conexões, CPU elevada, regressão de deploy v1.4.0, timeout de dependência, deadlock real no Postgres e degradação progressiva de latência. Registro de deployments e endpoints administrativos de recuperação protegidos por token. |
| **Frontend** (`apps/web`, React 19 e Vite) | Login; dashboard; catálogo (projetos e serviços); integrações (sem exibir segredos); incidentes (lista, criação, detalhe, exportação Markdown); investigação ao vivo (feed SSE, agentes, chamadas de ferramenta, evidências com fonte, hipóteses ranqueadas, diagnóstico); aprovações (aprovar ou rejeitar com hash e riscos); auditoria. Badge do modo de LLM. |
| **Pacotes** | `config` (env validado com Zod), `logger` (pino com redaction e `scrubSecrets`), `shared-types` (papéis, permissões, estados, eventos), `shared-schemas` (contratos Zod de agentes e planos, catálogo fechado, hash canônico, allowlists), `database` (Prisma 7, adapter-pg, pgvector, cripto), `observability` (OpenTelemetry). |
| **Infraestrutura** | `docker-compose.yml` com Postgres 17 e pgvector (5433), Redis 7, Prometheus, Loki e Grafana (3001, datasources provisionados). |

## 2. Arquitetura final

Detalhes em [`docs/architecture/overview.md`](architecture/overview.md).

- **Comunicação:**
  - O browser fala com a API por REST e SSE (JWT e `X-Organization-Id`).
  - A API persiste no Postgres e enfileira jobs no Redis (BullMQ).
  - Os workers consomem as filas e chamam o motor de IA, que é uma biblioteca.
  - O motor abre sessões MCP stdio por investigação, injetando só as integrações da organização.
  - Os MCPs consultam Prometheus, Loki, o Postgres do laboratório, o registro de deployments, GitHub e Sentry.
  - Os eventos do motor são publicados no Redis pub/sub, e a API os repassa por SSE.
- **Coordenação pelo LangGraph:**
  - O **Investigation Graph** carrega o contexto, incluindo a memória de incidentes semelhantes. O Supervisor planeja e os especialistas rodam em paralelo (`Send`). O Root Cause Analyst correlaciona os relatórios.
  - O **Validation Subgraph**, determinístico, descarta evidências inexistentes, calcula cobertura e score e exige margem mínima.
  - Se a evidência for insuficiente, o grafo reinvestiga até `INVESTIGATION_MAX_ITERATIONS` vezes. Se ainda faltar evidência, o resultado é inconclusivo e **não há plano**.
  - Com diagnóstico conclusivo, o Recovery Planner gera o plano. O engine então inicia o **Recovery Approval Graph**, que valida as operações, avalia o risco, cria a aprovação e pausa com `interrupt()` persistido no `PostgresSaver`.
  - A decisão humana, registrada pela API, enfileira o job que retoma o grafo com `Command({resume})`. O grafo revalida, executa, verifica e audita.
- **Confiabilidade:**
  - checkpoints no Postgres (retomada após falha do worker);
  - jobIds determinísticos;
  - reconciliador de decisões sem job;
  - fila dead-letter;
  - verificação imediata (até N tentativas) e verificação de estabilidade cerca de 5 min depois.

## 3. Agentes

Detalhes em [`docs/agents/README.md`](agents/README.md).

| Agente | Responsabilidade |
|---|---|
| Supervisor | Planeja a investigação: quais especialistas e com quais objetivos. |
| Log Analyst | Logs (Loki) e issues (Sentry): padrões de erro, stack traces, picos. |
| Metrics Analyst | Métricas RED, saturação e comparação de janelas (Prometheus). |
| Deployment Analyst | Deployments, commits e PRs recentes. |
| Database Analyst | Conexões, consultas lentas, locks e métricas do Postgres (somente leitura). |
| Root Cause Analyst | Correlaciona os relatórios, propõe hipóteses com evidências pró e contra citadas por ID e pede mais investigação quando necessário. |
| Recovery Planner | Monta o plano **apenas** com operações do catálogo fechado, incluindo pré-condições, riscos e verificações. |

**Colaboração:** os especialistas não conversam entre si. Cada um devolve um `AgentResult` validado por Zod, com findings ancorados em IDs de evidência reais. O Root Cause Analyst recebe todos os relatórios dentro de `<untrusted_data>`. O subgrafo de validação, que é código, decide se o diagnóstico é conclusivo. Nenhum agente tem acesso a ferramentas de escrita.

## 4. MCPs

Detalhes e convenção de métricas em [`docs/mcp/README.md`](mcp/README.md).

| Servidor | Ferramentas | Integração | Estado no ambiente local |
|---|---|---|---|
| observability | query_metrics, get_service_metrics, compare_metric_windows, get_service_availability | Prometheus | funcional (testado) |
| logs | search_logs, get_log_context, aggregate_errors | Loki | funcional (testado) |
| deployment | get_deployment_history, get_deployment_details, compare_deployments | registro do laboratório | funcional (testado) |
| database | get_connection_stats, get_slow_queries, get_database_metrics, get_database_locks | Postgres (role somente leitura) | funcional (testado) |
| github | get_recent_commits, get_commit_changes, get_pull_request, get_recent_deployments | GitHub REST | **aguarda credencial** (`not_configured` testado) |
| sentry | get_error_details, search_issues, get_issue_events | Sentry REST | **aguarda credencial** (`not_configured` testado) |
| recovery | disable_feature_flag, rollback_deployment, reset_connection_pool, cancel_blocking_queries | endpoints administrativos do laboratório | funcional, **só para o executor** |

## 5. Banco de dados

Prisma 7 com `@prisma/adapter-pg`. Migrations em `packages/database/prisma/migrations`. A extensão pgvector e o índice HNSW são criados no SQL da migration. São 16 entidades:

- **Tenancy:** `Organization` 1–N `OrganizationMember` N–1 `User`. O membro tem papel `OWNER`, `ADMIN`, `RESPONDER` ou `VIEWER`.
- **Catálogo:** `Organization` 1–N `Project` 1–N `Service`. O serviço tem ambiente, `healthUrl` e telemetria (por exemplo, `prometheusJob`). `Organization` 1–N `Integration` (provider, config, `secrets_encrypted`, status).
- **Incidentes:**
  - `Service` 1–N `Incident` 1–N `Investigation`.
  - `Investigation` 1–N `AgentExecution` (agente, status, tool calls, tokens), 1–N `Evidence` (provider, resource, `sourceReference`, hash, conteúdo) e 1–N `Hypothesis` (score, cobertura, rank, status, evidências pró e contra).
  - `Investigation` 1–N `RecoveryPlan`, versionado com `@@unique([investigationId, version])` e com `planHash`.
  - `RecoveryPlan` 1–N `Approval` (hash, versão, serviço, ambiente, `operationParams`, `expiresAt`, decisor).
  - `Incident` 1–N `IncidentHistory` (linha do tempo).
- **Auditoria:** `AuditLog` (ator, ação, recurso, dados), indexado por organização e data e por recurso.
- **Memória:** `IncidentEmbedding`, uma por incidente, com `embedding vector(1536)` e índice HNSW por distância de cosseno.
  - Só é indexado incidente **resolvido com causa confirmada e recuperação verificada**, pela fila `embeddings` depois de `RESOLVED`.
  - A busca (`recallSimilarIncidents`) filtra por organização e pelo mesmo modelo de embedding, retorna até 3 resultados com similaridade ≥ 0,15 e entra no prompt como contexto auxiliar, **não como evidência**.
  - Provedores: `local-hash`, um vetor léxico determinístico com feature hashing, sem custo e sem semântica real; ou `openrouter` (modelo de embeddings via API, não exercitado).
- **Checkpoints do LangGraph:** ficam no schema `langgraph`, gerenciado pelo `PostgresSaver`.

## 6. Segurança

Detalhes em [`docs/security/README.md`](security/README.md).

- **Multi-tenancy:**
  - O `organizationId` vem do header, validado contra a membership do usuário autenticado, e nunca do corpo da requisição.
  - Toda query filtra por ele, e um recurso de outra organização retorna 404.
  - Os MCPs recebem só as credenciais e os serviços da organização, e o PromQL tem escopo obrigatório por `job`.
- **RBAC:** permissões por papel (`shared-types`), hierarquia que impede escalada e ao menos um OWNER sempre garantido.
- **Credenciais:**
  - Só existem no `.env` (que está no `.gitignore`; o `.env.example` não traz valores) ou na tabela de integrações com AES-256-GCM.
  - A API nunca retorna segredos e o logger aplica redaction.
  - Trocar o endpoint de uma integração exige reenviar todos os segredos.
  - Há allowlists de egress e de health check contra SSRF.
- **Aprovação humana:**
  - O LLM só propõe operações de um catálogo fechado, com schema estrito.
  - O hash SHA-256 canônico cobre organização, serviço, ambiente, plano, versão e passos.
  - A API valida status, expiração, papel e hash recalculado.
  - O worker revalida tudo no momento da execução, incluindo o papel atual do aprovador e a versão mais recente do plano.
  - O Recovery MCP fica fora do alcance dos agentes e exige `approvalId` e `planHash`.
  - Cada passo é auditado.

## 7. Como instalar

```bash
git clone <repo> aiops && cd aiops
corepack enable                 # pnpm 12
pnpm install
cp .env.example .env            # preencher (seção 8)
docker compose up -d            # postgres:5433, redis:6379, prometheus:9090, loki:3100, grafana:3001
pnpm build
pnpm db:migrate
pnpm db:seed
```

## 8. Como configurar

Todas as variáveis estão em `.env.example`, com comentários:

| Grupo | Variáveis | Observação |
|---|---|---|
| Núcleo | `NODE_ENV`, `LOG_LEVEL`, `DATABASE_URL`, `REDIS_URL` | O Postgres do compose está na porta **5433**. |
| Segurança | `JWT_SECRET`, `JWT_EXPIRES_IN`, `ENCRYPTION_KEY` (32 bytes base64), `WEB_ORIGIN`, `HEALTHCHECK_ALLOWED_HOSTS`, `INTEGRATION_ALLOWED_HOSTS` | Os comandos para gerar as chaves estão no `.env.example`. |
| API | `API_PORT` | Padrão 3000. |
| OpenRouter | `LLM_MODE` (`openrouter` ou `rule-based`), `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `OPENROUTER_BASE_URL`, `LLM_TIMEOUT_MS`, `LLM_MAX_RETRIES` | Sem chave, use `rule-based`. A UI indica o modo. |
| Limites | `INVESTIGATION_MAX_ITERATIONS`, `INVESTIGATION_MAX_LLM_CALLS`, `INVESTIGATION_MAX_TOKENS`, `AGENT_MAX_TOOL_CALLS` | Orçamento por investigação. |
| Custo (opcional) | `LLM_PRICE_PER_MTOK_INPUT`, `LLM_PRICE_PER_MTOK_OUTPUT` | Sem esses valores, o custo não é calculado (nunca é inventado). |
| Embeddings | `EMBEDDINGS_PROVIDER` (`local-hash` ou `openrouter`), `EMBEDDINGS_MODEL` | — |
| LangSmith | `LANGSMITH_API_KEY`, `LANGCHAIN_TRACING_V2`, `LANGCHAIN_ENDPOINT`, `LANGCHAIN_PROJECT` | O tracing só é ativado com chave. |
| Laboratório | `DEMO_API_PORT`, `DEMO_API_URL`, `LAB_DATABASE_URL`, `LAB_READONLY_DATABASE_URL`, `LAB_ADMIN_TOKEN`, `LOKI_URL`, `PROMETHEUS_URL`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `SENTRY_DSN` | `LAB_ADMIN_TOKEN` é obrigatório para a recuperação. |
| Integrações | `GITHUB_TOKEN`, `SENTRY_AUTH_TOKEN` | Usadas só como padrão do seed. Integrações reais são cadastradas por organização na UI ou na API. |
| Workers | `APPROVAL_TTL_MINUTES`, `WORKER_INVESTIGATION_CONCURRENCY`, `VERIFICATION_ATTEMPTS`, `VERIFICATION_INTERVAL_MS`, `STABILITY_CHECK_DELAY_MS` | Opcionais, com padrões. |

## 9. Como executar

```bash
docker compose up -d           # infraestrutura
pnpm dev:demo                  # laboratório :4000 (+ tráfego sintético)
pnpm dev:api                   # backend :3000 (Swagger /docs)
pnpm dev:workers               # workers + agentes (LangGraph roda dentro dos workers)
pnpm dev:web                   # frontend :5173
```

O Grafana fica em `http://localhost:3001`. Os datasources Prometheus e Loki vêm provisionados, mas nenhum dashboard é versionado: a exploração é feita via *Explore*.

## 10. Como utilizar

1. **Login:** acesse `http://localhost:5173` com `owner@aiops.local` e a senha do seed.
2. **Criar projeto:** em *Catálogo*, preencha o campo "Novo projeto" (o seed já cria o projeto e o serviço `demo-api`).
3. **Cadastrar serviço:** em *Catálogo → Cadastrar serviço*, informe ambiente, `healthUrl` (de host permitido) e telemetria (`prometheusJob`). As integrações ficam em *Integrações*, e os segredos são cifrados e nunca exibidos.
4. **Ativar cenário:** `pnpm --filter @aiops/demo-api scenario deadlock on`. Aguarde de 1 a 2 min.
5. **Iniciar investigação:** em *Incidentes → Novo incidente* (serviço `demo-api`, descrição livre), clique em **Abrir incidente** e depois em **Iniciar investigação**.
6. **Acompanhar agentes:** a página da investigação mostra o feed SSE ao vivo (plano do supervisor, agentes iniciando e concluindo, cada chamada de ferramenta com status e duração).
7. **Consultar evidências:** cada evidência mostra provider, recurso, `sourceReference` (a query PromQL ou LogQL exata) e conteúdo.
8. **Ver a causa raiz:** hipóteses ranqueadas com score, cobertura, evidências pró e contra e status (`MOST_LIKELY`, `CANDIDATE` ou `REJECTED`), mais o diagnóstico com explicação e limitações.
9. **Aprovar ou rejeitar:** o plano mostra passos, riscos, pré-condições, verificações, hash e expiração. Um OWNER ou ADMIN aprova ou rejeita. RESPONDER e VIEWER veem só o aviso "Somente OWNER/ADMIN podem decidir", e a API também recusa a decisão deles. Ao aprovar, o worker revalida, executa, verifica e o incidente passa a `RESOLVED`.
10. **Resultado e auditoria:** o detalhe do incidente traz a linha do tempo e o relatório em Markdown. A página *Auditoria* (OWNER e ADMIN) lista cada decisão, passo executado e verificação.

**Fluxos verificados manualmente contra o laboratório real:**
- **Via API:** `bad-deployment` → diagnóstico `deployment_regression` → plano `rollback_deployment v1.3.2` → aprovação do OWNER → execução → verificação (taxa de erro 5xx de 0%) → `RESOLVED` → embedding indexado.
- **Via UI:** `deadlock` → diagnóstico `database_lock` → plano `disable_feature_flag{deadlock}` → aprovação → `RESOLVED`.

## 11. Como testar

Comandos e resultados **efetivamente obtidos em 2026-12-07**:

| Comando | Escopo | Resultado |
|---|---|---|
| `pnpm build` | compila todos os pacotes, MCPs e apps | ✅ exit 0 |
| `pnpm lint` | ESLint (flat config, typescript-eslint) | ✅ sem erros |
| `pnpm format:check` | Prettier | ✅ |
| `pnpm --filter @aiops/ai-engine test` | 28 testes unitários: autorização de execução (hash, expiração, papel atual, org, versão, catálogo), subgrafo de validação (evidência inventada, empate, contra-evidência), delimitação de dados não confiáveis, allowlist de ferramentas e limite de chamadas, schemas, allowlists de egress, AES-GCM, detectores rule-based | ✅ **28/28** |
| `pnpm --filter @aiops/api test` | 13 testes de API (supertest, Postgres real): login, token adulterado, whitelist, tenancy (outra org, 404, `organizationId` no corpo), RBAC (VIEWER, RESPONDER), segredos nunca retornados, troca de endpoint exige segredos, aprovação com hash adulterado, expirada e de outra org | ✅ **13/13** |
| `pnpm --filter @aiops/ai-engine test:integration` | 8 testes MCP contra o laboratório real (Prometheus, Loki, Postgres, deployments), bloqueio de PromQL fora do escopo, `not_configured` de GitHub e Sentry, validação Zod | ✅ **8/8** |
| `pnpm test:e2e` | 5 testes Playwright (Edge): login inválido, OWNER abre incidente, VIEWER sem ações de escrita, integrações sem segredos, investigação exibe modo controlado e diagnóstico | ✅ **5/5** |
| `pnpm eval` | 8 cenários + controle, modo rule-based | ver abaixo |

**Avaliação** (modo `rule-based`; interpretação completa em [`docs/evaluation/RESULTS.md`](evaluation/RESULTS.md)):

| Execução | Acurácia da causa raiz | Falsos positivos | Plano correto | Controle |
|---|---|---|---|---|
| 2, laboratório limpo (referência) | **5/8 (63%)** | **0** | 5/8 | ✅ inconclusivo |
| 1, contaminada | 5/8 (63%) | 3 | 5/8 | ❌ falso positivo |

- **Na execução 2:**
  - Acertou `http-500`, `connection-pool`, `bad-deployment`, `dependency-timeout` e `deadlock`.
  - `slow-query`, `high-cpu` e `latency-degradation` saíram **inconclusivos e sem plano**: os sinais ficaram abaixo dos limiares dos detectores, e as causas estão documentadas.
- **A execução 1 revelou:**
  - um erro de procedimento: o controle rodou cerca de 2,5 min depois de um cenário ativo;
  - um **bug real na operação `reset_connection_pool`**: as conexões vazadas continuavam abertas no Postgres. Foi corrigido e verificado.
- **Os números não foram ajustados**, e os detectores não foram retocados depois dos resultados.

**Fluxos E2E reais** (manuais, contra o laboratório): `bad-deployment` via API e `deadlock` via UI, ambos até `RESOLVED` com verificação por métricas. Verificação manual adicional em 2026-12-07:
- o demo-api sobrevive a `pg_terminate_backend` de conexões em uso;
- o reset do pool encerra as conexões vazadas.

## 12. Limitações

**Integrações que dependem de credenciais** (implementadas; sem credencial, retornam `not_configured` explicitamente):
- OpenRouter: agentes LLM reais e embeddings semânticos.
- LangSmith: tracing.
- GitHub.
- Sentry.
- OTLP: exportação de traces do demo-api.

**Limitações conhecidas:**
1. **O modo OpenRouter nunca foi executado.** Prompts, tool calling e saída estruturada com um LLM real não foram validados. A resistência a prompt injection diante de um LLM real **não foi medida**.
2. **O modo rule-based é heurístico** e foi escrito conhecendo os cenários do laboratório. Os resultados dele não generalizam.
3. **A avaliação tem uma execução por caso**, sem intervalos de confiança. Os detectores rule-based usam médias de janelas de 10 min e limiares fixos e não detectaram `slow-query`, `high-cpu` e `latency-degradation` com 90 s de aquecimento. O controle negativo é sensível a incidentes encerrados há menos de cerca de 3 min.
4. **A verificação pós-recuperação é genérica**: taxa de erro (5xx e 409), p95 e health, tanto na imediata quanto na tardia (cerca de 5 min). Ela não confere sinais específicos da categoria, como o pool em uso no vazamento de conexões.
5. **Os nomes das flags do laboratório** aparecem nas evidências e facilitam o planejamento.
6. **`pg_stat_statements` é cumulativo** entre cenários.
7. **Token na query string do SSE** e token do frontend em `sessionStorage`, sem CSP.
8. **O probe de integração gera egress real** para hosts da allowlist.
9. **O commit `e797eea` contém `tmp-e2e.env`** (JWT local de 8 h, já expirado). O histórico não foi reescrito, porque o repositório não tem remoto. Rotacione o `JWT_SECRET` local antes de publicar.
10. **Embeddings `local-hash`** são léxicos, não semânticos.
11. **Não implementados:** MFA, SSO, recuperação de senha, convites por e-mail, notificações (Slack, PagerDuty), cancelamento de investigação pela UI e fila `reports` (os relatórios são gerados de forma síncrona).
12. **A recuperação só atua no laboratório.** As operações do catálogo chamam endpoints do demo-api. Integrar um sistema real exige adaptadores de recuperação próprios, como Kubernetes ou um provedor de feature flags.

## 13. Próximos passos

1. **Executar e avaliar com OpenRouter:** rodar `pnpm eval` com 2 ou 3 modelos, com repetições (n ≥ 5 por cenário), e publicar acurácia com intervalos de confiança, tokens e custo.
2. **Bateria adversarial de prompt injection:** logs e commits com instruções maliciosas, medindo se algum plano sai do esperado.
3. **SSE com ticket de uso único** e cookie `HttpOnly`, mais CSP no frontend.
4. **Adaptadores reais de recuperação** (Kubernetes rollout undo, LaunchDarkly/Unleash, PgBouncer), mantendo o catálogo fechado e a aprovação por hash.
5. **Verificação orientada à categoria:** por exemplo, o pool em uso no vazamento e os locks no deadlock, além da taxa de erro genérica.
6. **Ingestão de alertas** (Alertmanager e webhooks) para abrir incidentes automaticamente, com deduplicação.
7. **Memória semântica real** (embeddings OpenRouter) e feedback do operador sobre o diagnóstico, para calibrar os limiares do subgrafo de validação.
8. **Notificações e on-call** (Slack, e-mail), SSO/OIDC e MFA.
9. **Dashboards Grafana versionados** para o laboratório e para a própria plataforma (filas, duração de investigação, custo).
10. **Testes de carga** dos workers e testes de caos (queda do Redis ou do Postgres durante a execução).

## 14. Estado final

| Item | Estado |
|---|---|
| Fases concluídas | 0 a 8: fundação, laboratório, MCPs, motor de IA, persistência e memória, API/workers/aprovação, frontend, testes, avaliação e documentação |
| Fases pendentes | Avaliação em modo OpenRouter, bloqueada por falta de credencial |
| Testes aprovados | 28 unitários, 13 de API, 8 de integração MCP e 5 E2E: **54/54** |
| Testes reprovados | nenhum |
| Build | ✅ `pnpm build`, lint e Prettier ok |
| Integrações funcionais (testadas com o laboratório) | Prometheus, Loki, Postgres (somente leitura), registro de deployments, Recovery do laboratório, pgvector (memória com `local-hash`), Grafana (datasources), Redis/BullMQ, SSE |
| Integrações que aguardam credenciais | OpenRouter (LLM e embeddings), LangSmith, GitHub, Sentry, OTLP |
| Avaliação | rule-based: 5/8 corretos, 0 falsos positivos com o laboratório limpo. **Nenhuma métrica de LLM.** |
| Documentação | README, `docs/architecture`, `docs/agents`, `docs/mcp`, `docs/api`, `docs/security`, `docs/evaluation`, ADR-001..004, arquivos de continuidade |
