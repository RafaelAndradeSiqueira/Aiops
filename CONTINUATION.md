# CONTINUATION — instruções para a próxima sessão

1. Leia `CLAUDE.md` e `PROJECT_STATE.md`.
2. `docker compose up -d && docker compose ps` — todos os serviços devem estar Up.
3. `pnpm install && pnpm build` — deve compilar sem erros.
4. Continue pela "Próxima" tarefa em `PROJECT_STATE.md`.

## Não repetir
- Não trocar a porta do Postgres (5433) nem o TypeScript para 7.x (ver ADR-002).
- Não editar a migration `init` já aplicada; crie novas migrations.

## Não alterar sem justificativa
- Catálogo fechado de recuperação e regra de hash de aprovação (ADR-004).
