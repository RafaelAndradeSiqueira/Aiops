# PROJECT_STATE — AIOps Commander

Atualizado: 2026-12-07

## Estado atual
- **Fase atual:** 8 (testes, avaliação e entrega). As fases 0–7 estão concluídas (ver IMPLEMENTATION_PLAN.md).
- **Última tarefa concluída:** remoção dos comentários do código TS/TSX (mantidos só os shebangs dos MCPs). Antes: consumo de LangChain/LangGraph/OpenRouter adaptado ao padrão do projeto de referência `03-medical-appointment-template` (`config.ts`, `services/openRouterService.ts`, `prompts/v1/`, `graph/*` com estado zod e nós em fábricas, `langgraph.json`). Ver `docs/agents/LLM_E_LANGGRAPH.md`.
- **Antes disso:** documentação final (README e docs/*) e relatório final (`docs/RELATORIO_FINAL.md`).
- **Correções de 2026-12-07:**
  - crash do demo-api com `57P01` (handler de erro em clientes retirados do pool);
  - checagem de estabilidade tardia passa a contar 409;
  - `reset_connection_pool` passa a destruir as conexões vazadas.
- **Avaliação rule-based** (`docs/evaluation/RESULTS.md`):
  - execução 2, laboratório limpo: 5/8 corretos, 0 falsos positivos, controle correto;
  - execução 1, contaminada: revelou um bug no `reset_connection_pool` do laboratório, já corrigido.
- O fluxo completo foi verificado contra o laboratório real em `LLM_MODE=rule-based` (modo controlado, sem LLM): `bad-deployment` via API e `deadlock` via UI.
- Sem `OPENROUTER_API_KEY`: o modo OpenRouter nunca foi executado e não existe métrica de precisão de LLM.

## O que roda
- `docker compose up -d`: postgres 5433, redis, prometheus, loki, grafana 3001.
- demo-api :4000, API :3000 (Swagger `/docs`), workers (sem porta), web :5173.
- Seed: `owner|admin|responder|viewer@aiops.local` e `outsider@outra.local`. A senha é `SEED_PASSWORD` (padrão do seed, apenas para o laboratório local).

## Testes (última execução: 2026-12-07)
- Unitários ai-engine: 36/36 (inclui o grafo de investigação completo com `Send`, o `OpenRouterService` sem rede e a contabilização de tokens de chamadas que falham).
- API: 13/13.
- Integração MCP: 8/8, contra o laboratório real.
- Playwright: 5/5 (Edge).
- Lint e Prettier: limpos.
- Build: ok.

## Decisões importantes
- ADR-001..004.
- O grafo de aprovação é iniciado pelo engine após o grafo de investigação (`ensureApproval`), nunca dentro de um nó.
- Reconciliador outbox para decisões sem job.
- Allowlist de egress para integrações.

## Erros conhecidos / pendências
- Aprovação `4fcc8b40…` (primeira execução, antes de uma correção) ficou REJECTED com o plano em PENDING_APPROVAL e o job na DLQ. É um artefato de bug já corrigido e só existe no banco local.
- Limitações: ver `docs/RELATORIO_FINAL.md` §12.
