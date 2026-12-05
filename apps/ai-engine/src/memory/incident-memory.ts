import { findSimilarIncidents, setIncidentEmbedding, type PrismaClient } from '@aiops/database';
import type { EmbeddingProvider } from './embeddings.js';

export function memoryText(input: { serviceName: string; environment: string; symptoms: string; errors: string; rootCause?: string; resolution?: string }) {
  return [
    `serviço ${input.serviceName} ambiente ${input.environment}`,
    `sintomas: ${input.symptoms}`,
    `erros: ${input.errors}`,
    input.rootCause ? `causa: ${input.rootCause}` : '',
    input.resolution ? `solução: ${input.resolution}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Indexa na memória de longo prazo um incidente RESOLVIDO cuja recuperação foi
 * verificada. Hipóteses não confirmadas nunca são indexadas.
 */
export async function indexResolvedIncident(
  prisma: PrismaClient,
  embeddings: EmbeddingProvider,
  incidentId: string,
): Promise<{ indexed: boolean; reason?: string }> {
  const incident = await prisma.incident.findUnique({
    where: { id: incidentId },
    include: {
      service: true,
      investigations: {
        orderBy: { createdAt: 'desc' },
        take: 1,
        include: {
          recoveryPlans: { where: { status: 'EXECUTED' }, orderBy: { version: 'desc' }, take: 1 },
          evidences: { where: { type: 'aggregate_errors' }, take: 1 },
        },
      },
    },
  });
  if (!incident) return { indexed: false, reason: 'incidente não encontrado' };
  if (incident.status !== 'RESOLVED') return { indexed: false, reason: 'incidente não resolvido' };
  const inv = incident.investigations[0];
  const plan = inv?.recoveryPlans[0];
  const diagnosis = inv?.diagnosis as { title?: string; explanation?: string; conclusive?: boolean } | null;
  const result = plan?.executionResult as { verification?: { passed?: boolean } } | null;
  if (!inv || !plan || !diagnosis?.conclusive || !result?.verification?.passed)
    return { indexed: false, reason: 'causa raiz não confirmada por recuperação verificada' };

  const groups = ((inv.evidences[0]?.content as { groups?: Array<{ sampleMessage: string; count: number }> } | undefined)?.groups ?? []).slice(0, 5);
  const errors = groups.map((g) => `${g.sampleMessage} (${g.count}x)`).join('; ') || 'sem erros agregados';
  const fields = {
    serviceName: incident.service.name,
    environment: incident.environment,
    symptoms: `${incident.title}. ${incident.description}`.slice(0, 2000),
    errors: errors.slice(0, 2000),
    rootCause: `${diagnosis.title ?? ''}: ${diagnosis.explanation ?? ''}`.slice(0, 3000),
    resolution: `${plan.summary} — ${JSON.stringify(plan.steps)}`.slice(0, 2000),
  };
  const content = memoryText(fields);
  const vector = await embeddings.embed(content);
  const row = await prisma.incidentEmbedding.upsert({
    where: { incidentId },
    create: {
      organizationId: incident.organizationId,
      incidentId,
      ...fields,
      recoveryOutcome: 'verificada com sucesso',
      content,
      embeddingModel: embeddings.model,
    },
    update: { ...fields, recoveryOutcome: 'verificada com sucesso', content, embeddingModel: embeddings.model },
  });
  await setIncidentEmbedding(prisma, row.id, vector);
  return { indexed: true };
}

export async function recallSimilarIncidents(
  prisma: PrismaClient,
  embeddings: EmbeddingProvider,
  organizationId: string,
  incident: { id: string; serviceName: string; environment: string; title: string; description: string },
) {
  const vector = await embeddings.embed(
    memoryText({ serviceName: incident.serviceName, environment: incident.environment, symptoms: `${incident.title}. ${incident.description}`, errors: '' }),
  );
  const rows = await findSimilarIncidents(prisma, organizationId, vector, { limit: 3, excludeIncidentId: incident.id, embeddingModel: embeddings.model });
  return rows
    .filter((r) => r.similarity >= 0.15)
    .map((r) => ({ symptoms: r.symptoms, rootCause: r.rootCause, resolution: r.resolution, similarity: Number(r.similarity) }));
}
