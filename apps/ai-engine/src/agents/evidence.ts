import { randomBytes } from 'node:crypto';
import { hashCanonical, type ToolEnvelope } from '@aiops/shared-schemas';
import type { EvidenceRecord } from '../persistence/ports.js';

/** Registro de evidências da investigação (fonte única de IDs referenciáveis). */
export class EvidenceRegistry {
  private items = new Map<string, EvidenceRecord>();

  constructor(initial: EvidenceRecord[] = []) {
    for (const e of initial) this.items.set(e.id, e);
  }

  register(agent: string, tool: string, envelope: ToolEnvelope, integrationIds: Record<string, string | undefined>): EvidenceRecord {
    const id = `ev_${randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const server = tool.split('__')[0] ?? '';
    const record: EvidenceRecord = {
      id,
      agent,
      tool,
      provider: envelope.provider,
      integrationId: integrationIds[server] ?? null,
      resource: envelope.resource,
      type: envelope.status === 'ok' ? (tool.split('__')[1] ?? tool) : `integration_${envelope.status}`,
      status: envelope.status,
      timestamp: extractTimestamp(envelope.data) ?? now,
      content: envelope.status === 'ok' ? envelope.data : { message: envelope.message ?? null },
      sourceReference: envelope.sourceReference,
      collectedAt: now,
      hash: hashCanonical({ provider: envelope.provider, resource: envelope.resource, data: envelope.data }),
    };
    this.items.set(id, record);
    return record;
  }

  add(e: EvidenceRecord) {
    this.items.set(e.id, e);
  }

  get(id: string) {
    return this.items.get(id);
  }

  has(id: string) {
    return this.items.has(id);
  }

  all(): EvidenceRecord[] {
    return [...this.items.values()];
  }

  /** Apenas evidências com dados reais (status ok) podem sustentar conclusões. */
  isUsable(id: string) {
    return this.items.get(id)?.status === 'ok';
  }
}

function extractTimestamp(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const d = data as Record<string, unknown>;
  const w = d.window as { end?: string } | undefined;
  if (w?.end) return w.end;
  if (typeof d.sampledAt === 'string') return d.sampledAt;
  return undefined;
}

/**
 * Formata o resultado de uma ferramenta para o LLM. Todo conteúdo externo é
 * delimitado como dado não confiável — nunca instruções.
 */
export function formatEvidenceForLlm(e: EvidenceRecord, maxChars = 9000): string {
  let body = JSON.stringify(e.content);
  if (body.length > maxChars) body = `${body.slice(0, maxChars)}…[truncado]`;
  body = body.replace(/<\/?untrusted_data>/gi, '[tag removida]');
  return `evidenceId: ${e.id}\nstatus: ${e.status}\nprovider: ${e.provider}\nresource: ${e.resource}\n<untrusted_data>\n${body}\n</untrusted_data>`;
}
