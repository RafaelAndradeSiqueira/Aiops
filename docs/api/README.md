# API — AIOps Commander

A especificação completa (OpenAPI) é gerada pelo Swagger em **`http://localhost:3000/docs`**. Este documento resume as convenções e as rotas.

## Convenções

- **Autenticação:** `Authorization: Bearer <JWT>`, obtido em `POST /auth/login`. O token expira em `JWT_EXPIRES_IN` (padrão de 8 h).
- **Tenancy:** o header `X-Organization-Id: <uuid>` é obrigatório nas rotas de organização. O `AccessGuard` confirma que o usuário é membro e lê o papel dele. O `organizationId` **nunca** vem do corpo da requisição.
- **Validação:** `ValidationPipe` com `whitelist` e `forbidNonWhitelisted`. Campos desconhecidos retornam 400.
- **Rate limit:** 300 requisições por minuto por cliente (Throttler global).
- **Erros:** o corpo segue o formato `{ statusCode, message, path, timestamp }`. Erros internos retornam "Erro interno", sem stack; o log registra o erro com segredos mascarados.
- **SSE:** `EventSource` não envia headers. Por isso **apenas** a rota de eventos aceita `?access_token=…&org=…` (`@AllowQueryToken`). Essa é uma limitação conhecida (ver [segurança](../security/README.md)).

## Papéis e permissões

| Permissão | OWNER | ADMIN | RESPONDER | VIEWER |
|---|:-:|:-:|:-:|:-:|
| leitura (`read`) | ✅ | ✅ | ✅ | ✅ |
| `incidents:write`, `investigations:start` | ✅ | ✅ | ✅ | — |
| `projects:write`, `services:write`, `integrations:write`, `members:manage` | ✅ | ✅ | — | — |
| `approvals:decide`, `audit:read` | ✅ | ✅ | — | — |

## Rotas

| Método e rota | Permissão | Descrição |
|---|---|---|
| `POST /auth/login` | pública | Login (bcrypt sempre executado, para não revelar quais e-mails existem; limite de 10 por minuto). Retorna `accessToken`, `user` e `organizations[]` com o papel em cada uma. |
| `POST /auth/register` | pública | Cria um usuário e uma organização própria (o usuário vira OWNER; limite de 5 por minuto). |
| `GET /auth/me` | autenticado | Usuário atual e organizações. |
| `GET /organizations/current` | read | Organização atual. |
| `GET /organizations/current/members` | read | Membros. |
| `POST /organizations/current/members` | members:manage | Adiciona um membro. Não é possível conceder papel acima do próprio. |
| `PATCH /organizations/current/members/:id` | members:manage | Altera o papel de um membro, com a mesma hierarquia. Sempre resta ao menos um OWNER. |
| `GET/POST /projects`, `GET/PATCH/DELETE /projects/:id` | read / projects:write | Projetos. |
| `GET/POST /services`, `GET/PATCH /services/:id` | read / services:write | Serviços. O `healthUrl` é validado contra `HEALTHCHECK_ALLOWED_HOSTS`, e as chaves de telemetria passam por whitelist. |
| `GET /integrations` | read | Lista integrações. **Segredos nunca são retornados**: só os nomes em `configuredSecrets`. |
| `POST /integrations` | integrations:write | Cria integração (`PROMETHEUS`, `LOKI`, `GITHUB`, `SENTRY`, `POSTGRES`, `LAB_DEPLOYMENTS`, `LAB_RECOVERY`; só as chaves de config e segredo previstas para cada provider são aceitas). A URL passa pela allowlist de egress, e os segredos são cifrados com AES-256-GCM. |
| `PATCH /integrations/:id` | integrations:write | Atualiza. **Trocar a URL exige reenviar todos os segredos**, para impedir que segredos existentes sejam reapontados para outro host. |
| `DELETE /integrations/:id` | integrations:write | Remove. |
| `POST /integrations/:id/test` | integrations:write | Faz um probe real de conectividade. O erro é genérico e não vaza resposta nem segredo. |
| `GET /incidents` | read | Lista com filtros (`status`, `severity`, `serviceId`, `q`) e paginação (`page`, `pageSize` ≤ 100). |
| `POST /incidents` | incidents:write | Cria incidente. |
| `GET /incidents/:id` | read | Detalhe com histórico, investigações, hipóteses e planos. |
| `PATCH /incidents/:id` | incidents:write | Severidade e status (`OPEN`, `RESOLVED`, `CLOSED`). |
| `POST /incidents/:id/investigations` | investigations:start | Enfileira uma investigação. Aceita `idempotencyKey` opcional (o mesmo valor retorna a mesma investigação). Retorna **409** se já houver investigação ativa. |
| `GET /investigations?incidentId=` | read | Investigações. |
| `GET /investigations/:id` | read | Detalhe: agentes, chamadas de ferramenta, hipóteses ranqueadas, diagnóstico, planos, tokens e custo. |
| `GET /investigations/:id/evidences` | read | Evidências com `sourceReference`. |
| `GET /investigations/:id/events` (SSE) | read | Eventos ao vivo (`ready`, `heartbeat`, `investigation`). |
| `GET /approvals?status=` | read | Aprovações. |
| `GET /approvals/:id` | read | Detalhe com plano, hash e expiração. |
| `POST /approvals/:id/approve` | approvals:decide | Ver o fluxo abaixo. |
| `POST /approvals/:id/reject` | approvals:decide | Rejeita. Nenhuma ação é executada. |
| `GET /reports/dashboard` | read | Contadores, MTTR e incidentes recentes. |
| `GET /reports/incidents/:id[?format=markdown]` | read | Relatório do incidente em JSON ou Markdown. |
| `GET /audit-logs` | audit:read | Auditoria, com filtros. |
| `GET /lab/scenarios` | read | Ambientes de laboratório (integrações `LAB_RECOVERY`) e o estado de cada cenário de falha. Não expõe token, causa raiz nem recuperação esperada. |
| `POST /lab/environments/:targetId/scenarios/:scenarioId/{enable,disable}` | lab:trigger | Liga ou desliga um cenário de falha no ambiente. Só OWNER/ADMIN; o host passa pela allowlist de integrações e a ação é auditada (`lab.scenario.enabled`/`disabled`). |
| `GET /health` | pública | Saúde do banco e do Redis (com latência). |
| `GET /metrics` | pública | Métricas Prometheus da API. |

### Aprovar um plano (`POST /approvals/:id/approve`)

1. A aprovação precisa pertencer à organização do contexto. Caso contrário, retorna 404.
2. O status precisa ser `PENDING`. Caso contrário, retorna 409.
3. A aprovação não pode estar expirada. Se estiver, é marcada `EXPIRED` e retorna 409.
4. A API recalcula o hash a partir do plano persistido. Se ele for diferente do `planHash` da aprovação, a aprovação é marcada `INVALIDATED` e retorna 409.
5. A aprovação e o plano passam para `APPROVED`. É gravada a auditoria `approval.approved`. O job `recovery-execution` é enfileirado com jobId `decision-<id>`.
6. O worker **revalida tudo de novo** antes de executar (ver [agentes](../agents/README.md#recovery-approval-graph-graphsapprovalts)).

### Exemplo

```bash
TOKEN=$(curl -s localhost:3000/auth/login -H 'content-type: application/json' \
  -d '{"email":"owner@aiops.local","password":"<SEED_PASSWORD>"}' | jq -r .accessToken)
ORG=$(curl -s localhost:3000/auth/me -H "authorization: Bearer $TOKEN" | jq -r '.organizations[0].id')
curl -s localhost:3000/incidents -H "authorization: Bearer $TOKEN" -H "x-organization-id: $ORG"
```
