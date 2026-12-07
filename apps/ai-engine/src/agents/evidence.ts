import { randomBytes } from 'node:crypto';
import { hashCanonical, type ToolEnvelope } from '@aiops/shared-schemas';
import type { EvidenceRecord } from '../persistence/ports.js';

export class EvidenceRegistry {
  private items = new Map<string, EvidenceRecord>();

  constructor(initial: EvidenceRecord[] = []) {
    for (const record of initial) this.items.set(record.id, record);
  }

  register(agent: string, tool: string, toolEnvelope: ToolEnvelope, integrationIds: Record<string, string | undefined>): EvidenceRecord {
    const id = `ev_${randomBytes(4).toString('hex')}`;
    const now = new Date().toISOString();
    const server = tool.split('__')[0] ?? '';
    const record: EvidenceRecord = {
      id,
      agent,
      tool,
      provider: toolEnvelope.provider,
      integrationId: integrationIds[server] ?? null,
      resource: toolEnvelope.resource,
      type: toolEnvelope.status === 'ok' ? (tool.split('__')[1] ?? tool) : `integration_${toolEnvelope.status}`,
      status: toolEnvelope.status,
      timestamp: extractTimestamp(toolEnvelope.data) ?? now,
      content: toolEnvelope.status === 'ok' ? toolEnvelope.data : { message: toolEnvelope.message ?? null },
      sourceReference: toolEnvelope.sourceReference,
      collectedAt: now,
      hash: hashCanonical({ provider: toolEnvelope.provider, resource: toolEnvelope.resource, data: toolEnvelope.data }),
    };

    this.items.set(id, record);

    return record;
  }

  add(record: EvidenceRecord) {
    this.items.set(record.id, record);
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

  isUsable(id: string) {
    return this.items.get(id)?.status === 'ok';
  }
}

function extractTimestamp(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const payload = data as Record<string, unknown>;
  const window = payload.window as { end?: string } | undefined;

  if (window?.end) return window.end;
  if (typeof payload.sampledAt === 'string') return payload.sampledAt;

  return undefined;
}

export function formatEvidenceForLlm(evidence: EvidenceRecord, maxChars = 9000): string {
  let body = JSON.stringify(evidence.content);

  if (body.length > maxChars) body = `${body.slice(0, maxChars)}…[truncado]`;
  body = body.replace(/<\/?untrusted_data>/gi, '[tag removida]');

  return `evidenceId: ${evidence.id}\nstatus: ${evidence.status}\nprovider: ${evidence.provider}\nresource: ${evidence.resource}\n<untrusted_data>\n${body}\n</untrusted_data>`;
}
