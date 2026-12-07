# Prompt — Simplificação do código do AIOps Commander

> Copie tudo a partir de "PROMPT" e cole numa sessão nova do Claude Code aberta na raiz do projeto.
> O trabalho é dividido em fases independentes. Se o limite acabar no meio, mande o mesmo prompt de novo:
> o progresso fica registrado em `SIMPLIFICACAO_PROGRESSO.md` e a sessão retoma de onde parou.

---

## PROMPT

Quero simplificar o código do AIOps Commander para que pareça escrito e mantido por um desenvolvedor
sênior ao longo do tempo: direto, sem camadas desnecessárias, sem arquivos minúsculos espalhados, fácil
de ler de cima para baixo. Não é para reescrever o projeto, e sim para enxugar o que já existe.

### Antes de começar

1. Rode `git status` e `git log --oneline -5`. Se houver alterações não commitadas que não sejam suas,
   pare e me pergunte. Nunca descarte trabalho.
2. Se existir `SIMPLIFICACAO_PROGRESSO.md`, leia-o e continue da primeira fase não concluída.
   Se não existir, crie-o com a lista de fases abaixo e uma linha de base: total de arquivos `.ts/.tsx`
   e de linhas por pacote (sem `dist/` e `generated/`).
3. Confira que tudo está verde antes de mexer: `pnpm lint`, `pnpm format:check`, `pnpm -r build`, `pnpm test`.
4. Use a skill `/humanize-code` como guia de estilo, se estiver disponível.

### O que já foi feito (não refazer)

- A renomeação global de variáveis já foi feita (sem `req`, `res`, `ctx`, `e`, letras soltas etc.).
- Os comentários foram removidos e há regras de ESLint para linhas em branco e `object-shorthand`.
- O seed cria `rafael@aiops.local` / `teste123`.

### Regras inegociáveis

- **Comportamento idêntico.** Não mude regras de negócio, contratos da API (rotas, DTOs, campos JSON,
  códigos HTTP), nomes de variáveis de ambiente, schema do Prisma ou migrations.
- **O modelo de segurança fica intacto:** RBAC, isolamento por organização, AES-256-GCM dos segredos,
  hash do plano (`computePlanHash`) atrelado à aprovação, executor de recuperação em código (o LLM nunca
  executa nada nem decide que tem autorização), MCP de recuperação sem shell e sem SQL de escrita,
  conteúdo externo tratado como dado não confiável. Na dúvida, não simplifique esse trecho.
- **Testes não podem ser enfraquecidos** para passar. Pode reorganizá-los, mas não remover asserções.
- **Nada de dependência nova** sem me perguntar.
- **Commits:** me pergunte ao fim de cada fase se pode commitar. Commits pequenos, sem segredos,
  sem reescrever histórico, sem push.
- Simplificar não é compactar: legibilidade vale mais que número de linhas. Não troque um `if` claro
  por uma expressão esperta.

### O que conta como "mais simples"

- Arquivos de 5 a 30 linhas que só existem para "organizar" → juntar no arquivo de quem os usa.
- Interfaces, ports, factories e services com uma única implementação e sem teste que dependa da
  abstração → remover a indireção. Mantenha a abstração se um teste usa uma implementação em memória.
- Funções auxiliares de uma linha usadas uma vez → inline.
- Código duplicado entre módulos (paginação, checagem de tenant, montagem de envelope, tratamento de
  erro HTTP) → um helper só, no lugar onde já existe o padrão.
- Pastas versionadas ou genéricas sem motivo (`prompts/v1` com uma única versão, `services/` com um arquivo).
- Componentes React grandes → extrair só os pedaços que se repetem ou que têm nome próprio no domínio.
- Tipos redeclarados em vários pacotes → uma fonte só (de preferência o schema Zod com `z.infer`).

### Fases

Cada fase termina com: `pnpm lint`, `pnpm format:check`, `pnpm -r build` e os testes do que foi tocado,
mais uma atualização do `SIMPLIFICACAO_PROGRESSO.md` (o que mudou, linhas/arquivos antes e depois,
o que ficou de fora e por quê). Antes de cada fase, leia os arquivos envolvidos inteiros e apresente
em poucas linhas o que pretende mudar.

**Fase 1 — ai-engine: grafos.** Hoje há cerca de 25 arquivos de nó entre 5 e 28 linhas em
`src/graph/{investigation,validation,approval}/nodes/`. Junte os nós de cada grafo em um único
`nodes.ts` (ou direto no `graph.ts` quando ficar curto), avalie fundir `graph/factory.ts` e
`graph/investigation/runtime.ts` onde a separação não ajuda e elimine re-exports sem uso.
Testes: `pnpm --filter @aiops/ai-engine test`.

**Fase 2 — ai-engine: LLM, prompts e persistência.** A chamada ao modelo passa por
`llm/factory.ts` → `llm/openrouter.ts` → `services/openRouterService.ts`, mais `llm/types.ts`.
Reduza para o mínimo de camadas que ainda permita o modo `rule-based` e os testes.
Achate `prompts/v1/` para `prompts/`. Revise `persistence/ports.ts` vs `prisma-repository.ts`
(manter o port só se os testes usam o repositório em memória). Revise `engine.ts` (242 linhas)
e `recovery/prisma-recovery.ts` (305) procurando passos duplicados. `llm/rule-based.ts` (401 linhas):
prefira tabelas de dados a cadeias de `if`, sem mudar as respostas (os testes cobrem).
Testes: unitários do ai-engine e `pnpm --filter @aiops/ai-engine test:integration` (precisa do lab no ar).

**Fase 3 — api.** Módulos em `apps/api/src/modules/` (incidents 337, integrations 268, catalog 209,
reports 208, approvals 173 linhas). Procure duplicação entre eles (escopo por organização, paginação,
`findFirst` + `NotFoundException`, auditoria) e services que só repassam ao Prisma. Mantenha DTOs e
decorators do Swagger como estão. Testes: `pnpm --filter @aiops/api test`.

**Fase 4 — servidores MCP e pacotes.** Os 8 servidores em `mcp-servers/*` repetem estrutura;
concentre o que é comum em `mcp-servers/common` sem esconder a lógica de cada ferramenta.
Revise `observability` (297) e `logs` (258). Avalie se `packages/observability` (35 linhas) e
`packages/shared-types` (76 linhas) justificam ser pacotes próprios. Só junte se os imports ficarem
mais simples para todos os consumidores e o build continuar passando.
Testes: integração MCP do ai-engine.

**Fase 5 — workers e demo-api.** `apps/workers/src/main.ts` (177): veja se a criação dos workers
BullMQ pode virar uma tabela. demo-api: `lab/db.ts` (195), `shop/shop.service.ts` (219),
`lab/lab.controller.ts` (145). Os cenários de falha têm de continuar reproduzindo exatamente o mesmo
sintoma (métricas e logs); isso é o que os testes de integração e o E2E medem.

**Fase 6 — web.** `pages/Investigation.tsx` (406), `pages/Incidents.tsx` (284), `Catalog.tsx`,
`Integrations.tsx`: extraia seções com nome de domínio (ex.: lista de hipóteses, plano de recuperação),
crie um helper de campo de formulário se o padrão `onChange={(event) => setForm({...form, x: ...})}` se
repetir muito. Não troque a stack nem a aparência. Verifique no navegador que as telas continuam
iguais. Testes: `pnpm test:e2e` com API, workers, demo-api e web rodando no código novo.

**Fase 7 — fechamento.** Rode tudo: `pnpm lint`, `pnpm format:check`, `pnpm -r build`, `pnpm test`,
integração MCP e E2E. Atualize README/docs se algum caminho de arquivo citado mudou.
Gere o relatório final.

### Relatório final (em português)

- Arquivos e linhas antes e depois, por pacote.
- O que foi simplificado em cada fase, com 2–3 exemplos de antes/depois.
- O que deliberadamente não foi mexido e por quê (segurança, contrato, risco).
- Resultado de cada verificação, com números reais. Não invente resultados; se algo não pôde rodar,
  diga o motivo.
- Pendências que não puderam ser resolvidas com segurança.

Não pare depois dos primeiros exemplos: cubra todas as fases, uma de cada vez.
