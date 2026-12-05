import { Body, ConflictException, Controller, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { canonicalJson, computePlanHash, type ApprovalBinding } from '@aiops/shared-schemas';
import { APPROVAL_STATUSES, QUEUES } from '@aiops/shared-types';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService, QueueService } from '../common/infra.js';
import { PrismaService } from '../common/prisma.service.js';

export class DecisionDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) comment?: string;
}

type PlanStep = { operation: string; params: Record<string, unknown> };

/**
 * Decisão humana sobre um plano de recuperação. A API apenas registra a decisão
 * (após validar estado, expiração, papel e integridade do hash) e enfileira a
 * retomada do grafo de aprovação. A execução e a revalidação final ocorrem no
 * executor dos workers — nunca aqui e nunca pelo LLM.
 */
@ApiTags('approvals')
@ApiBearerAuth()
@Controller('approvals')
export class ApprovalsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(QueueService) private readonly queues: QueueService,
  ) {}

  private include = {
    recoveryPlan: {
      select: {
        id: true,
        version: true,
        summary: true,
        steps: true,
        preconditions: true,
        risks: true,
        riskLevel: true,
        expectedImpact: true,
        verification: true,
        rollbackStrategy: true,
        status: true,
        executionResult: true,
        investigationId: true,
        investigation: { select: { id: true, incident: { select: { id: true, title: true, severity: true } } } },
      },
    },
  } as const;

  @Get()
  list(@Ctx() ctx: RequestContext, @Query('status') status?: string) {
    const st = status && (APPROVAL_STATUSES as readonly string[]).includes(status) ? (status as (typeof APPROVAL_STATUSES)[number]) : undefined;
    return this.prisma.client.approval.findMany({
      where: { organizationId: ctx.organizationId, ...(st ? { status: st } : {}) },
      orderBy: { requestedAt: 'desc' },
      take: 100,
      include: this.include,
    });
  }

  @Get(':id')
  async get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const a = await this.prisma.client.approval.findFirst({ where: { id, organizationId: ctx.organizationId }, include: this.include });
    if (!a) throw new NotFoundException('Aprovação não encontrada');
    return a;
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('approvals:decide')
  approve(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.decide(ctx, id, 'APPROVED', dto.comment);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermission('approvals:decide')
  reject(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.decide(ctx, id, 'REJECTED', dto.comment);
  }

  private async decide(ctx: RequestContext, id: string, decision: 'APPROVED' | 'REJECTED', comment?: string) {
    const a = await this.prisma.client.approval.findFirst({ where: { id, organizationId: ctx.organizationId }, include: { recoveryPlan: true } });
    if (!a) throw new NotFoundException('Aprovação não encontrada');
    if (a.status !== 'PENDING') throw new ConflictException(`Aprovação não está pendente (status: ${a.status})`);

    if (a.expiresAt.getTime() <= Date.now()) {
      await this.prisma.client.approval.update({ where: { id }, data: { status: 'EXPIRED' } });
      await this.audit.log(ctx, 'approval.expired', 'approval', id);
      throw new ConflictException('Aprovação expirada: gere um novo plano');
    }

    if (decision === 'APPROVED') {
      const plan = a.recoveryPlan;
      const latest = await this.prisma.client.recoveryPlan.aggregate({ where: { investigationId: plan.investigationId }, _max: { version: true } });
      const steps = plan.steps as unknown as PlanStep[];
      const recomputed = computePlanHash({
        organizationId: plan.organizationId,
        serviceId: plan.serviceId,
        environment: plan.environment,
        planId: plan.id,
        planVersion: plan.version,
        steps: steps as ApprovalBinding['steps'],
      });
      const problems = [
        plan.organizationId !== ctx.organizationId && 'organização divergente',
        (latest._max.version ?? plan.version) !== plan.version && 'existe versão mais nova do plano',
        recomputed !== plan.planHash && 'hash do plano não confere com o conteúdo',
        a.planHash !== plan.planHash && 'hash aprovado difere do hash do plano',
        a.planVersion !== plan.version && 'versão divergente',
        (a.serviceId !== plan.serviceId || a.environment !== plan.environment) && 'escopo (serviço/ambiente) divergente',
        canonicalJson(a.operationParams) !== canonicalJson(steps.map((s) => ({ operation: s.operation, params: s.params }))) && 'parâmetros divergentes',
        plan.status !== 'PENDING_APPROVAL' && `plano em status ${plan.status}`,
      ].filter(Boolean) as string[];
      if (problems.length) {
        const reason = problems.join('; ');
        await this.prisma.client.approval.update({ where: { id }, data: { status: 'INVALIDATED', invalidReason: reason } });
        await this.audit.log(ctx, 'approval.invalidated', 'approval', id, { reason });
        throw new ConflictException(`Aprovação invalidada: ${reason}`);
      }
    }

    // Transição condicional (status PENDING) evita decisões concorrentes duplicadas.
    const updated = await this.prisma.client.$transaction(async (tx) => {
      const { count } = await tx.approval.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: decision, decidedById: ctx.userId, decidedAt: new Date(), decisionComment: comment ?? null },
      });
      if (!count) throw new ConflictException('Aprovação já decidida');
      if (decision === 'APPROVED') await tx.recoveryPlan.update({ where: { id: a.recoveryPlanId }, data: { status: 'APPROVED' } });
      const inv = await tx.investigation.findUniqueOrThrow({ where: { id: a.recoveryPlan.investigationId }, select: { incidentId: true } });
      await tx.incidentHistory.create({
        data: {
          organizationId: ctx.organizationId,
          incidentId: inv.incidentId,
          eventType: `approval.${decision.toLowerCase()}`,
          message: `Plano v${a.planVersion} ${decision === 'APPROVED' ? 'aprovado' : 'rejeitado'} por ${ctx.email}`,
          data: { approvalId: id, planHash: a.planHash },
          actorUserId: ctx.userId,
        },
      });
      return tx.approval.findUniqueOrThrow({ where: { id } });
    });
    await this.audit.log(ctx, `approval.${decision.toLowerCase()}`, 'approval', id, {
      planId: a.recoveryPlanId,
      planHash: a.planHash,
      planVersion: a.planVersion,
      comment: comment ?? null,
    });
    await this.queues.add(QUEUES.recovery, 'decision', { planId: a.recoveryPlanId, approvalId: id, decision, decidedById: ctx.userId }, `decision-${id}`);
    return updated;
  }
}
