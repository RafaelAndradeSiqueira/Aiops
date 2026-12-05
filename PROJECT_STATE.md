# PROJECT_STATE — AIOps Commander

Atualizado: 2026-12-05

## Estado atual
- Fases 0–6 concluídas (ver IMPLEMENTATION_PLAN.md). Último commit relevante: workers + correção do grafo de aprovação.
- Fluxo completo verificado manualmente contra o laboratório real em `LLM_MODE=rule-based` (modo controlado, sem LLM).
- Sem `OPENROUTER_API_KEY` no ambiente: o modo OpenRouter nunca foi executado; nenhuma métrica de precisão de LLM existe.

## O que roda
- `docker compose up -d` (postgres 5433, redis, prometheus, loki, grafana 3001).
- demo-api :4000, API :3000 (Swagger `/docs`), workers (sem porta).
- Seed: `owner|admin|responder|viewer@aiops.local`, `outsider@outra.local`, senha `SEED_PASSWORD` (padrão do seed, apenas para o laboratório local).

## Testes existentes
- `apps/ai-engine/test/mcp-lab.integration.test.ts` (8 testes, requer lab rodando) — passando.
- Unitários 28, API 13, Playwright 5 — todos passando em 2026-12-05.

## Pendências conhecidas
- Aprovação `4fcc8b40…` (primeira execução, antes da correção) ficou REJECTED com plano PENDING_APPROVAL; job na DLQ. Artefato do bug corrigido, só no banco local.
- Pendentes: resultado da avaliação, docs finais, relatório final.
