<div align="center">

# AIOps Commander

### Seu plantonista de IA: investiga o incidente, prova a causa e corrige só com o seu "ok".

Agentes que consultam métricas, logs, deploys e banco ao mesmo tempo, entregam um diagnóstico em que cada frase aponta para o dado que a sustenta, e deixam o plano de correção pronto esperando aprovação humana.

[![CI](https://github.com/RafaelAndradeSiqueira/Aiops/actions/workflows/ci.yml/badge.svg)](https://github.com/RafaelAndradeSiqueira/Aiops/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/Node-24-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)
![NestJS](https://img.shields.io/badge/NestJS-12-E0234E?logo=nestjs&logoColor=white)
![LangGraph](https://img.shields.io/badge/LangGraph.js-1.7-1C3C3C?logo=langchain&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-7%20servidores-6E56CF)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![PostgreSQL](https://img.shields.io/badge/Postgres-17%20%2B%20pgvector-4169E1?logo=postgresql&logoColor=white)

**[Demo ao vivo](https://rafaeldeandradesiqueira.com.br/aiops/)**: entre com `demo@aiops.local` / `demo1234`

[Ver funcionando](#veja-em-2-minutos) · [Por que confiar](#por-que-dá-para-confiar) · [Rodar local](#rodando-local) · [Documentação](docs/)

<br>

<img src="docs/images/investigation-diagnosis.png" width="900" alt="Investigação concluída: diagnóstico conclusivo, hipóteses ranqueadas e o feed ao vivo dos agentes">
<br><sub>Deadlock diagnosticado com 3 evidências de 3 fontes independentes. À direita, cada ferramenta que os agentes chamaram, ao vivo.</sub>

</div>

---

## O problema

São 3h da manhã e o checkout começou a devolver erro 500. O plantonista acorda e abre seis abas: Grafana, Loki, GitHub, Sentry, o banco e o canal do time. **A maior parte do incidente vai embora juntando contexto**, não resolvendo.

As ferramentas de IA que prometem resolver isso costumam errar de dois jeitos: ou **dão um palpite convincente sem prova**, ou **executam comandos sozinhas** em produção. Nenhum time sério aceita nenhum dos dois.

## A virada

O AIOps Commander faz o trabalho braçal da investigação e **para no lugar certo**:

| Antes | Com o AIOps Commander |
|---|---|
| Plantonista abre seis ferramentas e cruza dados à mão | Quatro agentes especialistas consultam tudo **em paralelo** |
| "Acho que foi o último deploy" | Hipóteses ranqueadas, cada uma citando as **evidências a favor e contra** |
| Runbook improvisado às 3h | Plano pronto, montado só com **operações de um catálogo fechado** |
| Alguém roda o comando e torce | **Nada executa sem aprovação humana**, presa ao hash do plano |
| "Acho que voltou" | O sistema **mede de novo** e só marca `RESOLVED` se o serviço voltou de fato |
| Quem fez o quê? | **Auditoria completa**: quem pediu, quem aprovou, o que rodou e o resultado |

## Para quem é

- **Times de SRE e plataforma** que querem diminuir o tempo de diagnóstico sem abrir mão do controle.
- **Empresas com plantão enxuto**, em que uma pessoa precisa dar conta de vários serviços.
- **MSPs e consultorias** que atendem vários clientes: é multi-tenant, e cada organização só enxerga os próprios dados.
- **Quem quer estudar agentes de IA em produção**: um exemplo completo de LangGraph + MCP com aprovação humana, testes e avaliação.

## O que ele entrega

- 🔎 **Diagnóstico com prova, não com palpite.** Cada hipótese cita IDs de evidência. Uma validação determinística descarta referências inventadas e só promove a hipótese líder com score e margem suficientes.
- ⚡ **Investigação paralela em segundos.** Analistas de logs, métricas, deploys e banco rodam ao mesmo tempo. No laboratório, cada investigação leva em média 4 segundos.
- 🛑 **Correção com freio de mão.** Rollback, desligar feature flag, reset de pool, cancelar queries: só o que está no catálogo. Mudou um parâmetro do plano, a aprovação deixa de valer.
- ✅ **Verifica antes de comemorar.** Depois de executar, mede a taxa de erro e o health check de novo.
- 🧠 **Memória de incidentes.** Incidentes resolvidos viram referência (pgvector) para as próximas investigações da mesma organização.
- 🔐 **Multi-tenant e auditável.** Papéis OWNER, ADMIN, RESPONDER e VIEWER; toda ação fica registrada com o autor, seja usuário, agente ou sistema.
- 🧪 **Laboratório de falhas com um clique.** Oito problemas reais e reproduzíveis para ver a plataforma trabalhando sem quebrar produção.

## Veja em 2 minutos

<div align="center">
  <img src="docs/images/lab.png" width="900" alt="Tela Laboratório com 8 cenários de falha e o botão Disparar">
  <br><sub>A tela <b>Laboratório</b>: escolha uma falha, clique em <b>Disparar</b> e o ambiente começa a quebrar de verdade.</sub>
</div>

1. Na tela **Laboratório**, clique em **Disparar** em "Regressão após deployment" (só OWNER/ADMIN).
2. Espere um minuto para os erros aparecerem nas métricas e nos logs.
3. Em **Incidentes → Novo incidente**, descreva o sintoma ("erros 500 no checkout").
4. Clique em **Iniciar investigação** e acompanhe os agentes ao vivo.
5. Revise o diagnóstico e o plano e clique em **Aprovar**.
6. O rollback roda, a taxa de erro cai e o incidente vira `RESOLVED`.

Os oito cenários: exceção HTTP 500, consulta SQL lenta, esgotamento do connection pool, CPU elevada, regressão após deployment, timeout de dependência externa, deadlock e degradação de latência.

<table>
  <tr>
    <td width="50%"><img src="docs/images/approval-confirm.png" alt="Plano de recuperação aguardando aprovação, com hash"><br><sub><b>Aprovação.</b> Impacto, riscos, verificação e o hash exato que está sendo autorizado.</sub></td>
    <td width="50%"><img src="docs/images/recovery-executed.png" alt="Plano executado com sucesso"><br><sub><b>Execução.</b> Rollback para v1.3.2 executado e verificado.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/images/integrations.png" alt="Integrações com segredos mascarados"><br><sub><b>Integrações.</b> Prometheus, Loki, Postgres, GitHub e Sentry, com segredos cifrados que nunca voltam ao navegador.</sub></td>
    <td width="50%"><img src="docs/images/audit.png" alt="Trilha de auditoria"><br><sub><b>Auditoria.</b> Quem pediu, quem aprovou, o que foi executado e o resultado.</sub></td>
  </tr>
</table>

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

## Por que dá para confiar

| Risco | Como é tratado |
|---|---|
| IA executando ação indevida | Agentes não recebem nenhuma ferramenta de escrita. A execução é feita por código, depois de aprovação humana. |
| Aprovação reaproveitada ou adulterada | Aprovação presa ao hash SHA-256 do plano, com prazo de validade. O executor revalida papel, prazo, hash e pré-condições imediatamente antes de agir. |
| Prompt injection via logs ou commits | Todo dado externo entra no prompt delimitado como `<untrusted_data>`, com as tags internas neutralizadas. |
| Evidência inventada pelo modelo | IDs citados são checados contra o registro de evidências; referência inexistente é descartada e hipótese sem suporte é rejeitada. |
| Vazamento entre clientes | `organizationId` sempre vem do contexto autenticado; os MCPs só consultam serviços da organização. |
| Segredos expostos | Credenciais cifradas com AES-256-GCM, redigidas nos logs e nunca devolvidas pela API. |
| Custo descontrolado de LLM | Orçamento por investigação (chamadas, tokens e custo), contando inclusive as chamadas que falham. |

## Números honestos

| O quê | Resultado |
|---|---|
| Testes unitários (ai-engine) | 36 passando |
| Testes da API | 15 passando |
| Integração (MCPs contra o laboratório real) | 8 passando |
| E2E (Playwright) | 5 passando |
| Avaliação dos 8 cenários, modo `rule-based` | 5/8 diagnósticos corretos, **0 falsos positivos** |

Nos três cenários que não acertou, o sistema declarou evidência insuficiente e **não propôs nenhuma ação**: prefere dizer "não sei" a agir errado. A avaliação publicada vale para o modo `rule-based` (regras determinísticas, sem LLM), identificado na interface como "modo controlado". O modo `openrouter`, com LLM de verdade, está implementado e testado, mas ainda não passou pela mesma avaliação. Detalhes em [docs/evaluation/RESULTS.md](docs/evaluation/RESULTS.md).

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

Acesse <http://localhost:5173> com `rafael@aiops.local` / `teste123` (OWNER da organização do laboratório). Os demais usuários de exemplo (`owner@aiops.local` e outros) usam a senha de `SEED_PASSWORD` (sem ela, `aiops-lab-2026`).

Pelo terminal, os cenários também ligam e desligam: `pnpm --filter @aiops/demo-api scenario bad-deployment on` (`off` desliga, `list` mostra o estado).

## Conectando seu ambiente

O AIOps Commander **não coleta dados**: ele lê as ferramentas de observabilidade que você já tem.

1. **Integrações:** cadastre uma vez por organização o Prometheus, o Loki, o Postgres (usuário somente leitura), o GitHub e o Sentry.
2. **Projetos e serviços:** cadastre cada serviço com o `job` dele no Prometheus e o nome no Loki. É assim que os agentes sabem o que consultar, e só podem consultar o que está cadastrado.
3. **Hosts permitidos:** libere os endereços em `INTEGRATION_ALLOWED_HOSTS` e `HEALTHCHECK_ALLOWED_HOSTS` (proteção contra SSRF).

As operações de recuperação vêm implementadas para o laboratório. Em outra infraestrutura, os agentes investigam e recomendam; para executar, basta implementar as mesmas operações no Recovery MCP (por exemplo, um rollback no seu Kubernetes).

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
  api/          API REST + SSE: auth, RBAC, incidentes, aprovações, laboratório, auditoria
  workers/      filas: investigação, execução da recuperação, verificação
  ai-engine/    agentes, grafos LangGraph, prompts, hub MCP, avaliação
  web/          interface React
  demo-api/     loja de demonstração com 8 falhas reproduzíveis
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
- [Agentes e grafos](docs/agents/README.md) · [LangChain, LangGraph e OpenRouter](docs/agents/LLM_E_LANGGRAPH.md)
- [Servidores MCP](docs/mcp/README.md) · [API](docs/api/README.md) · [Segurança](docs/security/README.md)
- [Avaliação](docs/evaluation/README.md) · [Relatório técnico](docs/RELATORIO_FINAL.md)

---

<div align="center">

**Quer ver rodando no seu ambiente ou conversar sobre o projeto?** Abra uma issue ou fale comigo.

Feito por <b>Rafael Andrade</b>

</div>
