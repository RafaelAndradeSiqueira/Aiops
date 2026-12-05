import { audit, defineTool, httpJson, McpServer, NotConfiguredError, z } from '@aiops/mcp-common';

/**
 * Recovery MCP — operações de recuperação de um CATÁLOGO FECHADO.
 *
 * Este servidor NUNCA é exposto a agentes LLM. Ele é iniciado apenas pelo executor
 * de recuperação dos workers, depois que o backend validou RBAC, aprovação, hash do
 * plano e pré-condições. Mesmo assim, cada chamada exige approvalId e planHash para
 * auditoria, e o servidor só executa se RECOVERY_EXECUTION_ENABLED=true.
 * Não há shell, SQL genérico ou execução de código fornecido pelo LLM.
 */
const FLAGS = ['http-500', 'slow-query', 'connection-pool', 'high-cpu', 'bad-deployment', 'dependency-timeout', 'deadlock', 'latency-degradation'] as const;

export function createRecoveryServer(env: NodeJS.ProcessEnv = process.env, fetchJson: typeof httpJson = httpJson): McpServer {
  const server = new McpServer({ name: 'aiops-recovery', version: '0.1.0' });
  const authz = { approvalId: z.string().uuid(), planHash: z.string().regex(/^[0-9a-f]{64}$/) };

  const call = async (path: string, body: unknown, ctx: { approvalId: string; planHash: string }, operation: string) => {
    if (env.RECOVERY_EXECUTION_ENABLED !== 'true') throw new NotConfiguredError('Execução de recuperação desabilitada neste processo');
    if (!env.LAB_RECOVERY_URL || !env.LAB_ADMIN_TOKEN) throw new NotConfiguredError('Integração de recuperação do laboratório não configurada');
    audit('recovery', { operation, approvalId: ctx.approvalId, planHash: ctx.planHash, phase: 'executing' });
    const base = env.LAB_RECOVERY_URL.replace(/\/$/, '');
    const result = await fetchJson(`${base}${path}`, { method: 'POST', body, headers: { 'x-lab-admin-token': env.LAB_ADMIN_TOKEN }, timeoutMs: 15_000 });
    return { provider: 'lab-recovery', resource: operation, sourceReference: `${base}${path}`, data: result };
  };

  defineTool(server, 'recovery', 'lab-recovery', {
    name: 'disable_feature_flag',
    title: 'Desativar feature flag',
    description: 'Desativa uma feature flag do serviço do laboratório.',
    input: { ...authz, flag: z.enum(FLAGS) },
    handler: ({ flag, approvalId, planHash }) => call('/lab/recovery/disable-feature-flag', { flag }, { approvalId, planHash }, 'disable_feature_flag'),
  });

  defineTool(server, 'recovery', 'lab-recovery', {
    name: 'rollback_deployment',
    title: 'Rollback de deployment',
    description: 'Reativa uma versão anterior existente no histórico de deployments.',
    input: { ...authz, targetVersion: z.string().regex(/^v\d+\.\d+\.\d+$/) },
    handler: ({ targetVersion, approvalId, planHash }) => call('/lab/recovery/rollback', { targetVersion }, { approvalId, planHash }, 'rollback_deployment'),
  });

  defineTool(server, 'recovery', 'lab-recovery', {
    name: 'reset_connection_pool',
    title: 'Recriar connection pool',
    description: 'Recria o pool de conexões do serviço, descartando conexões vazadas.',
    input: { ...authz },
    handler: ({ approvalId, planHash }) => call('/lab/recovery/reset-connection-pool', {}, { approvalId, planHash }, 'reset_connection_pool'),
  });

  defineTool(server, 'recovery', 'lab-recovery', {
    name: 'cancel_blocking_queries',
    title: 'Cancelar consultas bloqueadoras',
    description: 'Cancela consultas do próprio serviço que bloqueiam outras há mais de N segundos.',
    input: { ...authz, minDurationSeconds: z.number().int().min(1).max(3600) },
    handler: ({ minDurationSeconds, approvalId, planHash }) =>
      call('/lab/recovery/cancel-blocking-queries', { minDurationSeconds }, { approvalId, planHash }, 'cancel_blocking_queries'),
  });

  return server;
}
