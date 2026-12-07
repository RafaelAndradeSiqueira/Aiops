# Agentes e grafos

Código: `apps/ai-engine/src/agents/` (agentes), `apps/ai-engine/src/prompts/` (prompts versionados), `apps/ai-engine/src/graph/` (grafos: `state.ts`, `graph.ts` e nós definidos no próprio `graph.ts`) e `packages/shared-schemas/src/agents.ts` (contratos Zod).

Como o motor consome LangChain, LangGraph e OpenRouter: [LLM_E_LANGGRAPH.md](LLM_E_LANGGRAPH.md).

## Agentes

| Agente | Responsabilidade | Ferramentas (allowlist) |
|---|---|---|
| `supervisor` | Lê o incidente e o contexto. Monta o plano de investigação com tarefas por especialista e objetivos. | nenhuma |
| `log_analyst` | Padrões de erro, stack traces, picos de log e issues do Sentry. | `logs__search_logs`, `logs__get_log_context`, `logs__aggregate_errors`, `sentry__search_issues`, `sentry__get_error_details`, `sentry__get_issue_events` |
| `metrics_analyst` | Indicadores RED, saturação e comparação de janelas. | `observability__*` (4 ferramentas) |
| `deployment_analyst` | Mudanças recentes: deployments, commits e PRs. | `deployment__*` (3) e `github__*` (4) |
| `database_analyst` | Conexões, consultas lentas, locks e métricas do banco. | `database__*` (4) e `observability__query_metrics` |
| `root_cause_analyst` | Correlaciona os relatórios e propõe hipóteses ranqueáveis. Cada hipótese cita evidências pró e contra por ID. Pode pedir investigação adicional. | nenhuma |
| `recovery_planner` | Gera o plano usando **apenas** operações do catálogo fechado. | nenhuma |

A allowlist fica em `AGENT_TOOL_ALLOWLIST` (`packages/shared-schemas/src/tools.ts`). Nenhum agente recebe ferramenta do Recovery MCP.

Cada especialista roda um loop de tool-calling com estes limites:
- No máximo `AGENT_MAX_TOOL_CALLS` chamadas.
- Timeout por chamada MCP.
- A saída final é validada contra `agentResultSchema`. Se a saída for inválida, o agente tem uma chance de corrigir. Se falhar de novo, o relatório é marcado como `failed`.

## Evidências

- Cada chamada de ferramenta gera uma `Evidence` com:
  - id estável;
  - `provider`, `resource` e `sourceReference` (por exemplo, a query PromQL ou LogQL usada);
  - status (`ok`, `not_configured` ou `error`);
  - hash do conteúdo.
- Antes de entrar no prompt, o conteúdo é truncado e envolvido em `<untrusted_data>…</untrusted_data>`. Tags de mesmo nome que apareçam dentro do conteúdo são neutralizadas, para impedir o fechamento antecipado do bloco.
- O system prompt manda tratar esse bloco exclusivamente como dado.
- Evidência com status diferente de `ok` nunca sustenta hipótese.

## Investigation Graph (`graph/investigation/`)

```
START → load_context → supervisor_plan ─(Send por tarefa)→ investigator → collect → root_cause → validate
validate ─ diagnosis ─────────────► recovery_planner → create_approval → END
         ─ insuficiente, iteração < INVESTIGATION_MAX_ITERATIONS → reinvestigate ─(Send)→ investigator …
         ─ insuficiente, limite atingido ─► finalize (diagnóstico inconclusivo) → END
```

O nó `load_context` faz o seguinte:
- Carrega o incidente e o serviço com a telemetria configurada.
- Lista as integrações da organização.
- Consulta a **memória** de incidentes semelhantes já resolvidos e verificados (pgvector, filtrado por organização). A memória entra no prompt como contexto auxiliar marcado "NÃO é evidência desta investigação".

## Validation Subgraph (`graph/validation/`)

O subgrafo é determinístico: é código, não LLM, e roda igual nos dois modos.

1. **supporting**: descarta IDs de evidência inexistentes ou sem dados. Uma referência inventada não conta, e o descarte fica registrado em `reasons`.
2. **contradicting**: mantém só contra-evidências reais.
3. **coverage**: fração dos analistas (fontes) que sustentam a hipótese.
4. **compare**: `score = 0.45·confiança + 0.35·cobertura + 0.2·min(1, suporte/3) − 0.25·min(1, contra/2)`. Uma hipótese sem suporte recebe score 0.
5. **classify**: hipóteses sem suporte ficam `REJECTED`. A líder vira `MOST_LIKELY` só se `score ≥ 0.35` **e** tiver margem `≥ 0.05` sobre a segunda.
6. **decide**: o diagnóstico é conclusivo se houver `MOST_LIKELY` **e** o Root Cause Analyst tiver declarado evidência suficiente. Caso contrário, `needs_more_investigation`.

Os limiares são heurísticos e não foram calibrados com dados de LLM real.

## Recovery Approval Graph (`graph/approval/`)

```
receive_plan → validate_operations ─(inválido)→ END
            → assess_risk → create_approval → wait_decision [interrupt()]
wait_decision ─ REJECTED → finalize_rejected → END
              ─ APPROVED → revalidate ─(bloqueado)→ END (aprovação INVALIDATED, auditoria)
                         → execute → verify → audit_and_update → END
```

- `revalidate` chama `checkExecutionAuthorization` (`recovery/authorization.ts`), que verifica:
  - aprovação `APPROVED` e não expirada;
  - aprovador ainda membro da organização e com papel `approvals:decide` **no momento da execução**;
  - mesma organização;
  - plano não substituído por versão mais nova;
  - versão, serviço e ambiente idênticos aos aprovados;
  - hash recalculado do plano persistido idêntico ao hash aprovado;
  - toda operação válida no `recoveryOperationSchema`.
- `execute` chama o Recovery MCP passo a passo e audita cada passo com `approvalId` e `planHash`.
- `verify` faz até `VERIFICATION_ATTEMPTS` checagens:
  - `error_rate_below` (5xx **e 409**);
  - `p95_latency_below_ms` (ignora as rotas `/lab` e `/deps`);
  - `health_endpoint_ok`.

## Orçamento e custo

- `Budget` limita, por investigação, as chamadas (`INVESTIGATION_MAX_LLM_CALLS`) e os tokens (`INVESTIGATION_MAX_TOKENS`).
- O custo só é calculado se `LLM_PRICE_PER_MTOK_INPUT/OUTPUT` estiverem definidos. Não há tabela de preços embutida e o custo nunca é inventado.
- Estourar o orçamento encerra a investigação com o motivo registrado.

## Modo rule-based

`llm/rule-based.ts` implementa a mesma interface `LlmClient`:

- **Escolha de ferramentas:** por agente, com roteiro fixo.
- **Hipóteses:** derivadas de detectores sobre as evidências reais:
  - erros HTTP por rota e status (`409→database_lock`, `503→connection_pool_exhaustion`, `504→dependency_failure`, `500→application_error`, com limiar ≥ 0,05 req/s);
  - locks e consultas lentas no banco;
  - CPU;
  - latência;
  - deploy recente com `RangeError`, que promove a hipótese a `deployment_regression`.
- **Ruído:** grupos de erro cujo `lastSeen` é anterior a 3 min do fim da janela são ignorados, porque são erros que já cessaram.

O modo serve para validar o pipeline, as barreiras de segurança e a UI sem LLM. **Os números dele não medem a capacidade de um LLM.**
