import { Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Ctx, type RequestContext } from '../common/context.js';
import { PrismaService } from '../common/prisma.service.js';

type Diagnosis = {
  title?: string;
  category?: string;
  explanation?: string;
  confidence?: number;
  evidenceIds?: string[];
  limitations?: string[];
  conclusive?: boolean;
};

@ApiTags('reports')
@ApiBearerAuth()
@Controller('reports')
export class ReportsController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get('dashboard')
  async dashboard(@Ctx() ctx: RequestContext) {
    const org = ctx.organizationId;
    const db = this.prisma.client;
    const [byStatus, bySeverity, open, pendingApprovals, investigations, resolved, recent] = await Promise.all([
      db.incident.groupBy({ by: ['status'], where: { organizationId: org }, _count: true }),
      db.incident.groupBy({ by: ['severity'], where: { organizationId: org, status: { notIn: ['RESOLVED', 'CLOSED'] } }, _count: true }),
      db.incident.count({ where: { organizationId: org, status: { notIn: ['RESOLVED', 'CLOSED'] } } }),
      db.approval.count({ where: { organizationId: org, status: 'PENDING', expiresAt: { gt: new Date() } } }),
      db.investigation.findMany({
        where: { organizationId: org, completedAt: { not: null }, startedAt: { not: null } },
        select: { startedAt: true, completedAt: true, llmCalls: true, toolCalls: true, totalTokens: true, costUsd: true, llmMode: true },
        orderBy: { completedAt: 'desc' },
        take: 200,
      }),
      db.incident.findMany({
        where: { organizationId: org, resolvedAt: { not: null } },
        select: { detectedAt: true, resolvedAt: true },
        orderBy: { resolvedAt: 'desc' },
        take: 200,
      }),
      db.incident.findMany({ where: { organizationId: org }, orderBy: { detectedAt: 'desc' }, take: 8, include: { service: { select: { name: true } } } }),
    ]);
    const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

    return {
      incidents: {
        open,
        byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count])),
        openBySeverity: Object.fromEntries(bySeverity.map((r) => [r.severity, r._count])),
      },
      pendingApprovals,
      investigations: {
        completed: investigations.length,
        avgDurationSeconds: avg(investigations.map((i) => (i.completedAt!.getTime() - i.startedAt!.getTime()) / 1000)),
        avgToolCalls: avg(investigations.map((i) => i.toolCalls)),
        avgLlmCalls: avg(investigations.map((i) => i.llmCalls)),
        totalTokens: investigations.reduce((a, i) => a + i.totalTokens, 0),
        estimatedCostUsd: investigations.reduce((a, i) => a + Number(i.costUsd), 0),
        byLlmMode: investigations.reduce<Record<string, number>>((acc, i) => ({ ...acc, [i.llmMode]: (acc[i.llmMode] ?? 0) + 1 }), {}),
      },
      mttrMinutes: avg(resolved.map((r) => (r.resolvedAt!.getTime() - r.detectedAt.getTime()) / 60000)),
      recentIncidents: recent,
    };
  }

  @Get('incidents/:id')
  async incident(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('format') format: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const report = await loadIncidentReport(this.prisma, ctx.organizationId, id);

    if (format !== 'markdown') return report;
    res.setHeader('content-type', 'text/markdown; charset=utf-8');

    return toMarkdown(report);
  }
}

async function loadIncidentReport(prisma: PrismaService, organizationId: string, id: string) {
  const db = prisma.client;
  const incident = await db.incident.findFirst({ where: { id, organizationId }, include: { service: true, history: { orderBy: { createdAt: 'asc' } } } });

  if (!incident) throw new NotFoundException('Incidente não encontrado');
  const investigations = await db.investigation.findMany({
    where: { incidentId: id, organizationId },
    orderBy: { createdAt: 'asc' },
    include: {
      hypotheses: { orderBy: [{ iteration: 'desc' }, { rank: 'asc' }] },
      recoveryPlans: { orderBy: { version: 'asc' }, include: { approvals: true } },
      agentExecutions: { select: { agentName: true, status: true, summary: true, toolCallCount: true, iteration: true } },
    },
  });
  const evidenceIds = new Set<string>();

  for (const inv of investigations) {
    for (const e of (inv.diagnosis as Diagnosis | null)?.evidenceIds ?? []) evidenceIds.add(e);
    for (const h of inv.hypotheses) h.supportingEvidenceIds.concat(h.contradictingEvidenceIds).forEach((e) => evidenceIds.add(e));
  }

  const evidences = await db.evidence.findMany({
    where: { id: { in: [...evidenceIds] }, organizationId },
    select: { id: true, provider: true, resource: true, type: true, timestamp: true, sourceReference: true, content: true },
  });

  return { generatedAt: new Date().toISOString(), incident, investigations, evidences };
}

function toMarkdown(report: Awaited<ReturnType<typeof loadIncidentReport>>): string {
  const { incident } = report;
  const lines: string[] = [
    `# Relatório de incidente: ${incident.title}`,
    '',
    `- Serviço: ${incident.service.name} (${incident.environment})`,
    `- Severidade: ${incident.severity}`,
    `- Status: ${incident.status}`,
    `- Detectado: ${new Date(incident.detectedAt).toISOString()}`,
    `- Resolvido: ${incident.resolvedAt ? new Date(incident.resolvedAt).toISOString() : '—'}`,
    `- Gerado em: ${report.generatedAt}`,
    '',
    '## Descrição',
    '',
    incident.description,
    '',
  ];

  for (const inv of report.investigations) {
    const diagnosis = inv.diagnosis as Diagnosis | null;

    lines.push(
      `## Investigação ${inv.id}`,
      '',
      `- Modo: ${inv.llmMode}${inv.model ? ` (${inv.model})` : ''}${inv.llmMode === 'rule-based' ? ' — modo controlado determinístico, sem LLM' : ''}`,
      `- Status: ${inv.status}`,
      `- Iterações: ${inv.iterations} · chamadas LLM: ${inv.llmCalls} · ferramentas: ${inv.toolCalls} · tokens: ${inv.totalTokens}`,
      '',
    );

    if (diagnosis) {
      lines.push(
        '### Diagnóstico',
        '',
        `**${diagnosis.title ?? '—'}** (${diagnosis.category ?? '—'}, confiança ${diagnosis.confidence ?? '—'}, ${diagnosis.conclusive ? 'conclusivo' : 'NÃO conclusivo'})`,
        '',
        diagnosis.explanation ?? '',
        '',
        `Evidências: ${(diagnosis.evidenceIds ?? []).join(', ') || '—'}`,
        '',
      );
      if (diagnosis.limitations?.length) lines.push('Limitações:', ...diagnosis.limitations.map((l) => `- ${l}`), '');
    }

    if (inv.hypotheses.length) {
      lines.push('### Hipóteses', '', '| # | Hipótese | Categoria | Score | Status |', '|---|---|---|---|---|');
      for (const h of inv.hypotheses) lines.push(`| ${h.rank} | ${h.title} | ${h.category} | ${h.score.toFixed(2)} | ${h.status} |`);
      lines.push('');
    }

    for (const p of inv.recoveryPlans) {
      lines.push(
        `### Plano de recuperação v${p.version} — ${p.status}`,
        '',
        p.summary,
        '',
        `Hash: \`${p.planHash}\``,
        '',
        ...(p.steps as Array<{ operation: string; params: unknown }>).map((s, n) => `${n + 1}. \`${s.operation}\` ${JSON.stringify(s.params)}`),
        '',
      );
      for (const a of p.approvals)
        lines.push(
          `- Aprovação ${a.id}: ${a.status}${a.decidedAt ? ` em ${new Date(a.decidedAt).toISOString()}` : ''}${a.invalidReason ? ` — ${a.invalidReason}` : ''}`,
        );
      if (p.executionResult) lines.push('', '```json', JSON.stringify(p.executionResult, null, 2), '```');
      lines.push('');
    }
  }

  if (report.evidences.length) {
    lines.push('## Evidências citadas', '', '| ID | Fonte | Recurso | Tipo | Referência |', '|---|---|---|---|---|');
    for (const e of report.evidences)
      lines.push(`| ${e.id} | ${e.provider} | ${e.resource} | ${e.type} | ${String(e.sourceReference).replace(/\|/g, '\\|')} |`);
    lines.push('');
  }

  lines.push('## Linha do tempo', '', ...report.incident.history.map((h) => `- ${new Date(h.createdAt).toISOString()} — ${h.message}`), '');

  return lines.join('\n');
}
