import { defineTool, httpJson, McpServer, NotConfiguredError, z } from '@aiops/mcp-common';

export function createSentryServer(env: NodeJS.ProcessEnv = process.env, fetchJson: typeof httpJson = httpJson): McpServer {
  const server = new McpServer({ name: 'aiops-sentry', version: '0.1.0' });

  const sentryConfig = () => {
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
      const sentry = sentryConfig();
      const searchParams = new URLSearchParams({ query, statsPeriod, limit: String(limit) });
      const rows = await fetchJson<
        Array<{ id: string; title: string; culprit: string; count: string; firstSeen: string; lastSeen: string; level: string; permalink: string }>
      >(`${sentry.base}/api/0/projects/${sentry.org}/${sentry.project}/issues/?${searchParams}`, { headers: sentry.headers });

      return {
        provider: 'sentry',
        resource: `issues:${sentry.project}`,
        sourceReference: `${sentry.base}/organizations/${sentry.org}/issues/?project=${sentry.project}`,
        data: rows.map((issue) => ({
          id: issue.id,
          title: issue.title,
          culprit: issue.culprit,
          count: Number(issue.count),
          firstSeen: issue.firstSeen,
          lastSeen: issue.lastSeen,
          level: issue.level,
          url: issue.permalink,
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
      const sentry = sentryConfig();
      const latest = await fetchJson<{
        eventID: string;
        title: string;
        dateCreated: string;
        entries: Array<{
          type: string;
          data: { values?: Array<{ type: string; value: string; stacktrace?: { frames: Array<{ filename: string; function: string; lineNo: number }> } }> };
        }>;
      }>(`${sentry.base}/api/0/organizations/${sentry.org}/issues/${id}/events/latest/`, { headers: sentry.headers });
      const exception = latest.entries.find((entry) => entry.type === 'exception')?.data.values?.[0];

      return {
        provider: 'sentry',
        resource: `issue:${id}`,
        sourceReference: `${sentry.base}/organizations/${sentry.org}/issues/${id}/`,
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
      const sentry = sentryConfig();
      const rows = await fetchJson<Array<{ eventID: string; dateCreated: string; message: string; tags: Array<{ key: string; value: string }> }>>(
        `${sentry.base}/api/0/organizations/${sentry.org}/issues/${id}/events/?per_page=${limit}`,
        { headers: sentry.headers },
      );

      return {
        provider: 'sentry',
        resource: `issue-events:${id}`,
        sourceReference: `${sentry.base}/organizations/${sentry.org}/issues/${id}/events/`,
        data: rows
          .slice(0, limit)
          .map((event) => ({ id: event.eventID, at: event.dateCreated, message: event.message?.slice(0, 300), tags: event.tags?.slice(0, 10) })),
      };
    },
  });

  return server;
}
