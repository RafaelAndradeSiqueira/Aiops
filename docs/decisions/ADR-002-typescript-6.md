# ADR-002 — TypeScript 6.0 (e não 7.x)

**Status:** aceito — 2026-12-05

## Contexto
O `latest` do npm é TypeScript 7.0 (compilador nativo). NestJS depende de `experimentalDecorators` + `emitDecoratorMetadata` para injeção de dependências.

## Decisão
Fixar TypeScript **6.0.3**, a última linha JS com suporte maduro a metadata de decorators. Reavaliar a migração para 7.x quando o ecossistema NestJS declarar suporte.
