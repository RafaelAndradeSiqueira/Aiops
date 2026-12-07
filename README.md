<div align="center">

# AIOps Commander

**Agentes de IA que investigam o incidente, apontam a causa com provas e só corrigem depois que um humano aprova.**

![Node](https://img.shields.io/badge/Node-24-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)
![NestJS](https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white)
![LangGraph](https://img.shields.io/badge/LangGraph.js-1.7-1C3C3C?logo=langchain&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-7%20servidores-6E56CF)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![PostgreSQL](https://img.shields.io/badge/Postgres-17%20%2B%20pgvector-4169E1?logo=postgresql&logoColor=white)

[Como funciona](#como-funciona) · [Rodando local](#rodando-local) · [Segurança](#segurança-por-design) · [Documentação](docs/)

</div>

---

São 3h da manhã, o checkout começou a devolver erro 500 e o plantonista abre seis abas: Grafana, Loki, GitHub, Sentry, o banco e o canal do time. Metade do tempo do incidente é gasta **juntando contexto**, não resolvendo.

O AIOps Commander faz essa parte. Quatro agentes especialistas consultam métricas, logs, deploys e banco **em paralelo**, cruzam as evidências e entregam um diagnóstico em que cada afirmação aponta para o dado que a sustenta. O plano de correção chega pronto, mas **nada é executado até uma pessoa aprovar** aquele plano exato.

<div align="center">
  <img src="docs/images/investigation-diagnosis.png" width="900" alt="Investigação concluída: diagnóstico conclusivo, hipóteses ranqueadas e o feed ao vivo dos agentes">
  <br><sub>Deadlock diagnosticado com 3 evidências de 3 fontes independentes, enquanto o feed mostra cada ferramenta que os agentes chamaram.</sub>
</div>

## O que ele faz

- **Diagnóstico com prova, não com palpite.** Cada hipótese cita os IDs das evidências que a apoiam e das que a contradizem. Uma validação determinística descarta referências inventadas e só promove a hipótese líder com score e margem suficientes.
- **Investigação paralela em segundos.** Analistas de logs, métricas, deploys e banco rodam ao mesmo tempo (LangGraph + `Send`); no laboratório, o ciclo completo leva cerca de 2 segundos.
- **Correção com freio de mão.** O plano usa só um catálogo fechado de operações (rollback, desligar feature flag, reset de pool, cancelar queries). A aprovação fica presa ao hash do plano: mudou um parâmetro, a aprovação deixa de valer.
- **Verifica antes de declarar vitória.** Depois de executar, o sistema mede a taxa de erro e o health check; o incidente só vira `RESOLVED` se o serviço de fato voltou.
- **Multi-tenant e auditável.** Cada organização vê só os próprios dados, com papéis (OWNER, ADMIN, RESPONDER, VIEWER). Toda ação fica registrada com o autor: usuário, agente ou sistema.
- **Laboratório incluso.** Uma loja de demonstração com 8 falhas reproduzíveis (deadlock, deploy com bug, pool esgotado…) para ver o sistema trabalhando sem precisar quebrar produção.

## Como funciona

```mermaid
flowchart LR
    A[Incidente aberto] --> B[Supervisor<br/>planeja a investigação]
    B --> C1[Logs]
    B --> C2[Métricas]
    B --> C3[Deploys]
    B --> C4[Banco]
    C1 & C2 & C3 & C4 --> D[Root Cause Analyst<br/>hipóteses concorrentes]
    D --> E{Validação<br/>determinística}
    E -- evidência insuficiente --> B
    E -- diagnóstico --> F[Recovery Planner<br/>catálogo fechado]
    F --> G[/Aprovação humana<br/>presa ao hash do plano/]
    G --> H[Executor revalida<br/>papel · prazo · hash]
    H --> I[Executa e verifica]
    I --> J[Incidente resolvido<br/>+ auditoria]
```

Os agentes **só leem**: cada um tem uma lista fixa de ferramentas MCP somente leitura. Quem executa a correção é código determinístico no worker, nunca o modelo de linguagem.

<table>
  <tr>
    <td width="50%"><img src="docs/images/approval-confirm.png" alt="Plano de recuperação aguardando aprovação, com hash"><br><sub><b>Aprovação.</b> O plano mostra impacto, riscos, verificação e o hash exato que está sendo autorizado.</sub></td>
    <td width="50%"><img src="docs/images/recovery-executed.png" alt="Plano executado com sucesso"><br><sub><b>Execução.</b> Rollback para v1.3.2 executado e verificado; cada agente mostra quantas ferramentas usou.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/integrations.png" alt="Integrações com segredos mascarados"><br><sub><b>Integrações.</b> Prometheus, Loki, Postgres, GitHub e Sentry; segredos criptografados (AES-256-GCM) que nunca voltam ao navegador.</sub></td>
    <td width="50%"><img src="docs/images/audit.png" alt="Trilha de auditoria"><br><sub><b>Auditoria.</b> Quem pediu, quem aprovou, o que foi executado e o resultado da verificação.</sub></td>
  </tr>
</table>

## Rodando local

Requer **Node 24+**, **Docker** e **corepack** (vem com o Node).

```bash
corepack enable && pnpm install
cp .env.example .env          # preencha JWT_SECRET, ENCRYPTION_KEY e LAB_ADMIN_TOKEN (comandos abaixo)
docker compose up -d          # Postgres, Redis, Prometheus, Loki e Grafana
pnpm build && pnpm db:migrate && pnpm db:seed
```

<details>
<summary>Gerando os segredos do <code>.env</code></summary>

```bash
node -e "console.log('JWT_SECRET=' + require('crypto').randomBytes(48).toString('base64url'))"
node -e "console.log('ENCRYPTION_KEY=' + require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log('LAB_ADMIN_TOKEN=' + require('crypto').randomBytes(24).toString('hex'))"
```

Defina também `LLM_MODE=rule-based` para rodar sem chave de IA, ou `LLM_MODE=openrouter` com `OPENROUTER_API_KEY`.
</details>

Depois, cada serviço em um terminal:

```bash
pnpm dev:demo      # loja de demonstração (porta 4000)
pnpm dev:api       # API REST + SSE (porta 3000, Swagger em /docs)
pnpm dev:workers   # filas: investigação, recuperação, verificação
pnpm dev:web       # interface (porta 5173)
```

Acesse <http://localhost:5173> com `rafael@aiops.local` / `teste123` (OWNER da organização do laboratório). Os demais usuários de exemplo (`owner@aiops.local` e outros) usam a senha definida em `SEED_PASSWORD` (sem ela, `aiops-lab-2026`).

## Vendo funcionar em 2 minutos

Na tela **Laboratório**, clique em **Disparar** no cenário "Regressão após deployment" (só OWNER/ADMIN). Pelo terminal dá no mesmo:

```bash
pnpm --filter @aiops/demo-api scenario bad-deployment on
```

1. Espere um minuto para os erros aparecerem nas métricas e nos logs.
2. Em **Incidentes → Novo incidente**, descreva o sintoma ("erros 500 no checkout").
3. Clique em **Iniciar investigação** e acompanhe os agentes ao vivo.
4. Revise o diagnóstico e o plano e clique em **Aprovar**.
5. O rollback roda, a taxa de erro cai e o incidente vira `RESOLVED`.

Outros cenários (todos disponíveis na tela **Laboratório**): `http-500`, `connection-pool`, `deadlock`, `dependency-timeout`, `slow-query`, `high-cpu` e `latency-degradation` (`scenario <nome> off` desliga, `scenario list` mostra o estado de todos).

## Conectando seu ambiente

O AIOps Commander **não coleta dados**: ele lê as ferramentas de observabilidade que você já tem.

1. **Integrações:** cadastre uma vez por organização o Prometheus, o Loki, o Postgres (usuário somente leitura), o GitHub e o Sentry.
2. **Projetos e serviços:** cadastre cada serviço com o `job` dele no Prometheus e o nome no Loki. É assim que os agentes sabem o que consultar, e só podem consultar o que está cadastrado.
3. **Hosts permitidos:** libere os endereços em `INTEGRATION_ALLOWED_HOSTS` e `HEALTHCHECK_ALLOWED_HOSTS` (proteção contra SSRF).

As operações de recuperação vêm implementadas para o laboratório. Em outra infraestrutura, os agentes investigam e recomendam; para executar, basta implementar as mesmas operações no Recovery MCP (por exemplo, um rollback no seu Kubernetes).

## Segurança por design

| Risco | Como é tratado |
|---|---|
| IA executando ação indevida | Agentes não recebem nenhuma ferramenta de escrita. A execução é feita por código, depois de aprovação humana. |
| Aprovação reaproveitada ou adulterada | Aprovação presa ao hash SHA-256 do plano, com prazo de validade; o executor revalida papel, prazo, hash e pré-condições imediatamente antes de agir. |
| Prompt injection via logs ou commits | Todo dado externo entra no prompt delimitado como `<untrusted_data>`, com as tags internas neutralizadas. |
| Evidência inventada pelo modelo | IDs citados são checados contra o registro de evidências; referência inexistente é descartada e hipótese sem suporte é rejeitada. |
| Vazamento entre clientes | `organizationId` sempre vem do contexto autenticado; os MCPs só aceitam consultas a serviços da organização. |
| Segredos expostos | Credenciais criptografadas com AES-256-GCM, redigidas nos logs e nunca devolvidas pela API. |
| Custo descontrolado de LLM | Orçamento por investigação (chamadas, tokens e custo), contando inclusive chamadas que falham. |

## Números honestos

| O quê | Resultado |
|---|---|
| Testes unitários (ai-engine) | 36 passando |
| Testes da API | 13 passando |
| Integração (MCPs contra o laboratório real) | 8 passando |
| E2E (Playwright) | 5 passando |
| Avaliação dos 8 cenários, modo `rule-based` | 5/8 diagnósticos corretos, 0 falsos positivos |

A avaliação publicada vale para o **modo `rule-based`** (regras determinísticas, sem LLM), que a interface identifica como "modo controlado". O modo `openrouter`, com LLM de verdade, está implementado e testado sem rede, mas ainda não foi avaliado com uma chave real. Detalhes e os três cenários que falharam: [docs/evaluation/RESULTS.md](docs/evaluation/RESULTS.md).

## Stack

| Camada | Tecnologia |
|---|---|
| Agentes | LangGraph.js, LangChain, OpenRouter (fallback de modelos), LangSmith |
| Ferramentas | 7 servidores MCP: observabilidade, logs, deploys, banco, GitHub, Sentry, recuperação |
| Backend | NestJS 12 (REST + SSE), BullMQ, Prisma 7 |
| Dados | PostgreSQL 17 + pgvector (memória de incidentes), Redis |
| Observabilidade | Prometheus, Loki, Grafana, OpenTelemetry |
| Frontend | React 19 + Vite |
| Qualidade | Vitest, Playwright, ESLint, Prettier, TypeScript strict |

```
apps/
  api/          API REST + SSE: auth, RBAC, incidentes, aprovações, auditoria
  workers/      filas: investigação, execução da recuperação, verificação
  ai-engine/    agentes, grafos LangGraph, prompts versionados, hub MCP, avaliação
  web/          interface React
  demo-api/     laboratório com 8 falhas reproduzíveis
mcp-servers/    um servidor MCP por domínio (6 de leitura + recuperação)
packages/       config, logger, database, schemas e tipos compartilhados
docs/           arquitetura, agentes, MCP, API, segurança, avaliação e ADRs
```

## Testes e avaliação

```bash
pnpm test                                       # unitários + API
pnpm --filter @aiops/ai-engine test:integration # requer o laboratório rodando
pnpm test:e2e                                   # requer a stack completa
pnpm eval                                       # roda os 8 cenários e gera o relatório
pnpm lint && pnpm format:check
```

## Documentação

- [Arquitetura](docs/architecture/overview.md) e [decisões (ADRs)](docs/decisions/)
- [Agentes e grafos](docs/agents/README.md) · [Consumo de LangChain/LangGraph/OpenRouter](docs/agents/LLM_E_LANGGRAPH.md)
- [Servidores MCP](docs/mcp/README.md) · [API](docs/api/README.md) · [Segurança](docs/security/README.md)
- [Avaliação](docs/evaluation/README.md) · [Relatório técnico](docs/RELATORIO_FINAL.md)

---

<div align="center">
Feito por <b>Rafael Andrade</b>
</div>
