# PROJECT_STATE

- **Fase atual:** 1 — Fundação (quase concluída)
- **Última tarefa concluída:** migration inicial aplicada; pacotes compartilhados compilando.
- **Em andamento:** seed + início da demo-api.
- **Próxima:** Fase 2 (demo-api + cenários).

## Dependências principais (fixadas)
TypeScript 6.0.3 · NestJS 12.6 · Prisma 7.10.1 · LangGraph 1.7 · MCP SDK 1.32 · Zod 4.6 · BullMQ 6 · Vitest 5 · pnpm 12.26

## Comandos executados com sucesso
`docker compose up -d` · `pnpm install` · `prisma generate` · `prisma migrate deploy` · `pnpm -r --filter ./packages/** build`

## Testes
Nenhum teste escrito ainda.

## Erros conhecidos / bloqueios
- Sem `OPENROUTER_API_KEY` no `.env` local: `LLM_MODE=fake` configurado no `.env` gerado.
