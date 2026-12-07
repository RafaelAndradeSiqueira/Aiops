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
  async dashboard(@Ctx() requestContext: RequestContext) {
    const organization = requestContext.organizationId;
    const database = this.prisma.client;
    const [byStatus, bySeverity, open, pendingApprovals, investigations, resolved, recent] = await Promise.all([
      database.incident.groupBy({ by: ['status'], where: { organizationId: organization }, _count: true }),
      database.incident.groupBy({ by: ['severity'], where: { organizationId: organization, status: { notIn: ['RESOLVED', 'CLOSED'] } }, _count: true }),
      database.incident.count({ where: { organizationId: organization, status: { notIn: ['RESOLVED', 'CLOSED'] } } }),
      database.approval.count({ where: { organizationId: organization, status: 'PENDING', expiresAt: { gt: new Date() } } }),
      database.investigation.findMany({
        where: { organizationId: organization, completedAt: { not: null }, startedAt: { not: null } },
        select: { startedAt: true, completedAt: true, llmCalls: true, toolCalls: true, totalTokens: true, costUsd: true, llmMode: true },
        orderBy: { completedAt: 'desc' },
        take: 200,
      }),
      database.incident.findMany({
        where: { organizationId: organization, resolvedAt: { not: null } },
        select: { detectedAt: true, resolvedAt: true },
        orderBy: { resolvedAt: 'desc' },
        take: 200,
      }),
      database.incident.findMany({
        where: { organizationId: organization },
        orderBy: { detectedAt: 'desc' },
        take: 8,
        include: { service: { select: { name: true } } },
      }),
    ]);
    const avg = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);

    return {
      incidents: {
        open,
        byStatus: Object.fromEntries(byStatus.map((group) => [group.status, group._count])),
        openBySeverity: Object.fromEntries(bySeverity.map((group) => [group.severity, group._count])),
      },
      pendingApprovals,
      investigations: {
        completed: investigations.length,
        avgDurationSeconds: avg(investigations.map((investigation) => (investigation.completedAt!.getTime() - investigation.startedAt!.getTime()) / 1000)),
        avgToolCalls: avg(investigations.map((investigation) => investigation.toolCalls)),
        avgLlmCalls: avg(investigations.map((investigation) => investigation.llmCalls)),
        totalTokens: investigations.reduce((total, investigation) => total + investigation.totalTokens, 0),
        estimatedCostUsd: investigations.reduce((total, investigation) => total + Number(investigation.costUsd), 0),
        byLlmMode: investigations.reduce<Record<string, number>>(
          (countByMode, investigation) => ({ ...countByMode, [investigation.llmMode]: (countByMode[investigation.llmMode] ?? 0) + 1 }),
          {},
        ),
      },
      mttrMinutes: avg(resolved.map((incident) => (incident.resolvedAt!.getTime() - incident.detectedAt.getTime()) / 60000)),
      recentIncidents: recent,
    };
  }

  @Get('incidents/:id')
  async incident(
    @Ctx() requestContext: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('format') format: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const report = await loadIncidentReport(this.prisma, requestContext.organizationId, id);

    if (format !== 'markdown') return report;
    response.setHeader('content-type', 'text/markdown; charset=utf-8');

    return toMarkdown(report);
  }
}

async function loadIncidentReport(prisma: PrismaService, organizationId: string, id: string) {
  const database = prisma.client;
  const incident = await database.incident.findFirst({ where: { id, organizationId }, include: { service: true, history: { orderBy: { createdAt: 'asc' } } } });

  if (!incident) throw new NotFoundException('Incidente não encontrado');
  const investigations = await database.investigation.findMany({
    where: { incidentId: id, organizationId },
    orderBy: { createdAt: 'asc' },
    include: {
      hypotheses: { orderBy: [{ iteration: 'desc' }, { rank: 'asc' }] },
      recoveryPlans: { orderBy: { version: 'asc' }, include: { approvals: true } },
      agentExecutions: { select: { agentName: true, status: true, summary: true, toolCallCount: true, iteration: true } },
    },
  });
  const evidenceIds = new Set<string>();

  for (const investigation of investigations) {
    for (const evidenceId of (investigation.diagnosis as Diagnosis | null)?.evidenceIds ?? []) evidenceIds.add(evidenceId);
    for (const hypothesis of investigation.hypotheses)
      hypothesis.supportingEvidenceIds.concat(hypothesis.contradictingEvidenceIds).forEach((evidenceId) => evidenceIds.add(evidenceId));
  }

  const evidences = await database.evidence.findMany({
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

  for (const investigation of report.investigations) {
    const diagnosis = investigation.diagnosis as Diagnosis | null;

    lines.push(
      `## Investigação ${investigation.id}`,
      '',
      `- Modo: ${investigation.llmMode}${investigation.model ? ` (${investigation.model})` : ''}${investigation.llmMode === 'rule-based' ? ' — modo controlado determinístico, sem LLM' : ''}`,
      `- Status: ${investigation.status}`,
      `- Iterações: ${investigation.iterations} · chamadas LLM: ${investigation.llmCalls} · ferramentas: ${investigation.toolCalls} · tokens: ${investigation.totalTokens}`,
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
      if (diagnosis.limitations?.length) lines.push('Limitações:', ...diagnosis.limitations.map((limitation) => `- ${limitation}`), '');
    }

    if (investigation.hypotheses.length) {
      lines.push('### Hipóteses', '', '| # | Hipótese | Categoria | Score | Status |', '|---|---|---|---|---|');
      for (const hypothesis of investigation.hypotheses)
        lines.push(`| ${hypothesis.rank} | ${hypothesis.title} | ${hypothesis.category} | ${hypothesis.score.toFixed(2)} | ${hypothesis.status} |`);
      lines.push('');
    }

    for (const plan of investigation.recoveryPlans) {
      lines.push(
        `### Plano de recuperação v${plan.version} — ${plan.status}`,
        '',
        plan.summary,
        '',
        `Hash: \`${plan.planHash}\``,
        '',
        ...(plan.steps as Array<{ operation: string; params: unknown }>).map(
          (step, index) => `${index + 1}. \`${step.operation}\` ${JSON.stringify(step.params)}`,
        ),
        '',
      );
      for (const approval of plan.approvals)
        lines.push(
          `- Aprovação ${approval.id}: ${approval.status}${approval.decidedAt ? ` em ${new Date(approval.decidedAt).toISOString()}` : ''}${approval.invalidReason ? ` — ${approval.invalidReason}` : ''}`,
        );
      if (plan.executionResult) lines.push('', '```json', JSON.stringify(plan.executionResult, null, 2), '```');
      lines.push('');
    }
  }

  if (report.evidences.length) {
    lines.push('## Evidências citadas', '', '| ID | Fonte | Recurso | Tipo | Referência |', '|---|---|---|---|---|');
    for (const evidence of report.evidences)
      lines.push(
        `| ${evidence.id} | ${evidence.provider} | ${evidence.resource} | ${evidence.type} | ${String(evidence.sourceReference).replace(/\|/g, '\\|')} |`,
      );
    lines.push('');
  }

  lines.push('## Linha do tempo', '', ...report.incident.history.map((entry) => `- ${new Date(entry.createdAt).toISOString()} — ${entry.message}`), '');

  return lines.join('\n');
}
