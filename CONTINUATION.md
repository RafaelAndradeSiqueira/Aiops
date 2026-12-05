# CONTINUATION — próxima sessão

## Interrompido (2026-12-05 ~18:15 UTC)
- **Bug no demo-api**: processo caiu com erro `57P01` (conexão encerrada pelo Postgres) emitido como evento `error` sem handler em um `pg.Client`/Pool → crash. Corrigir: `pool.on('error', ...)` (e clientes avulsos) em `apps/demo-api/src/lab/db.ts`; investigar quem encerrou a conexão (provável `pg_terminate_backend`/reset de pool).
- A avaliação foi INTERROMPIDA no caso 2/9 (`http-500`); só o controle negativo concluiu. A flag `http-500` provavelmente ficou ATIVA em `lab_flags`: ao subir o demo-api, rodar `pnpm --filter @aiops/demo-api scenario http-500 off`.
- Há um incidente/investigação de avaliação inacabado (source='eval') no banco local.

## (registro anterior)
- Avaliação `pnpm eval` (modo rule-based) rodando em background (~50 min). Resultado em `docs/evaluation/results-rule-based-*.{json,md}`.
  Se não existir, rodar de novo: `pnpm --filter @aiops/ai-engine build && node apps/ai-engine/dist/eval/run.js` (com lab de pé, todos os cenários off). Verificar no fim que todos os cenários estão off (`pnpm --filter @aiops/demo-api scenario list`).

## Próximas tarefas
1. Revisar e versionar o resultado da avaliação (não alterar números).
2. Documentação: README (instalação, configuração, execução, uso), docs/architecture, docs/agents, docs/mcp (convenção de métricas), docs/api, docs/security, docs/evaluation/README.
3. Relatório final em português (14 seções exigidas pela missão).
4. Limitações a documentar: modo OpenRouter não exercitado (sem chave); verificação pós-recuperação usa 5xx/health (não cobre 409 de deadlock); nomes das flags revelam a categoria ao planner; pg_stat_statements cumulativo; token SSE na query string; teste de integração (probe) é egress para hosts allowlisted; `tmp-e2e.env` (JWT local de 8h) ficou no histórico do commit e797eea (repo sem remoto, não reescrito).

## Como retomar
- `docker compose up -d`; `pnpm build`; `pnpm dev:demo`, `pnpm dev:api`, `pnpm dev:workers`, `pnpm dev:web`.
- Testes: `pnpm --filter @aiops/ai-engine test` (28), `pnpm --filter @aiops/api test` (13), `pnpm --filter @aiops/ai-engine test:integration` (8), `pnpm test:e2e` (5, Edge).
