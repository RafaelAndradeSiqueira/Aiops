# ADR-004 — Isolamento de ferramentas MCP e aprovação vinculada a hash

**Status:** aceito — 2026-12-05

## Decisão
1. **Um servidor MCP por domínio** (observability, logs, github, sentry, database, deployment, recovery), compartilhado pelos agentes. Cada agente recebe apenas as ferramentas da sua allowlist (`packages/shared-schemas/src/tools.ts`).
2. **Credenciais nunca passam pelo LLM.** O motor abre, por investigação, sessões MCP stdio cujo `env` contém apenas a configuração/segredos descriptografados das integrações da organização dona da investigação. O LLM só escolhe nome da ferramenta e argumentos validados por Zod.
3. **Recovery MCP não é exposto a agentes.** É chamado apenas pelo executor dos workers.
4. **Catálogo fechado** de operações de recuperação (`recoveryOperationSchema`). Nada de shell, SQL de escrita genérico ou código fornecido pelo LLM.
5. **Aprovação vinculada a hash**: SHA-256 do JSON canônico `{organizationId, serviceId, environment, planId, planVersion, steps[{operation, params}]}`. O executor recalcula o hash a partir do plano persistido e compara com o hash da aprovação; qualquer divergência invalida a aprovação.
6. **Pausa persistente**: o grafo de aprovação usa `interrupt()` com `PostgresSaver` (schema `langgraph`). A retomada (`Command({resume})`) é feita por job BullMQ disparado pela decisão humana na API — nada depende de memória em processo.
