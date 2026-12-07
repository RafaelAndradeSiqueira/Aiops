# Progresso da simplificação

Retomada: continue da primeira fase sem `[x]`.

## Arquivos .ts/.tsx e linhas por pacote

| Pacote | Antes | Depois |
|---|---|---|
| apps/ai-engine | 69 arq. · 4611 linhas | 37 arq. · 4438 linhas |
| apps/api | 24 · 2137 | 25 · 2285 (inclui o módulo novo `lab.ts` e 2 testes) |
| apps/web | 15 · 1703 | 16 · 1792 (inclui a página nova `Lab.tsx`) |
| apps/demo-api | 12 · 1116 | 12 · 1116 |
| apps/workers | 2 · 258 | 2 · 258 |
| packages/* | 14 · 873 | 14 · 874 |
| mcp-servers/* | 15 · 1453 | 15 · 1449 |

## Fases

- [x] 1. ai-engine: grafos — 25 arquivos de nó + `runtime.ts` absorvidos pelo `graph.ts` de cada grafo (nomes dos nós mantidos por causa dos checkpoints).
- [x] 2. ai-engine: LLM, prompts e persistência — `services/openRouterService.ts`, `llm/factory.ts` e `config.ts` fundidos em `llm/openrouter.ts`; `prompts/v1` → `prompts`; `loadIntegrations` foi para `mcp/launch-config.ts`; padrões de erro do `rule-based` viraram tabela.
- [x] 3. api — helper `userHistoryEntry` no lugar de 4 montagens iguais de histórico; módulo novo `modules/lab.ts` (permissão `lab:trigger`).
- [x] 4. MCP e pacotes — chamadas HTTP do Prometheus unificadas; tipo `LogQuery` extraído. `packages/observability` e `shared-types` mantidos (ver pendências).
- [x] 5. workers e demo-api — revisados; já estavam diretos, sem mudança.
- [x] 6. web — helper `bindField` nos formulários; `RecoveryPlanCard` e estatísticas em lista na investigação; página nova `Laboratório`.
- [x] 7. fechamento — lint, formato, build, testes unitários, integração MCP e E2E verdes.

## Pendências

- `packages/observability` (35 linhas, usado só pela demo-api) e `packages/shared-types` (usado por todos): juntar exigiria mover dependências entre `package.json` e reinstalar; ganho pequeno.
- `recovery/prisma-recovery.ts`: caminho crítico de segurança; só ajustes mínimos.
