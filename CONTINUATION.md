# CONTINUATION — próxima sessão

## Próxima tarefa
1. Testes unitários (vitest) em `apps/ai-engine/test/*.test.ts` (config padrão exclui `*.integration.test.ts`):
   - `checkExecutionAuthorization`: sem aprovação APPROVED, hash divergente, expirada, papel insuficiente, outra org, versão antiga, params divergentes.
   - Root Cause Validation Graph (ranking/limiares), detectores rule-based, investigador descartando evidenceIds inválidos e tool fora da allowlist, `formatEvidenceForLlm` neutralizando tags.
   - `shared-schemas`: `isAllowedHealthUrl`, `isAllowedIntegrationUrl`, `validatePostgresConnectionString`, catálogo de recuperação.
   - `database`: crypto AES-GCM (round-trip, adulteração falha).
2. Testes de API (supertest + unplugin-swc) para tenancy/RBAC usando o banco do compose.
3. Frontend `apps/web` (React/Vite + TanStack Query), rótulo explícito para modo rule-based.
4. Playwright, `pnpm eval` (8 cenários), ESLint/Prettier, docs, relatório final.

## Como retomar
- `docker compose up -d`; `pnpm build`; subir demo-api, api e workers (`pnpm dev:demo|dev:api|dev:workers`).
- Cenários: `pnpm --filter @aiops/demo-api scenario <id> on|off` (deixar todos off ao terminar).
