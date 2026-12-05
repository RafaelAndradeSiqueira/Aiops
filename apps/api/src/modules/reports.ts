import { Controller, Get, Header, Inject, NotFoundException, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { paginate } from '../common/infra.js';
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

  /** Relatório completo do incidente (JSON ou Markdown via ?format=markdown). */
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

function toMarkdown(r: Awaited<ReturnType<typeof loadIncidentReport>>): string {
  const i = r.incident;
  const out: string[] = [
    `# Relatório de incidente: ${i.title}`,
    '',
    `- Serviço: ${i.service.name} (${i.environment})`,
    `- Severidade: ${i.severity}`,
    `- Status: ${i.status}`,
    `- Detectado: ${new Date(i.detectedAt).toISOString()}`,
    `- Resolvido: ${i.resolvedAt ? new Date(i.resolvedAt).toISOString() : '—'}`,
    `- Gerado em: ${r.generatedAt}`,
    '',
    '## Descrição',
    '',
    i.description,
    '',
  ];
  for (const inv of r.investigations) {
    const d = inv.diagnosis as Diagnosis | null;
    out.push(
      `## Investigação ${inv.id}`,
      '',
      `- Modo: ${inv.llmMode}${inv.model ? ` (${inv.model})` : ''}${inv.llmMode === 'rule-based' ? ' — modo controlado determinístico, sem LLM' : ''}`,
      `- Status: ${inv.status}`,
      `- Iterações: ${inv.iterations} · chamadas LLM: ${inv.llmCalls} · ferramentas: ${inv.toolCalls} · tokens: ${inv.totalTokens}`,
      '',
    );
    if (d) {
      out.push(
        '### Diagnóstico',
        '',
        `**${d.title ?? '—'}** (${d.category ?? '—'}, confiança ${d.confidence ?? '—'}, ${d.conclusive ? 'conclusivo' : 'NÃO conclusivo'})`,
        '',
        d.explanation ?? '',
        '',
        `Evidências: ${(d.evidenceIds ?? []).join(', ') || '—'}`,
        '',
      );
      if (d.limitations?.length) out.push('Limitações:', ...d.limitations.map((l) => `- ${l}`), '');
    }
    if (inv.hypotheses.length) {
      out.push('### Hipóteses', '', '| # | Hipótese | Categoria | Score | Status |', '|---|---|---|---|---|');
      for (const h of inv.hypotheses) out.push(`| ${h.rank} | ${h.title} | ${h.category} | ${h.score.toFixed(2)} | ${h.status} |`);
      out.push('');
    }
    for (const p of inv.recoveryPlans) {
      out.push(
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
        out.push(
          `- Aprovação ${a.id}: ${a.status}${a.decidedAt ? ` em ${new Date(a.decidedAt).toISOString()}` : ''}${a.invalidReason ? ` — ${a.invalidReason}` : ''}`,
        );
      if (p.executionResult) out.push('', '```json', JSON.stringify(p.executionResult, null, 2), '```');
      out.push('');
    }
  }
  if (r.evidences.length) {
    out.push('## Evidências citadas', '', '| ID | Fonte | Recurso | Tipo | Referência |', '|---|---|---|---|---|');
    for (const e of r.evidences) out.push(`| ${e.id} | ${e.provider} | ${e.resource} | ${e.type} | ${String(e.sourceReference).replace(/\|/g, '\\|')} |`);
    out.push('');
  }
  out.push('## Linha do tempo', '', ...r.incident.history.map((h) => `- ${new Date(h.createdAt).toISOString()} — ${h.message}`), '');
  return out.join('\n');
}

export class AuditQuery {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) resourceType?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) resourceId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) action?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}

@ApiTags('audit')
@ApiBearerAuth()
@Controller('audit-logs')
export class AuditController {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  @Get()
  @RequirePermission('audit:read')
  @Header('cache-control', 'no-store')
  async list(@Ctx() ctx: RequestContext, @Query() q: AuditQuery) {
    const { skip, take, page, pageSize } = paginate(q);
    const where = {
      organizationId: ctx.organizationId,
      ...(q.resourceType ? { resourceType: q.resourceType } : {}),
      ...(q.resourceId ? { resourceId: q.resourceId } : {}),
      ...(q.action ? { action: { startsWith: q.action } } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.client.auditLog.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
      this.prisma.client.auditLog.count({ where }),
    ]);
    return { items, total, page, pageSize };
  }
}
