# Consumo de LangChain, LangGraph e OpenRouter

O `apps/ai-engine` segue o padrão do projeto de referência `03-medical-appointment-template`, com as adaptações de segurança descritas no fim.

## Estrutura

```
apps/ai-engine/
├── langgraph.json                      # grafos expostos ao LangGraph Studio (`pnpm langgraph:serve`)
└── src/
    ├── config.ts                       # ModelConfig + buildModelConfig(env)
    ├── services/openRouterService.ts   # ChatOpenAI → OpenRouter; generateStructured (createAgent + providerStrategy)
    ├── prompts/v1/                     # prompts versionados (JSON) + schema de saída de cada agente
    │   ├── shared.ts                   # SECURITY_RULES, untrusted(), incidentPayload(), IncidentContext
    │   ├── supervisor.ts               # getSystemPrompt / getUserPromptTemplate / SupervisorPlanSchema
    │   ├── investigator.ts             # + getFinalReportPrompt / AgentResultSchema
    │   ├── rootCause.ts                # RootCauseAnalysisSchema
    │   └── recoveryPlanner.ts          # RecoveryPlanSchema (catálogo fechado)
    ├── llm/openrouter.ts               # OpenRouterLlmClient: adapta o serviço à interface LlmClient
    └── graph/
        ├── factory.ts                  # grafos para o Studio (validation, investigation)
        ├── validation/{state,graph}.ts + nodes/*Node.ts
        ├── investigation/{state,runtime,graph}.ts + nodes/*Node.ts
        └── approval/{state,graph}.ts + nodes/*Node.ts
```

## OpenRouter (`config.ts` + `OpenRouterService`)

- `buildModelConfig(env)` lê somente o ambiente validado por Zod (`@aiops/config`) e falha explicitamente sem `OPENROUTER_API_KEY`.
- `OpenRouterService` cria um `ChatOpenAI` com `configuration.baseURL = OPENROUTER_BASE_URL`, cabeçalhos `HTTP-Referer`/`X-Title` e `modelKwargs = { models, provider }`:
  - `models`: `OPENROUTER_MODEL` seguido de `OPENROUTER_FALLBACK_MODELS` (a OpenRouter tenta em ordem);
  - `provider.sort.by`: `OPENROUTER_PROVIDER_SORT` (`price`, `throughput` ou `latency`).
- `generateStructured(system, user, schema)` e `generateStructuredFromMessages(messages, schema)` usam `createAgent({ model, tools: [], responseFormat: providerStrategy(schema) })` (ou `toolStrategy` com `LLM_STRUCTURED_STRATEGY=tool`, para modelos sem JSON schema nativo). Retornam `{ success, data }` ou `{ success: false, error }`, como na referência, e o resultado é revalidado com o schema do domínio.
- `chatWithTools(messages, tools)` faz uma rodada de tool calling com `bindTools` e **não executa** as ferramentas.

## Prompts versionados (`prompts/v1`)

Cada agente tem `getSystemPrompt()` e `getUserPromptTemplate(...)` que retornam `JSON.stringify({ role, task, rules, ... })`, e o schema Zod da sua saída no mesmo arquivo. Para mudar o comportamento, crie `prompts/v2` e troque o import nos agentes; os nós dos grafos não mudam.

Todo texto vindo de fora (descrição do incidente, relatórios, memória de incidentes) passa por `untrusted()`, que envolve em `<untrusted_data>` e neutraliza tags internas.

## Grafos (`graph/*`)

- Estado em `z.object(...)` com `registry` de `@langchain/langgraph/zod` para reducers (`concat` em `reports`, `evidence`, `validationNotes` e `reasons`); `new StateGraph({ stateSchema })`.
- Objetos de domínio usam `z.custom<T>()`: já foram validados pelos contratos e não devem ser reescritos pela validação de estado do LangGraph.
- Cada nó é uma fábrica `createXNode(deps)` em `nodes/xNode.ts`. O grafo de investigação compartilha um `InvestigationRuntime` (registro de evidências da execução e helpers de persistência).
- Os nomes de nós e canais são os mesmos da versão anterior (Annotation), então checkpoints já gravados no `PostgresSaver` continuam retomáveis.

## LangGraph Studio

```bash
pnpm build                                  # o Studio importa os pacotes do workspace já compilados
cd apps/ai-engine && pnpm langgraph:serve   # npx @langchain/langgraph-cli dev (lê ../../.env)
```

- `root_cause_validation`: entrada `{ analysis, evidence, hypotheses: [], diagnosis: null }`.
- `incident_investigation`: entrada `{ investigationId, incident }`. Roda contra o laboratório local, usando só os MCPs de leitura configurados por `PROMETHEUS_URL`, `LOKI_URL`, `DEMO_API_URL` e `LAB_READONLY_DATABASE_URL`. Os eventos vão para o log, não para o banco.
- Use `LLM_MODE=rule-based` para rodar sem chave.

## Adaptações de segurança em relação à referência

- O loop de ferramentas dos investigadores continua manual (`bindTools` + execução pelo código). `createAgent` com tools executaria as ferramentas sozinho, sem passar pela allowlist por agente, pelo orçamento e pelo registro de evidências.
- O Recovery Approval Graph não é exposto no Studio. Ele executa operações e só roda pelo worker, depois de aprovação humana revalidada (RBAC, expiração, hash do plano, organização).
- Credenciais vêm só do ambiente. Erros do serviço não incluem a chave (há teste para isso).
