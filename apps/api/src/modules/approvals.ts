import { Body, ConflictException, Controller, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { canonicalJson, computePlanHash, operationParamsOf, type PlanStep } from '@aiops/shared-schemas';
import { APPROVAL_STATUSES, QUEUES } from '@aiops/shared-types';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService, userHistoryEntry } from '../common/audit.service.js';
import { QueueService } from '../common/queue.service.js';
import { PrismaService } from '../common/prisma.service.js';

export class DecisionDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(2000) comment?: string;
}

@ApiTags('approvals')
@ApiBearerAuth()
@Controller('approvals')
export class ApprovalsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(QueueService) private readonly queues: QueueService,
  ) {}

  private readonly approvalInclude = {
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
  list(@Ctx() requestContext: RequestContext, @Query('status') status?: string) {
    const statusFilter = APPROVAL_STATUSES.find((known) => known === status);

    return this.prisma.client.approval.findMany({
      where: { organizationId: requestContext.organizationId, ...(statusFilter ? { status: statusFilter } : {}) },
      orderBy: { requestedAt: 'desc' },
      take: 100,
      include: this.approvalInclude,
    });
  }

  @Get(':id')
  async get(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const approval = await this.prisma.client.approval.findFirst({
      where: { id, organizationId: requestContext.organizationId },
      include: this.approvalInclude,
    });

    if (!approval) throw new NotFoundException('Aprovação não encontrada');

    return approval;
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('approvals:decide')
  approve(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.decide(requestContext, id, 'APPROVED', dto.comment);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermission('approvals:decide')
  reject(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto) {
    return this.decide(requestContext, id, 'REJECTED', dto.comment);
  }

  private async decide(requestContext: RequestContext, id: string, decision: 'APPROVED' | 'REJECTED', comment?: string) {
    const approval = await this.prisma.client.approval.findFirst({
      where: { id, organizationId: requestContext.organizationId },
      include: { recoveryPlan: true },
    });

    if (!approval) throw new NotFoundException('Aprovação não encontrada');
    if (approval.status !== 'PENDING') throw new ConflictException(`Aprovação não está pendente (status: ${approval.status})`);

    if (approval.expiresAt.getTime() <= Date.now()) {
      await this.prisma.client.approval.update({ where: { id }, data: { status: 'EXPIRED' } });
      await this.audit.log(requestContext, 'approval.expired', 'approval', id);
      throw new ConflictException('Aprovação expirada: gere um novo plano');
    }

    if (decision === 'APPROVED') {
      const plan = approval.recoveryPlan;
      const latest = await this.prisma.client.recoveryPlan.aggregate({ where: { investigationId: plan.investigationId }, _max: { version: true } });
      const steps = plan.steps as unknown as PlanStep[];
      const recomputed = computePlanHash({
        organizationId: plan.organizationId,
        serviceId: plan.serviceId,
        environment: plan.environment,
        planId: plan.id,
        planVersion: plan.version,
        steps,
      });
      const problems = [
        plan.organizationId !== requestContext.organizationId && 'organização divergente',
        (latest._max.version ?? plan.version) !== plan.version && 'existe versão mais nova do plano',
        recomputed !== plan.planHash && 'hash do plano não confere com o conteúdo',
        approval.planHash !== plan.planHash && 'hash aprovado difere do hash do plano',
        approval.planVersion !== plan.version && 'versão divergente',
        (approval.serviceId !== plan.serviceId || approval.environment !== plan.environment) && 'escopo (serviço/ambiente) divergente',
        canonicalJson(approval.operationParams) !== canonicalJson(operationParamsOf(steps)) && 'parâmetros divergentes',
        plan.status !== 'PENDING_APPROVAL' && `plano em status ${plan.status}`,
      ].filter(Boolean) as string[];

      if (problems.length) {
        const reason = problems.join('; ');

        await this.prisma.client.approval.update({ where: { id }, data: { status: 'INVALIDATED', invalidReason: reason } });
        await this.audit.log(requestContext, 'approval.invalidated', 'approval', id, { reason });
        throw new ConflictException(`Aprovação invalidada: ${reason}`);
      }
    }

    const updated = await this.prisma.client.$transaction(async (tx) => {
      const { count } = await tx.approval.updateMany({
        where: { id, status: 'PENDING' },
        data: { status: decision, decidedById: requestContext.userId, decidedAt: new Date(), decisionComment: comment ?? null },
      });

      if (!count) throw new ConflictException('Aprovação já decidida');
      if (decision === 'APPROVED') await tx.recoveryPlan.update({ where: { id: approval.recoveryPlanId }, data: { status: 'APPROVED' } });
      const investigation = await tx.investigation.findUniqueOrThrow({
        where: { id: approval.recoveryPlan.investigationId },
        select: { incidentId: true },
      });

      await tx.incidentHistory.create({
        data: userHistoryEntry(
          requestContext,
          investigation.incidentId,
          `approval.${decision.toLowerCase()}`,
          `Plano v${approval.planVersion} ${decision === 'APPROVED' ? 'aprovado' : 'rejeitado'} por ${requestContext.email}`,
          { approvalId: id, planHash: approval.planHash },
        ),
      });

      return tx.approval.findUniqueOrThrow({ where: { id } });
    });

    await this.audit.log(requestContext, `approval.${decision.toLowerCase()}`, 'approval', id, {
      planId: approval.recoveryPlanId,
      planHash: approval.planHash,
      planVersion: approval.planVersion,
      comment: comment ?? null,
    });
    await this.queues.add(
      QUEUES.recovery,
      'decision',
      { planId: approval.recoveryPlanId, approvalId: id, decision, decidedById: requestContext.userId },
      `decision-${id}`,
    );

    return updated;
  }
}
