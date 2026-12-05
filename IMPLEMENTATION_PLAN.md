# IMPLEMENTATION_PLAN — AIOps Commander

Legenda: ✅ concluído e verificado · 🟡 em andamento · ⬜ pendente · ⚠️ concluído com ressalvas

## Fase 0 — Inspeção e planejamento ✅
- ✅ Inspeção: diretório vazio; Node 24.21, pnpm 12.26 (corepack), Docker 29.6, Postgres local ocupando 5432.
- ✅ Versões estáveis consultadas no npm (2026-12-05) — ver ADRs.
- ✅ CLAUDE.md, ADR-001..004, arquivos de continuidade, `git init`.

## Fase 1 — Fundação 🟡
- ✅ pnpm workspace, `tsconfig.base.json`, `.gitignore`, `.env.example`, `.env` local (gerado com segredos aleatórios, não versionado).
- ✅ docker-compose: pgvector/pg17 (5433, pg_stat_statements), redis 7.4, prometheus, loki, grafana (datasources provisionados). Banco `aiops_lab` + roles `lab_app` e `aiops_readonly` (pg_monitor, read-only).
- ✅ Prisma 7.10.1: schema com as 15 entidades, migration `init` + pgvector + índice HNSW aplicada.
- ✅ Pacotes `config`, `logger`, `shared-types`, `shared-schemas`, `database`, `observability` compilando.
- ⬜ Seed (org/usuários/projeto/serviço/integrações do laboratório).
- ⬜ Lint/prettier configurados.
**Aceite:** infra saudável (`docker compose ps`), `pnpm build` OK, `pnpm db:migrate` OK.

## Fase 2 — Laboratório e observabilidade ⬜
demo-api (NestJS) com 8 cenários (`/lab/scenarios/:id/enable|disable`), pino→Loki, prom-client `/metrics`, OTel (OTLP opcional), Sentry (opcional), registro de deployments.
**Aceite:** ativar cenário gera métricas no Prometheus e logs no Loki consultáveis.

## Fase 3 — MCPs ⬜
Servidores observability, logs, github, sentry, database, deployment, recovery + adaptadores + testes contra o lab.

## Fase 4 — Motor de IA ⬜
Provedor OpenRouter, LangSmith, agentes (Supervisor, 4 investigadores, Root Cause, Recovery Planner), 3 grafos.

## Fase 5 — Persistência e memória ⬜
## Fase 6 — Aprovação e recuperação ⬜
## Fase 7 — Frontend ⬜
## Fase 8 — Testes, avaliação e entrega ⬜

## Decisões
Ver `docs/decisions/` (ADR-001 ESM, ADR-002 TS 6, ADR-003 Prisma+pgvector, ADR-004 MCP/aprovação).

## Problemas encontrados
- pnpm 12 ignora build scripts por padrão → `allowBuilds` em `pnpm-workspace.yaml`.
- Porta 5432 ocupada por Postgres local → compose publica 5433.
