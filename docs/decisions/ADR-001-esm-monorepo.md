# ADR-001 — Monorepo ESM com pnpm workspaces

**Status:** aceito — 2026-12-05

## Contexto
NestJS 12.6 (versão estável atual) é publicado como ESM-only (`"type": "module"`). LangGraph.js e o MCP SDK também são ESM.

## Decisão
Todo o monorepo é ESM: `"type": "module"`, `module`/`moduleResolution: NodeNext`, imports relativos com sufixo `.js`. pnpm 12 via corepack, com `allowBuilds` explícito para pacotes que executam scripts de instalação (Prisma, esbuild, swc).

## Consequências
- Testes de código NestJS usam Vitest + `unplugin-swc` para emitir metadata de decorators.
- Pacotes internos expõem `dist/` (runtime) e a condição `source` (Vitest resolve o TypeScript diretamente).
