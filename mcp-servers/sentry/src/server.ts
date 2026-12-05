import { defineTool, httpJson, McpServer, NotConfiguredError, z } from '@aiops/mcp-common';

/**
 * Sentry MCP — consulta issues e eventos via API do Sentry.
 * Requer SENTRY_AUTH_TOKEN, SENTRY_ORG e SENTRY_PROJECT (SENTRY_BASE_URL opcional para self-hosted).
 */
export function createSentryServer(env: NodeJS.ProcessEnv = process.env, fetchJson: typeof httpJson = httpJson): McpServer {
  const server = new McpServer({ name: 'aiops-sentry', version: '0.1.0' });
  const cfg = () => {
    if (!env.SENTRY_AUTH_TOKEN || !env.SENTRY_ORG || !env.SENTRY_PROJECT) {
      throw new NotConfiguredError('Integração Sentry não configurada (SENTRY_AUTH_TOKEN/SENTRY_ORG/SENTRY_PROJECT ausentes)');
    }
    return {
      base: (env.SENTRY_BASE_URL ?? 'https://sentry.io').replace(/\/$/, ''),
      org: env.SENTRY_ORG,
      project: env.SENTRY_PROJECT,
      headers: { authorization: `Bearer ${env.SENTRY_AUTH_TOKEN}` },
    };
  };
  const issueId = z.string().regex(/^\d+$/);

  defineTool(server, 'sentry', 'sentry', {
    name: 'search_issues',
    title: 'Buscar issues',
    description: 'Busca issues não resolvidas do projeto no Sentry (título, contagem, primeira/última ocorrência).',
    input: {
      query: z.string().max(200).default('is:unresolved'),
      statsPeriod: z.enum(['1h', '24h', '14d']).default('24h'),
      limit: z.number().int().min(1).max(25).default(10),
    },
    handler: async ({ query, statsPeriod, limit }) => {
      const c = cfg();
      const q = new URLSearchParams({ query, statsPeriod, limit: String(limit) });
      const rows = await fetchJson<
        Array<{ id: string; title: string; culprit: string; count: string; firstSeen: string; lastSeen: string; level: string; permalink: string }>
      >(`${c.base}/api/0/projects/${c.org}/${c.project}/issues/?${q}`, { headers: c.headers });
      return {
        provider: 'sentry',
        resource: `issues:${c.project}`,
        sourceReference: `${c.base}/organizations/${c.org}/issues/?project=${c.project}`,
        data: rows.map((r) => ({
          id: r.id,
          title: r.title,
          culprit: r.culprit,
          count: Number(r.count),
          firstSeen: r.firstSeen,
          lastSeen: r.lastSeen,
          level: r.level,
          url: r.permalink,
        })),
      };
    },
  });

  defineTool(server, 'sentry', 'sentry', {
    name: 'get_error_details',
    title: 'Detalhes de um erro',
    description: 'Detalhes de uma issue do Sentry, incluindo o último evento com stack trace resumida.',
    input: { issueId },
    handler: async ({ issueId: id }) => {
      const c = cfg();
      const latest = await fetchJson<{
        eventID: string;
        title: string;
        dateCreated: string;
        entries: Array<{
          type: string;
          data: { values?: Array<{ type: string; value: string; stacktrace?: { frames: Array<{ filename: string; function: string; lineNo: number }> } }> };
        }>;
      }>(`${c.base}/api/0/organizations/${c.org}/issues/${id}/events/latest/`, { headers: c.headers });
      const exception = latest.entries.find((e) => e.type === 'exception')?.data.values?.[0];
      return {
        provider: 'sentry',
        resource: `issue:${id}`,
        sourceReference: `${c.base}/organizations/${c.org}/issues/${id}/`,
        data: {
          eventId: latest.eventID,
          title: latest.title,
          at: latest.dateCreated,
          exception: exception ? { type: exception.type, value: exception.value, frames: exception.stacktrace?.frames.slice(-8) } : null,
        },
      };
    },
  });

  defineTool(server, 'sentry', 'sentry', {
    name: 'get_issue_events',
    title: 'Eventos de uma issue',
    description: 'Eventos recentes de uma issue (horário, mensagem, tags) para analisar frequência e padrão temporal.',
    input: { issueId, limit: z.number().int().min(1).max(50).default(20) },
    handler: async ({ issueId: id, limit }) => {
      const c = cfg();
      const rows = await fetchJson<Array<{ eventID: string; dateCreated: string; message: string; tags: Array<{ key: string; value: string }> }>>(
        `${c.base}/api/0/organizations/${c.org}/issues/${id}/events/?per_page=${limit}`,
        { headers: c.headers },
      );
      return {
        provider: 'sentry',
        resource: `issue-events:${id}`,
        sourceReference: `${c.base}/organizations/${c.org}/issues/${id}/events/`,
        data: rows.slice(0, limit).map((e) => ({ id: e.eventID, at: e.dateCreated, message: e.message?.slice(0, 300), tags: e.tags?.slice(0, 10) })),
      };
    },
  });

  return server;
}
