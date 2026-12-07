# Modelo de segurança

## Princípios

1. **O LLM nunca executa ações.** Ele lê evidências e propõe. Quem executa é código determinístico (o executor dos workers), e somente depois de uma aprovação humana válida.
2. **A autorização é decidida por código, nunca pelo modelo.** `checkExecutionAuthorization` (`apps/ai-engine/src/recovery/authorization.ts`) é avaliada no backend imediatamente antes da execução.
3. **Dados externos não são confiáveis.** Logs, métricas, commits, respostas de API e o conteúdo do banco entram no prompt dentro de `<untrusted_data>`. O system prompt manda ignorar instruções contidas nesses blocos.
4. **Privilégio mínimo por camada:**
   - Cada agente vê apenas as ferramentas da sua allowlist.
   - Os MCPs de leitura recebem apenas as credenciais da organização dona da investigação.
   - O banco investigado é acessado por um role somente leitura.
   - O Recovery MCP fica fora do alcance dos agentes.

## Ameaças e controles

| Ameaça | Controle | Onde | Teste |
|---|---|---|---|
| Prompt injection via logs, commits ou respostas de API | Delimitação `<untrusted_data>` com neutralização de tags internas; system prompt explícito; nenhuma ferramenta de escrita exposta; saída validada por Zod; o executor ignora qualquer texto do LLM e só aceita operações do catálogo | `agents/evidence.ts`, `agents/prompts.ts`, `shared-schemas/recovery.ts` | `validation-and-agents.test.ts` (delimitação e allowlist) |
| LLM inventa evidência | IDs citados são checados contra o registro de evidências. Referência inexistente ou sem dados é descartada e registrada. Hipótese sem suporte real é rejeitada. | `graphs/validation.ts`, `agents/agents.ts` | `validation-and-agents.test.ts` |
| LLM propõe ação fora do catálogo ou com parâmetros arbitrários | `recoveryOperationSchema` (união discriminada estrita, params `.strict()`, enums e regex) validado no planner, no grafo de aprovação, na revalidação e no próprio Recovery MCP | `shared-schemas/recovery.ts`, `mcp-servers/recovery` | `authorization.test.ts` |
| Execução sem aprovação, com aprovação expirada, com plano adulterado ou de outra organização | A API valida status, expiração, papel e hash recalculado. O worker revalida tudo, incluindo o **papel atual** do aprovador, a versão mais recente do plano, o serviço e o ambiente. | `modules/approvals.ts`, `recovery/authorization.ts` | `authorization.test.ts`, `api.test.ts` (hash adulterado, expirada, cross-org) |
| Vazamento entre organizações | `organizationId` sempre vem do contexto autenticado (membership verificada). Toda query filtra por ele. MCP com `ALLOWED_SERVICES`. PromQL com escopo obrigatório por `job`. Memória filtrada por organização. | `common/access.guard.ts`, módulos, `mcp-servers/observability` | `api.test.ts` (tenancy), `mcp-lab.integration.test.ts` (bypass PromQL) |
| Escalada de papel | Hierarquia OWNER > ADMIN > RESPONDER > VIEWER. Ninguém concede papel acima do próprio. Sempre há ao menos um OWNER. | `modules/organizations.ts` | sem teste automatizado; `api.test.ts` cobre VIEWER e RESPONDER |
| SSRF via health check ou integrações | Allowlists `HEALTHCHECK_ALLOWED_HOSTS` e `INTEGRATION_ALLOWED_HOSTS` (só http/https, sem credenciais na URL). Na connection string Postgres, apenas os parâmetros `sslmode`, `application_name`, `connect_timeout` e `schema`. Probe com erro genérico. | `shared-schemas/tools.ts`, `modules/integrations.ts` | `schemas-and-crypto.test.ts` |
| Exfiltração de segredo reapontando a URL de uma integração | Trocar a URL exige reenviar **todos** os segredos configurados, que substituem os antigos sem merge | `modules/integrations.ts` | `api.test.ts` |
| Vazamento de segredos | Segredos só via env ou `integrations.secrets_encrypted` (AES-256-GCM, IV aleatório de 12 bytes, auth tag). A API retorna só os nomes dos segredos configurados. O logger pino tem `redact` de caminhos sensíveis e `scrubSecrets` (chaves OpenRouter, LangSmith e GitHub, Bearer, senha em URL Postgres). Os MCPs sanitizam erros. | `packages/database/src/crypto.ts`, `packages/logger` | `schemas-and-crypto.test.ts` |
| SQL arbitrário no banco investigado | O Database MCP só tem consultas fixas. Role `aiops_readonly` com `pg_monitor`, `default_transaction_read_only=on` e `statement_timeout=5s`. Cada consulta roda em `BEGIN READ ONLY`. | `mcp-servers/database`, `infrastructure/postgres/init/01-lab.sql` | `mcp-lab.integration.test.ts` cobre só a leitura; a recusa de escrita não tem teste automatizado |
| Força bruta e abuso | Throttler global de 300/min. Login limitado a 10/min e registro a 5/min. Senhas com bcrypt (custo 12 no registro). `bcrypt.compare` é sempre executado, para não revelar quais e-mails existem. | `app.module.ts`, `modules/auth.ts` | — |
| Execução duplicada | jobIds determinísticos (`decision-<approvalId>`). Aprovação passa a `EXECUTED` ao final. Reconciliador idempotente. | `apps/workers` | — |

## Auditoria

`audit_logs` registra:
- criação de organização;
- mudança de membros;
- criação, alteração e remoção de integrações (sem segredos);
- início de investigação;
- decisões de aprovação;
- invalidações e expirações;
- cada passo de recuperação (com `approvalId` e `planHash`);
- sucesso ou falha da recuperação;
- verificação de estabilidade.

Os servidores MCP também emitem auditoria em JSON no stderr. A rota `GET /audit-logs` exige `audit:read`.

## Limitações conhecidas (não resolvidas)

- **Token na query string do SSE.** `EventSource` não envia headers, por isso apenas a rota de eventos aceita `?access_token=`. O token pode aparecer em logs de proxy. A mitigação recomendada para produção é um ticket SSE de curta duração e uso único, ou cookie `HttpOnly` com `SameSite`.
- **Token do frontend em `sessionStorage`.** O token fica acessível a scripts da página; um XSS o exporia. Não há CSP configurada.
- **Nomes das flags revelam a categoria.** No laboratório, o nome da flag (por exemplo, `deadlock`) aparece em evidências e torna o planejamento mais fácil do que num sistema real.
- **Probe de integração é egress real** para hosts da allowlist. Um ADMIN consegue gerar tráfego para esses hosts.
- **Credenciais de laboratório fixas** no SQL de init (`lab_app`, `aiops_readonly`) e senha padrão do seed. Servem apenas para o ambiente local e **não devem ser usadas fora dele**.
- **Histórico do git:** o commit `e797eea` contém `tmp-e2e.env`, com um JWT local de 8 h assinado pelo `JWT_SECRET` local. O token já expirou e só vale para aquele segredo local. O arquivo foi removido do índice em `4bc6877` e o histórico **não** foi reescrito, porque o repositório não tem remoto. Se o repositório for publicado, rotacione o `JWT_SECRET` local.
- **Sem MFA, recuperação de senha ou SSO.**
- **O modo `openrouter` nunca foi exercitado.** A eficácia das defesas contra prompt injection frente a um LLM real **não foi medida**.
