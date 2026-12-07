# CONTINUATION — próxima sessão

## Onde parou (2026-12-07)
- A entrega está concluída no modo `rule-based`: código, testes, documentação (`README.md`, `docs/*`), avaliação versionada (`docs/evaluation/`) e relatório final (`docs/RELATORIO_FINAL.md`).
- O único bloqueio para evoluir é externo: **`OPENROUTER_API_KEY`**. Sem ela, o modo OpenRouter não pode ser exercitado nem avaliado.

## O que verificar primeiro
1. `git status` e `git log --oneline -10`.
2. `docker compose ps`. Se o Docker Desktop estiver parado, inicie-o.
3. `pnpm build`.
4. `pnpm --filter @aiops/demo-api scenario list`. Todos os cenários devem estar desligados (○).

## Próximas tarefas (se houver credenciais)
1. Definir `LLM_MODE=openrouter`, `OPENROUTER_API_KEY` e `OPENROUTER_MODEL` no `.env`. Rodar um cenário manualmente (por exemplo, `deadlock`) e conferir no feed os tool calls, a saída estruturada e as evidências citadas.
2. `pnpm eval` em modo openrouter. Versionar os arquivos gerados sem editar e interpretar em `docs/evaluation/RESULTS.md`.
3. Opcional: `LANGSMITH_API_KEY` para tracing; `GITHUB_TOKEN` e `SENTRY_AUTH_TOKEN` para essas integrações.
4. Próximos passos técnicos: `docs/RELATORIO_FINAL.md` §13.

## Comandos
- Subir o ambiente: `docker compose up -d`; `pnpm build`; `pnpm dev:demo`; `pnpm dev:api`; `pnpm dev:workers`; `pnpm dev:web`.
- Testes:
  - `pnpm --filter @aiops/ai-engine test` (33);
  - `pnpm --filter @aiops/api test` (13);
  - `pnpm --filter @aiops/ai-engine test:integration` (8, requer o laboratório);
  - `pnpm test:e2e` (5, Edge, requer a stack).
- LangGraph Studio: `cd apps/ai-engine && pnpm langgraph:serve` (grafos de validação e investigação; o de aprovação não é exposto).
- Avaliação: `pnpm eval` (cerca de 55 min). Para rodar só alguns casos, `EVAL_ONLY=control-no-incident,deadlock`.

## Não repetir
- Não trocar o loop de ferramentas dos investigadores por `createAgent` com tools: ele executaria as ferramentas sem allowlist/orçamento/registro de evidências.
- Não renomear nós nem canais dos grafos: checkpoints existentes no PostgresSaver dependem desses nomes.
- Não iniciar o grafo de aprovação dentro de um nó do grafo de investigação: o `interrupt()` propaga ao pai.
- Não usar `:` em jobIds do BullMQ.
- Não rodar o controle negativo da avaliação logo depois de um cenário ativo. Deixe todos os cenários desligados por mais de 4 min antes.
- Clientes `pg` retirados do pool precisam de listener `error` (já corrigido em `apps/demo-api/src/lab/db.ts`).
- Os testes E2E e de API usam o banco local. Não rodar E2E durante `pnpm eval`, para não gerar carga extra no laboratório.

## Decisões que não devem mudar sem justificativa
- O LLM nunca executa ações. O Recovery MCP fica fora da allowlist dos agentes.
- A aprovação é vinculada ao hash canônico. O worker revalida tudo antes de executar.
- O `organizationId` vem sempre do contexto autenticado.
- O modo rule-based é rotulado na UI e nos relatórios como controlado, nunca como IA.
- Resultados de avaliação são versionados sem edição.
