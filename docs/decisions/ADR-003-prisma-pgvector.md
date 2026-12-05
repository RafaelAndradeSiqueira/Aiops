# ADR-003 — Prisma 7 + pgvector via migration SQL

**Status:** aceito — 2026-12-05

## Contexto
O `latest` do CLI `prisma` aponta para uma RC (8.0.0-rc); `@prisma/client` estável é 7.10.1. Prisma não tem tipo nativo para `vector`.

## Decisão
- Fixar Prisma **7.10.1** (CLI, client e `@prisma/adapter-pg`), com `prisma.config.ts` e generator `prisma-client` (ESM, saída em `packages/database/src/generated`).
- Coluna `embedding` declarada como `Unsupported("vector(1536)")`. A extensão `vector` e o índice HNSW (`vector_cosine_ops`) são adicionados manualmente no SQL da migration inicial.
- Leitura/escrita de vetores via `$queryRaw`/`$executeRaw` parametrizados em `packages/database/src/vector.ts`, sempre filtrando por `organization_id` e `embedding_model` (evita comparar vetores de modelos diferentes).

## Consequências
Novas migrations que toquem `incident_embeddings` devem preservar o índice manual. Trocar a dimensão exige migration nova e reindexação.
