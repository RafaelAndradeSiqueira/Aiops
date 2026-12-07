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
import { env } from '../common/config.js';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService } from '../common/audit.service.js';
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
  @ApiProperty({ enum: ENVIRONMENTS }) @IsIn(ENVIRONMENTS) environment: string;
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

const TELEMETRY_KEYS = ['prometheusJob', 'lokiService', 'sentryProject'];

function sanitizeTelemetry(telemetry?: Record<string, string>) {
  if (!telemetry) return undefined;
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(telemetry)) {
    if (!TELEMETRY_KEYS.includes(key)) throw new BadRequestException(`Chave de telemetria não suportada: ${key}`);
    if (typeof value !== 'string' || !/^[\w.-]{1,100}$/.test(value)) throw new BadRequestException(`Valor inválido para ${key}`);
    sanitized[key] = value;
  }

  return sanitized;
}

function checkHealthUrl(url?: string) {
  if (url && !isAllowedHealthUrl(url, healthAllowedHosts(env.HEALTHCHECK_ALLOWED_HOSTS))) {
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
  list(@Ctx() requestContext: RequestContext) {
    return this.prisma.client.project.findMany({
      where: { organizationId: requestContext.organizationId },
      include: { _count: { select: { services: true, integrations: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  @Post()
  @RequirePermission('projects:write')
  async create(@Ctx() requestContext: RequestContext, @Body() dto: CreateProjectDto) {
    const project = await this.prisma.client.project.create({
      data: { organizationId: requestContext.organizationId, name: dto.name, description: dto.description ?? null },
    });

    await this.audit.log(requestContext, 'project.created', 'project', project.id, { name: project.name });

    return project;
  }

  @Get(':id')
  async get(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const project = await this.prisma.client.project.findFirst({ where: { id, organizationId: requestContext.organizationId }, include: { services: true } });

    if (!project) throw new NotFoundException('Projeto não encontrado');

    return project;
  }

  @Patch(':id')
  @RequirePermission('projects:write')
  async update(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProjectDto) {
    const { count } = await this.prisma.client.project.updateMany({ where: { id, organizationId: requestContext.organizationId }, data: dto });

    if (!count) throw new NotFoundException('Projeto não encontrado');
    await this.audit.log(requestContext, 'project.updated', 'project', id, { ...dto });

    return this.get(requestContext, id);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('projects:write')
  async remove(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const { count } = await this.prisma.client.project.deleteMany({ where: { id, organizationId: requestContext.organizationId } });

    if (!count) throw new NotFoundException('Projeto não encontrado');
    await this.audit.log(requestContext, 'project.deleted', 'project', id);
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
  async list(@Ctx() requestContext: RequestContext, @Query('projectId') projectId?: string) {
    const services = await this.prisma.client.service.findMany({
      where: { organizationId: requestContext.organizationId, ...(projectId ? { projectId } : {}) },
      include: {
        project: { select: { id: true, name: true } },
        incidents: { where: { status: { notIn: ['RESOLVED', 'CLOSED'] } }, select: { id: true, severity: true, status: true } },
      },
      orderBy: { name: 'asc' },
    });

    return services.map(({ incidents, ...service }) => ({
      ...service,
      openIncidents: incidents.length,
      worstOpenSeverity: incidents.map((incident) => incident.severity).sort()[0] ?? null,
    }));
  }

  @Post()
  @RequirePermission('services:write')
  async create(@Ctx() requestContext: RequestContext, @Body() dto: CreateServiceDto) {
    const project = await this.prisma.client.project.findFirst({ where: { id: dto.projectId, organizationId: requestContext.organizationId } });

    if (!project) throw new NotFoundException('Projeto não encontrado');
    checkHealthUrl(dto.healthUrl);
    const service = await this.prisma.client.service.create({
      data: {
        organizationId: requestContext.organizationId,
        projectId: project.id,
        name: dto.name,
        environment: dto.environment,
        description: dto.description ?? null,
        telemetry: sanitizeTelemetry(dto.telemetry) ?? { prometheusJob: dto.name, lokiService: dto.name },
        healthUrl: dto.healthUrl ?? null,
        repository: dto.repository ?? null,
      },
    });

    await this.audit.log(requestContext, 'service.created', 'service', service.id, { name: service.name, environment: service.environment });

    return service;
  }

  @Get(':id')
  async get(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const service = await this.prisma.client.service.findFirst({ where: { id, organizationId: requestContext.organizationId }, include: { project: true } });

    if (!service) throw new NotFoundException('Serviço não encontrado');

    return service;
  }

  @Patch(':id')
  @RequirePermission('services:write')
  async update(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateServiceDto) {
    checkHealthUrl(dto.healthUrl);
    const data = { ...dto, ...(dto.telemetry ? { telemetry: sanitizeTelemetry(dto.telemetry) } : {}) };
    const { count } = await this.prisma.client.service.updateMany({ where: { id, organizationId: requestContext.organizationId }, data });

    if (!count) throw new NotFoundException('Serviço não encontrado');
    await this.audit.log(requestContext, 'service.updated', 'service', id, { fields: Object.keys(dto) });

    return this.get(requestContext, id);
  }
}
