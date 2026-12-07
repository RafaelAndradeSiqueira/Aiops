import { decryptJson, type PrismaClient } from '@aiops/database';
import type { ResolvedIntegration } from '../mcp/launch-config.js';

export async function loadIntegrations(prisma: PrismaClient, organizationId: string, encryptionKey: string): Promise<ResolvedIntegration[]> {
  const rows = await prisma.integration.findMany({ where: { organizationId } });

  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    config: (row.config ?? {}) as Record<string, unknown>,
    secrets: decryptJson(row.secretsEncrypted, encryptionKey),
  }));
}
