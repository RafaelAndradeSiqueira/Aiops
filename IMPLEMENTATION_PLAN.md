# IMPLEMENTATION_PLAN — AIOps Commander

Legenda: ✅ concluído e verificado · 🟡 em andamento · ⬜ pendente · ⚠️ concluído com ressalvas

## Fase 0 — Inspeção e planejamento ✅
- ✅ Ambiente inspecionado; versões estáveis consultadas no npm (2026-12-05); CLAUDE.md, ADR-001..004, `git init`.

## Fase 1 — Fundação ✅ (lint/prettier ⬜)
- ✅ Workspace pnpm, tsconfig base, compose (pgvector:pg17 5433, redis, prometheus, loki, grafana), Prisma 7 (15 entidades, pgvector + HNSW), pacotes compartilhados.
- ✅ Seed (orgs `aiops-lab` e `outra-org`, 4 papéis + usuário de outra org, projeto/serviço `demo-api`, integrações do lab com segredos criptografados).
- ✅ ESLint (flat) e Prettier configurados e aplicados.

## Fase 2 — Laboratório ✅
- ✅ demo-api com 8 cenários reais, métricas Prometheus, logs no Loki, registro de deployments, endpoints de recuperação (token admin).

## Fase 3 — MCPs ✅
- ✅ 7 servidores stdio + `mcp-common`; teste de integração real (8 testes) incl. bloqueio de bypass de escopo PromQL.

## Fase 4 — Motor de IA ✅ (⚠️ sem execução com OpenRouter: sem chave disponível)
- ✅ LlmClient (openrouter | rule-based), Budget, agentes, 3 grafos, hub MCP, evidências com `<untrusted_data>`.
- ⚠️ Modo OpenRouter implementado mas não exercitado (sem `OPENROUTER_API_KEY`).

## Fase 5 — Persistência e memória ✅
- ✅ PrismaEngineRepository, PostgresSaver (schema `langgraph`), retomada por checkpoint, memória pgvector (apenas incidentes resolvidos e verificados).

## Fase 6 — API, workers, aprovação e recuperação ✅
- ✅ API NestJS (auth, tenancy, RBAC, catálogo, integrações com allowlist de egress, incidentes, investigações + SSE, aprovações, relatórios JSON/Markdown, auditoria, health, /metrics, Swagger).
- ✅ Workers BullMQ (investigação com retry via checkpoint, recuperação, verificação tardia, embeddings, DLQ, reconciliador de decisões).
- ✅ E2E manual real (2026-12-05): cenário `bad-deployment` → diagnóstico `deployment_regression` → plano rollback v1.3.2 → aprovação OWNER → execução → verificação (erro 5xx 0%) → incidente RESOLVED → embedding indexado.
- ✅ Testes: 28 unitários (ai-engine), 13 de API (tenancy/RBAC/aprovações), 8 integração MCP.

## Fase 7 — Frontend ✅ (fluxo completo deadlock validado pela UI)
React/Vite: dashboard, catálogo, integrações, incidentes, investigação ao vivo (SSE), evidências, hipóteses, aprovações, relatórios.

## Fase 8 — Testes, avaliação e entrega ✅ (⚠️ avaliação apenas em modo rule-based)
- ✅ Testes: unitários 28, API 13, integração MCP 8, Playwright 5 (Edge); lint/prettier/build ok (2026-12-07).
- ✅ Avaliação `pnpm eval` (rule-based, 8 cenários + controle) versionada em `docs/evaluation/` com interpretação em `RESULTS.md`.
- ✅ Documentação: README, docs/architecture, agents, mcp, api, security, evaluation; relatório final `docs/RELATORIO_FINAL.md`.
- ⬜ (bloqueado por credencial) Avaliação em modo OpenRouter.

## Fase 9 — Padrão LangChain/LangGraph/OpenRouter da referência ✅
- `ModelConfig` + `OpenRouterService` (fallback de modelos, roteamento de provedor, `createAgent` + `providerStrategy`).
- Prompts versionados em `prompts/v1` (JSON + schema co-localizado).
- Grafos em `graph/<nome>/{state,graph}.ts` + `nodes/*Node.ts`, estado zod com `registry`.
- `langgraph.json` + `graph/factory.ts` para o LangGraph Studio.
- ⚠️ O modo OpenRouter segue sem execução real (sem chave).

## Problemas encontrados
- pnpm 12 ignora build scripts → `allowBuilds` (inclui `@scarf/scarf: false`).
- Porta 5432 ocupada → compose publica 5433.
- BullMQ 6 não aceita `:` em jobId → ids com `-`.
- Grafo de aprovação invocado dentro de nó do grafo de investigação propagava o `interrupt()` ao pai → agora iniciado pelo engine após o grafo terminar (`ensureApproval`, idempotente).
- Decisão gravada sem job enfileirado → reconciliador nos workers (padrão outbox).
- demo-api caía com erro `57P01` emitido por cliente retirado do pool sem listener → handler por cliente (2026-12-07).
- Checagem de estabilidade tardia ignorava 409 → passa a contar 5xx+409 (2026-12-07).
