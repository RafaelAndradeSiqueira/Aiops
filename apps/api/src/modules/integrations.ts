import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { decryptJson, encryptJson, type IntegrationProvider } from '@aiops/database';
import { integrationAllowedHosts, isAllowedIntegrationUrl, validatePostgresConnectionString } from '@aiops/shared-schemas';
import { INTEGRATION_PROVIDERS } from '@aiops/shared-types';
import { IsIn, IsObject, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import pg from 'pg';
import { env } from '../common/config.js';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService } from '../common/audit.service.js';
import { PrismaService } from '../common/prisma.service.js';

const PROVIDER_FIELDS: Record<IntegrationProvider, { config: string[]; secrets: string[] }> = {
  PROMETHEUS: { config: ['url'], secrets: ['token'] },
  LOKI: { config: ['url', 'tenant'], secrets: [] },
  GITHUB: { config: ['repo', 'apiUrl'], secrets: ['token'] },
  SENTRY: { config: ['org', 'project', 'baseUrl'], secrets: ['token'] },
  POSTGRES: { config: [], secrets: ['connectionString'] },
  LAB_DEPLOYMENTS: { config: ['url'], secrets: [] },
  LAB_RECOVERY: { config: ['url'], secrets: ['adminToken'] },
};

export class CreateIntegrationDto {
  @ApiProperty({ enum: INTEGRATION_PROVIDERS }) @IsIn(INTEGRATION_PROVIDERS) provider: IntegrationProvider;
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(100) name: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() projectId?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() config?: Record<string, string>;
  @ApiPropertyOptional({ description: 'Segredos (gravados criptografados; nunca retornados)' }) @IsOptional() @IsObject() secrets?: Record<string, string>;
}
export class UpdateIntegrationDto {
  @ApiPropertyOptional() @IsOptional() @IsObject() config?: Record<string, string>;
  @ApiPropertyOptional() @IsOptional() @IsObject() secrets?: Record<string, string>;
}

const allowedHosts = integrationAllowedHosts(env.INTEGRATION_ALLOWED_HOSTS);

function validateFields(provider: IntegrationProvider, kind: 'config' | 'secrets', input?: Record<string, string>) {
  if (!input) return undefined;
  const allowed = PROVIDER_FIELDS[provider][kind];
  const fields: Record<string, string> = {};

  for (const [key, value] of Object.entries(input)) {
    if (!allowed.includes(key)) throw new BadRequestException(`Campo ${kind}.${key} não suportado para ${provider}`);
    if (typeof value !== 'string' || value.length > 2000) throw new BadRequestException(`Valor inválido em ${kind}.${key}`);
    if (key.toLowerCase().includes('url') && !isAllowedIntegrationUrl(value, allowedHosts))
      throw new BadRequestException(`${key} deve ser uma URL http(s) para um host em INTEGRATION_ALLOWED_HOSTS`);

    if (key === 'connectionString') {
      const check = validatePostgresConnectionString(value, allowedHosts);

      if (!check.ok) throw new BadRequestException(`connectionString rejeitada: ${check.reason}`);
    }

    fields[key] = value;
  }

  return fields;
}

type IntegrationRow = {
  id: string;
  provider: IntegrationProvider;
  name: string;
  config: unknown;
  secretsEncrypted: string | null;
  status: string;
  statusMessage: string | null;
  lastCheckedAt: Date | null;
  projectId: string | null;
  createdAt: Date;
};

function toIntegrationView(row: IntegrationRow) {
  const secretKeys = row.secretsEncrypted ? Object.keys(decryptJson(row.secretsEncrypted, env.ENCRYPTION_KEY)) : [];

  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    projectId: row.projectId,
    config: row.config,
    configuredSecrets: secretKeys,
    status: row.status,
    statusMessage: row.statusMessage,
    lastCheckedAt: row.lastCheckedAt,
    createdAt: row.createdAt,
  };
}

function describeConnectionError(connectionError: unknown): string {
  const code = (connectionError as { code?: string }).code;

  if (code === '28P01') return 'falha de autenticação';
  if (code === 'ECONNREFUSED') return 'conexão recusada';
  if ((connectionError as Error).name === 'TimeoutError') return 'tempo esgotado';

  return 'falha de conexão';
}

async function checkConnection(
  provider: IntegrationProvider,
  config: Record<string, string>,
  secrets: Record<string, string>,
): Promise<{ ok: boolean; message: string }> {
  const get = async (url: string, headers: Record<string, string> = {}) => {
    if (!isAllowedIntegrationUrl(url, allowedHosts)) return { ok: false, message: 'host fora de INTEGRATION_ALLOWED_HOSTS' };
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'manual' });

    return response.ok ? { ok: true, message: `HTTP ${response.status}` } : { ok: false, message: `HTTP ${response.status}` };
  };

  try {
    switch (provider) {
      case 'PROMETHEUS':
        return config.url
          ? await get(`${config.url}/-/ready`, secrets.token ? { authorization: `Bearer ${secrets.token}` } : {})
          : { ok: false, message: 'url ausente' };
      case 'LOKI':
        return config.url ? await get(`${config.url}/ready`) : { ok: false, message: 'url ausente' };
      case 'LAB_DEPLOYMENTS':
      case 'LAB_RECOVERY':
        return config.url ? await get(`${config.url}/health`) : { ok: false, message: 'url ausente' };
      case 'GITHUB':
        return secrets.token
          ? await get(`${config.apiUrl ?? 'https://api.github.com'}/user`, { authorization: `Bearer ${secrets.token}`, 'user-agent': 'aiops-commander' })
          : { ok: false, message: 'token ausente' };
      case 'SENTRY':
        return secrets.token
          ? await get(`${config.baseUrl ?? 'https://sentry.io'}/api/0/`, { authorization: `Bearer ${secrets.token}` })
          : { ok: false, message: 'token ausente' };

      case 'POSTGRES': {
        if (!secrets.connectionString) return { ok: false, message: 'connectionString ausente' };
        const check = validatePostgresConnectionString(secrets.connectionString, allowedHosts);

        if (!check.ok) return { ok: false, message: check.reason };
        const pgClient = new pg.Client({ connectionString: secrets.connectionString, connectionTimeoutMillis: 4000 });
        let readOnly: string | undefined;

        try {
          await pgClient.connect();
          const result = await pgClient.query<{ ro: string }>("SELECT current_setting('default_transaction_read_only') AS ro");

          readOnly = result.rows[0]?.ro;
        } finally {
          await pgClient.end().catch(() => undefined);
        }

        return readOnly === 'on'
          ? { ok: true, message: 'conectado (somente leitura)' }
          : { ok: false, message: 'role NÃO é somente leitura — configure default_transaction_read_only' };
      }
    }
  } catch (connectionError) {
    return { ok: false, message: describeConnectionError(connectionError) };
  }
}

@ApiTags('integrations')
@ApiBearerAuth()
@Controller('integrations')
export class IntegrationsController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private async find(requestContext: RequestContext, id: string) {
    const integration = await this.prisma.client.integration.findFirst({ where: { id, organizationId: requestContext.organizationId } });

    if (!integration) throw new NotFoundException('Integração não encontrada');

    return integration;
  }

  @Get()
  async list(@Ctx() requestContext: RequestContext) {
    const rows = await this.prisma.client.integration.findMany({ where: { organizationId: requestContext.organizationId }, orderBy: { createdAt: 'asc' } });

    return { providers: PROVIDER_FIELDS, items: rows.map(toIntegrationView) };
  }

  @Post()
  @RequirePermission('integrations:write')
  async create(@Ctx() requestContext: RequestContext, @Body() dto: CreateIntegrationDto) {
    if (dto.projectId && !(await this.prisma.client.project.findFirst({ where: { id: dto.projectId, organizationId: requestContext.organizationId } })))
      throw new NotFoundException('Projeto não encontrado');
    const secrets = validateFields(dto.provider, 'secrets', dto.secrets);
    const row = await this.prisma.client.integration.create({
      data: {
        organizationId: requestContext.organizationId,
        projectId: dto.projectId ?? null,
        provider: dto.provider,
        name: dto.name,
        config: validateFields(dto.provider, 'config', dto.config) ?? {},
        secretsEncrypted: secrets && Object.keys(secrets).length ? encryptJson(secrets, env.ENCRYPTION_KEY) : null,
      },
    });

    await this.audit.log(requestContext, 'integration.created', 'integration', row.id, {
      provider: row.provider,
      name: row.name,
      secretKeys: Object.keys(secrets ?? {}),
    });

    return toIntegrationView(row);
  }

  @Patch(':id')
  @RequirePermission('integrations:write')
  async update(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateIntegrationDto) {
    const current = await this.find(requestContext, id);
    const currentConfig = (current.config ?? {}) as Record<string, string>;
    const endpointChanged = Object.entries(dto.config ?? {}).some(([key, value]) => key.toLowerCase().includes('url') && currentConfig[key] !== value);
    const existingSecrets = decryptJson(current.secretsEncrypted, env.ENCRYPTION_KEY);
    const incoming = validateFields(current.provider, 'secrets', dto.secrets);

    if (endpointChanged) {
      const missing = Object.keys(existingSecrets).filter((secretKey) => !incoming?.[secretKey]);

      if (missing.length) throw new BadRequestException(`Ao alterar URLs da integração, reenvie os segredos: ${missing.join(', ')}`);
    }

    const secrets = incoming ? (endpointChanged ? incoming : { ...existingSecrets, ...incoming }) : undefined;
    const row = await this.prisma.client.integration.update({
      where: { id: current.id },
      data: {
        ...(dto.config ? { config: validateFields(current.provider, 'config', dto.config) } : {}),
        ...(secrets ? { secretsEncrypted: encryptJson(secrets, env.ENCRYPTION_KEY) } : {}),
        status: 'UNKNOWN',
      },
    });

    await this.audit.log(requestContext, 'integration.updated', 'integration', id, {
      configKeys: Object.keys(dto.config ?? {}),
      secretKeys: Object.keys(dto.secrets ?? {}),
    });

    return toIntegrationView(row);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('integrations:write')
  async remove(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.find(requestContext, id);
    await this.prisma.client.integration.delete({ where: { id } });
    await this.audit.log(requestContext, 'integration.deleted', 'integration', id);
  }

  @Post(':id/test')
  @HttpCode(200)
  @RequirePermission('integrations:write')
  async test(@Ctx() requestContext: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const integration = await this.find(requestContext, id);
    const result = await checkConnection(
      integration.provider,
      integration.config as Record<string, string>,
      decryptJson(integration.secretsEncrypted, env.ENCRYPTION_KEY),
    );
    const row = await this.prisma.client.integration.update({
      where: { id },
      data: { status: result.ok ? 'CONNECTED' : 'ERROR', statusMessage: result.message, lastCheckedAt: new Date() },
    });

    return toIntegrationView(row);
  }
}
