import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { healthAllowedHosts, isAllowedHealthUrl } from '@aiops/shared-schemas';
import { ENVIRONMENTS } from '@aiops/shared-types';
import { IsIn, IsObject, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength } from 'class-validator';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService } from '../common/infra.js';
import { PrismaService } from '../common/prisma.service.js';

export class CreateProjectDto {
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(100) name: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description?: string;
}
export class UpdateProjectDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MinLength(2) @MaxLength(100) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description?: string;
}

export class CreateServiceDto {
  @ApiProperty() @IsUUID() projectId: string;
  @ApiProperty({ example: 'checkout-api' }) @Matches(/^[a-z0-9][a-z0-9-_.]{1,62}$/) name: string;
  @ApiProperty({ enum: ENVIRONMENTS }) @IsIn(ENVIRONMENTS as unknown as string[]) environment: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @ApiPropertyOptional({ example: { prometheusJob: 'checkout-api', lokiService: 'checkout-api' } }) @IsOptional() @IsObject() telemetry?: Record<
    string,
    string
  >;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) healthUrl?: string;
  @ApiPropertyOptional({ example: 'org/repo' }) @IsOptional() @Matches(/^[\w.-]+\/[\w.-]+$/) repository?: string;
}
export class UpdateServiceDto {
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() telemetry?: Record<string, string>;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(500) healthUrl?: string;
  @ApiPropertyOptional() @IsOptional() @Matches(/^[\w.-]+\/[\w.-]+$/) repository?: string;
}

function sanitizeTelemetry(t?: Record<string, string>) {
  if (!t) return undefined;
  const allowed = ['prometheusJob', 'lokiService', 'sentryProject'];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(t)) {
    if (!allowed.includes(k)) throw new BadRequestException(`Chave de telemetria não suportada: ${k}`);
    if (typeof v !== 'string' || !/^[\w.-]{1,100}$/.test(v)) throw new BadRequestException(`Valor inválido para ${k}`);
    out[k] = v;
  }
  return out;
}

function checkHealthUrl(url?: string) {
  if (url && !isAllowedHealthUrl(url, healthAllowedHosts(process.env.HEALTHCHECK_ALLOWED_HOSTS))) {
    throw new BadRequestException('healthUrl deve ser http(s) e apontar para um host permitido (HEALTHCHECK_ALLOWED_HOSTS)');
  }
}

@ApiTags('projects')
@ApiBearerAuth()
@Controller('projects')
export class ProjectsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get()
  list(@Ctx() ctx: RequestContext) {
    return this.prisma.client.project.findMany({
      where: { organizationId: ctx.organizationId },
      include: { _count: { select: { services: true, integrations: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  @Post()
  @RequirePermission('projects:write')
  async create(@Ctx() ctx: RequestContext, @Body() dto: CreateProjectDto) {
    const p = await this.prisma.client.project.create({ data: { organizationId: ctx.organizationId, name: dto.name, description: dto.description ?? null } });
    await this.audit.log(ctx, 'project.created', 'project', p.id, { name: p.name });
    return p;
  }

  @Get(':id')
  async get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const p = await this.prisma.client.project.findFirst({ where: { id, organizationId: ctx.organizationId }, include: { services: true } });
    if (!p) throw new NotFoundException('Projeto não encontrado');
    return p;
  }

  @Patch(':id')
  @RequirePermission('projects:write')
  async update(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProjectDto) {
    const { count } = await this.prisma.client.project.updateMany({ where: { id, organizationId: ctx.organizationId }, data: dto });
    if (!count) throw new NotFoundException('Projeto não encontrado');
    await this.audit.log(ctx, 'project.updated', 'project', id, { ...dto });
    return this.get(ctx, id);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('projects:write')
  async remove(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const { count } = await this.prisma.client.project.deleteMany({ where: { id, organizationId: ctx.organizationId } });
    if (!count) throw new NotFoundException('Projeto não encontrado');
    await this.audit.log(ctx, 'project.deleted', 'project', id);
  }
}

@ApiTags('services')
@ApiBearerAuth()
@Controller('services')
export class ServicesController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get()
  async list(@Ctx() ctx: RequestContext, @Query('projectId') projectId?: string) {
    const services = await this.prisma.client.service.findMany({
      where: { organizationId: ctx.organizationId, ...(projectId ? { projectId } : {}) },
      include: {
        project: { select: { id: true, name: true } },
        incidents: { where: { status: { notIn: ['RESOLVED', 'CLOSED'] } }, select: { id: true, severity: true, status: true } },
      },
      orderBy: { name: 'asc' },
    });
    return services.map(({ incidents, ...s }) => ({
      ...s,
      openIncidents: incidents.length,
      worstOpenSeverity: incidents.map((i) => i.severity).sort()[0] ?? null,
    }));
  }

  @Post()
  @RequirePermission('services:write')
  async create(@Ctx() ctx: RequestContext, @Body() dto: CreateServiceDto) {
    const project = await this.prisma.client.project.findFirst({ where: { id: dto.projectId, organizationId: ctx.organizationId } });
    if (!project) throw new NotFoundException('Projeto não encontrado');
    checkHealthUrl(dto.healthUrl);
    const s = await this.prisma.client.service.create({
      data: {
        organizationId: ctx.organizationId,
        projectId: project.id,
        name: dto.name,
        environment: dto.environment,
        description: dto.description ?? null,
        telemetry: sanitizeTelemetry(dto.telemetry) ?? { prometheusJob: dto.name, lokiService: dto.name },
        healthUrl: dto.healthUrl ?? null,
        repository: dto.repository ?? null,
      },
    });
    await this.audit.log(ctx, 'service.created', 'service', s.id, { name: s.name, environment: s.environment });
    return s;
  }

  @Get(':id')
  async get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const s = await this.prisma.client.service.findFirst({ where: { id, organizationId: ctx.organizationId }, include: { project: true } });
    if (!s) throw new NotFoundException('Serviço não encontrado');
    return s;
  }

  @Patch(':id')
  @RequirePermission('services:write')
  async update(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateServiceDto) {
    checkHealthUrl(dto.healthUrl);
    const data = { ...dto, ...(dto.telemetry ? { telemetry: sanitizeTelemetry(dto.telemetry) } : {}) };
    const { count } = await this.prisma.client.service.updateMany({ where: { id, organizationId: ctx.organizationId }, data });
    if (!count) throw new NotFoundException('Serviço não encontrado');
    await this.audit.log(ctx, 'service.updated', 'service', id, { fields: Object.keys(dto) });
    return this.get(ctx, id);
  }
}
