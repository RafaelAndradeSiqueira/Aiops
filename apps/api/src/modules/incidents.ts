import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  type MessageEvent,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Sse,
} from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { type Prisma } from '@aiops/database';
import { INCIDENT_STATUSES, QUEUES, SEVERITIES, type IncidentStatus, type InvestigationEvent, type Severity } from '@aiops/shared-types';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { Observable } from 'rxjs';
import { AllowQueryToken, Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService, userHistoryEntry } from '../common/audit.service.js';
import { EventsService } from '../common/events.service.js';
import { paginate } from '../common/pagination.js';
import { QueueService } from '../common/queue.service.js';
import { env } from '../common/config.js';
import { PrismaService } from '../common/prisma.service.js';

const ACTIVE_INVESTIGATION = ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'EXECUTING'] as const;

export class ListIncidentsQuery {
  @ApiPropertyOptional({ enum: INCIDENT_STATUSES }) @IsOptional() @IsIn(INCIDENT_STATUSES) status?: IncidentStatus;
  @ApiPropertyOptional({ enum: SEVERITIES }) @IsOptional() @IsIn(SEVERITIES) severity?: Severity;
  @ApiPropertyOptional() @IsOptional() @IsUUID() serviceId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(100) q?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) pageSize?: number;
}

export class CreateIncidentDto {
  @ApiProperty() @IsUUID() serviceId: string;
  @ApiProperty() @IsString() @MinLength(5) @MaxLength(200) title: string;
  @ApiProperty() @IsString() @MinLength(5) @MaxLength(5000) description: string;
  @ApiProperty({ enum: SEVERITIES }) @IsIn(SEVERITIES) severity: Severity;
}

export class UpdateIncidentDto {
  @ApiPropertyOptional({ enum: SEVERITIES }) @IsOptional() @IsIn(SEVERITIES) severity?: Severity;
  @ApiPropertyOptional({ enum: ['CLOSED', 'RESOLVED', 'OPEN'] }) @IsOptional() @IsIn(['CLOSED', 'RESOLVED', 'OPEN']) status?: 'CLOSED' | 'RESOLVED' | 'OPEN';
}

export class StartInvestigationDto {
  @ApiPropertyOptional({ description: 'Chave de idempotência opcional (reenvios retornam a mesma investigação)' })
  @IsOptional()
  @Matches(/^[\w-]{8,100}$/)
  idempotencyKey?: string;
}

@ApiTags('incidents')
@ApiBearerAuth()
@Controller('incidents')
export class IncidentsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(QueueService) private readonly queues: QueueService,
  ) {}

  private async find(requestContext: RequestContext, id: string) {
    const incident = await this.prisma.client.incident.findFirst({ where: { id, organizationId: requestContext.organizationId } });

    if (!incident) throw new NotFoundException('Incidente não encontrado');

    return incident;
  }

  @Get()
  async list(@Ctx() requestContext: RequestContext, @Query() query: ListIncidentsQuery) {
    const { skip, take, page, pageSize } = paginate(query);
    const where: Prisma.IncidentWhereInput = {
      organizationId: requestContext.organizationId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.severity ? { severity: query.severity } : {}),
      ...(query.serviceId ? { serviceId: query.serviceId } : {}),
      ...(query.q ? { title: { contains: query.q, mode: 'insensitive' } } : {}),
    };
    const [items, total] = await Promise.all([
      this.prisma.client.incident.findMany({
        where,
        skip,
        take,
        orderBy: { detectedAt: 'desc' },
        include: {
          service: { select: { id: true, name: true, environment: true } },
          investigations: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, status: true, llmMode: true } },
        },
      }),
      this.prisma.client.incident.count({ where }),
    ]);

    return { items, total, page, pageSize };
  }

  @Post()
  @RequirePermission('incidents:write')
  async create(@Ctx() requestContext: RequestContext, @Body() dto: CreateIncidentDto) {
    const service = await this.prisma.client.service.findFirst({ where: { id: dto.serviceId, organizationId: requestContext.organizationId } });

    if (!service) throw new NotFoundException('Serviço não encontrado');
    const incident = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.incident.create({
        data: {
          organizationId: requestContext.organizationId,
          serviceId: service.id,
          title: dto.title,
          description: dto.description,
          severity: dto.severity,
          environment: service.environment,
          createdById: requestContext.userId,
        },
      });

      await tx.incidentHistory.create({ data: userHistoryEntry(requestContext, created.id, 'incident.created', `Incidente aberto (${dto.severity})`) });

      return created;
    });

    await this.audit.log(requestContext, 'incident.created', 'incident', incident.id, { severity: dto.severity, serviceId: service.id });

    return incident;
  }

  @Get(':id')
  async get(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const incident = await this.prisma.client.incident.findFirst({
      where: { id, organizationId: requestContext.organizationId },
      include: {
        service: { include: { project: { select: { id: true, name: true } } } },
        investigations: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            status: true,
            llmMode: true,
            model: true,
            summary: true,
            createdAt: true,
            completedAt: true,
            iterations: true,
            llmCalls: true,
            toolCalls: true,
            totalTokens: true,
          },
        },
        history: { orderBy: { createdAt: 'asc' } },
      },
    });

    if (!incident) throw new NotFoundException('Incidente não encontrado');

    return incident;
  }

  @Patch(':id')
  @RequirePermission('incidents:write')
  async update(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateIncidentDto) {
    const current = await this.find(requestContext, id);

    if (dto.status && ['RECOVERING', 'AWAITING_APPROVAL'].includes(current.status))
      throw new ConflictException('Incidente com recuperação em andamento não pode mudar de status manualmente');
    const updated = await this.prisma.client.$transaction(async (tx) => {
      const incident = await tx.incident.update({ where: { id }, data: { ...dto, ...(dto.status === 'RESOLVED' ? { resolvedAt: new Date() } : {}) } });

      const changes = Object.entries(dto)
        .map(([field, value]) => `${field}=${value}`)
        .join(', ');

      await tx.incidentHistory.create({ data: userHistoryEntry(requestContext, id, 'incident.updated', `Atualizado: ${changes}`) });

      return incident;
    });

    await this.audit.log(requestContext, 'incident.updated', 'incident', id, { ...dto });

    return updated;
  }

  @Post(':id/investigations')
  @RequirePermission('investigations:start')
  async startInvestigation(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: StartInvestigationDto) {
    const incident = await this.find(requestContext, id);

    if (['RESOLVED', 'CLOSED'].includes(incident.status)) throw new BadRequestException('Incidente já encerrado');
    const idempotencyKey = `${requestContext.organizationId}:${dto.idempotencyKey ?? randomUUID()}`;
    const replay = await this.prisma.client.investigation.findUnique({ where: { idempotencyKey } });

    if (replay) return replay;
    const active = await this.prisma.client.investigation.findFirst({ where: { incidentId: id, status: { in: [...ACTIVE_INVESTIGATION] } } });

    if (active) throw new ConflictException({ message: 'Já existe uma investigação ativa para este incidente', investigationId: active.id });

    const investigationId = randomUUID();
    const llmMode = env.LLM_MODE;
    const investigation = await this.prisma.client.$transaction(async (tx) => {
      const created = await tx.investigation.create({
        data: {
          id: investigationId,
          organizationId: requestContext.organizationId,
          incidentId: id,
          threadId: `investigation:${investigationId}`,
          idempotencyKey,
          llmMode,
          model: llmMode === 'openrouter' ? (env.OPENROUTER_MODEL ?? null) : null,
          startedById: requestContext.userId,
        },
      });

      await tx.incident.update({ where: { id }, data: { status: 'INVESTIGATING' } });
      await tx.incidentHistory.create({
        data: userHistoryEntry(requestContext, id, 'investigation.queued', `Investigação enfileirada (modo ${llmMode})`, { investigationId }),
      });

      return created;
    });

    await this.queues.add(QUEUES.investigation, 'investigate', { investigationId }, investigationId);
    await this.audit.log(requestContext, 'investigation.started', 'investigation', investigationId, { incidentId: id, llmMode });

    return investigation;
  }
}

@ApiTags('investigations')
@ApiBearerAuth()
@Controller('investigations')
export class InvestigationsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(EventsService) private readonly events: EventsService,
  ) {}

  private async assertOwned(requestContext: RequestContext, id: string) {
    const investigation = await this.prisma.client.investigation.findFirst({
      where: { id, organizationId: requestContext.organizationId },
      select: { id: true },
    });

    if (!investigation) throw new NotFoundException('Investigação não encontrada');
  }

  @Get()
  list(@Ctx() requestContext: RequestContext, @Query('incidentId') incidentId?: string) {
    return this.prisma.client.investigation.findMany({
      where: { organizationId: requestContext.organizationId, ...(incidentId ? { incidentId } : {}) },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: { incident: { select: { id: true, title: true, severity: true } } },
    });
  }

  @Get(':id')
  async get(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const investigation = await this.prisma.client.investigation.findFirst({
      where: { id, organizationId: requestContext.organizationId },
      include: {
        incident: { include: { service: { select: { id: true, name: true, environment: true } } } },
        agentExecutions: { orderBy: { startedAt: 'asc' } },
        hypotheses: { orderBy: [{ iteration: 'desc' }, { rank: 'asc' }] },
        recoveryPlans: { orderBy: { version: 'desc' }, include: { approvals: { orderBy: { requestedAt: 'desc' } } } },
        _count: { select: { evidences: true } },
      },
    });

    if (!investigation) throw new NotFoundException('Investigação não encontrada');

    return investigation;
  }

  @Get(':id/evidences')
  async evidences(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.assertOwned(requestContext, id);

    return this.prisma.client.evidence.findMany({
      where: { investigationId: id, organizationId: requestContext.organizationId },
      orderBy: { collectedAt: 'asc' },
      include: { agentExecution: { select: { agentName: true } } },
    });
  }

  @Sse(':id/events')
  @AllowQueryToken()
  async stream(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string): Promise<Observable<MessageEvent>> {
    await this.assertOwned(requestContext, id);

    return new Observable<MessageEvent>((subscriber) => {
      let unsubscribe: (() => Promise<void>) | null = null;
      const heartbeat = setInterval(() => subscriber.next({ type: 'heartbeat', data: { at: new Date().toISOString() } }), 15_000);

      this.events
        .subscribe(id, (event: InvestigationEvent) => subscriber.next({ type: 'investigation', data: event }))
        .then((stop) => {
          unsubscribe = stop;
          subscriber.next({ type: 'ready', data: { investigationId: id } });
        })
        .catch((subscriptionError: unknown) => subscriber.error(subscriptionError));

      return () => {
        clearInterval(heartbeat);
        void unsubscribe?.();
      };
    });
  }
}
