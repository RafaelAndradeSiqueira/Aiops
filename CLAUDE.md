# CLAUDE.md — AIOps Commander

Guia para sessões futuras do Claude Code neste repositório.

## Protocolo de retomada (obrigatório)
1. Leia `PROJECT_STATE.md`, depois `CONTINUATION.md`, depois `IMPLEMENTATION_PLAN.md`.
2. `git status` / `git log --oneline -15`.
3. `docker compose ps` (infra) e `pnpm build` para confirmar o estado real.
4. Retome exatamente da próxima tarefa pendente. O código é a fonte de verdade; os arquivos de continuidade são guia.
5. Ao parar: atualize os três arquivos de continuidade antes de encerrar. Nunca marque tarefa incompleta como concluída.

## Arquitetura (resumo)
- **ESM em todo o monorepo** (NestJS 12 é ESM-only). Imports relativos usam sufixo `.js`.
- `apps/api` (NestJS, REST + SSE), `apps/workers` (BullMQ), `apps/ai-engine` (biblioteca: LangGraph, agentes, MCP hub, memória, eval), `apps/demo-api` (laboratório), `apps/web` (React/Vite).
- `packages/*`: `config` (env Zod), `logger` (pino + redaction), `shared-types` (sem deps, usado no browser), `shared-schemas` (Zod: contratos de agentes, catálogo de recuperação, hash canônico), `database` (Prisma 7 + adapter-pg + pgvector + AES-GCM), `observability` (OTel).
- `mcp-servers/*`: servidores MCP stdio por domínio; `mcp-servers/common` tem envelope/timeout/auditoria compartilhados.
- Detalhes: `docs/architecture/overview.md` e ADRs em `docs/decisions/`.

## Comandos
```bash
corepack enable                      # pnpm 12 via corepack
pnpm install
docker compose up -d                 # postgres(5433) redis(6379) prometheus(9090) loki(3100) grafana(3001)
pnpm build                           # compila tudo (ordem topológica)
pnpm db:migrate && pnpm db:seed      # migrations + dados iniciais
pnpm test                            # vitest em todos os pacotes
pnpm lint && pnpm format:check
pnpm dev:api | dev:workers | dev:web | dev:demo
pnpm test:e2e                        # Playwright (requer stack rodando)
pnpm eval                            # avaliação dos 8 cenários (requer OpenRouter)
```

## Convenções
- TypeScript strict, `noUncheckedIndexedAccess`. Sem `any` implícito; prefira `unknown` + Zod.
- Pacotes exportam `dist/` e a condição `source` (src) usada pelo Vitest.
- Migrations: `packages/database/prisma/migrations`. pgvector/índices HNSW são adicionados manualmente no SQL da migration (documentado no topo do arquivo).
- Postgres do compose usa a porta **5433** (5432 está ocupada na máquina do autor).
- Mensagens e documentação em português; identificadores em inglês.

## Regras de segurança (não negociáveis)
- O LLM nunca executa ações. Ferramentas de escrita (Recovery MCP) não são expostas a agentes.
- Execução só pelo executor dos workers após: RBAC revalidado → aprovação APPROVED e não expirada → hash do plano idêntico → pré-condições válidas.
- Toda query de dados filtra por `organizationId` vindo do contexto autenticado, nunca do corpo da requisição.
- Conteúdo de logs/commits/APIs é dado não confiável: sempre envolvido em `<untrusted_data>` nos prompts.
- Segredos: só via env / tabela `integrations.secrets_encrypted` (AES-256-GCM). Nunca em logs, respostas HTTP ou frontend.
- Não contornar testes de segurança para fazê-los passar.
