import type { PrismaClient } from './generated/prisma/client.js';

export const EMBEDDING_DIMENSIONS = 1536;

export function toVectorLiteral(values: number[]): string {
  if (values.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`Embedding com ${values.length} dimensões; esperado ${EMBEDDING_DIMENSIONS}`);
  }
  if (values.some((v) => !Number.isFinite(v))) throw new Error('Embedding contém valores não finitos');
  return `[${values.join(',')}]`;
}

export async function setIncidentEmbedding(prisma: PrismaClient, id: string, values: number[]): Promise<void> {
  const literal = toVectorLiteral(values);
  await prisma.$executeRaw`UPDATE incident_embeddings SET embedding = ${literal}::vector WHERE id = ${id}::uuid`;
}

export interface SimilarIncident {
  incidentId: string;
  serviceName: string;
  environment: string;
  symptoms: string;
  rootCause: string;
  resolution: string;
  recoveryOutcome: string;
  similarity: number;
}

/** Busca por similaridade de cosseno, SEMPRE filtrada pela organização. */
export async function findSimilarIncidents(
  prisma: PrismaClient,
  organizationId: string,
  values: number[],
  opts: { limit?: number; excludeIncidentId?: string; embeddingModel: string },
): Promise<SimilarIncident[]> {
  const literal = toVectorLiteral(values);
  const limit = Math.min(Math.max(opts.limit ?? 3, 1), 10);
  const exclude = opts.excludeIncidentId ?? '00000000-0000-0000-0000-000000000000';
  return prisma.$queryRaw<SimilarIncident[]>`
    SELECT incident_id AS "incidentId", service_name AS "serviceName", environment,
           symptoms, root_cause AS "rootCause", resolution, recovery_outcome AS "recoveryOutcome",
           1 - (embedding <=> ${literal}::vector) AS similarity
    FROM incident_embeddings
    WHERE organization_id = ${organizationId}::uuid
      AND incident_id <> ${exclude}::uuid
      AND embedding_model = ${opts.embeddingModel}
      AND embedding IS NOT NULL
    ORDER BY embedding <=> ${literal}::vector
    LIMIT ${limit}`;
}
