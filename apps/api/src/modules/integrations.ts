import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { decryptJson, encryptJson, type IntegrationProvider } from '@aiops/database';
import { integrationAllowedHosts, isAllowedIntegrationUrl, validatePostgresConnectionString } from '@aiops/shared-schemas';
import { INTEGRATION_PROVIDERS } from '@aiops/shared-types';
import { IsIn, IsObject, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import pg from 'pg';
import { env } from '../common/config.js';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { AuditService } from '../common/infra.js';
import { PrismaService } from '../common/prisma.service.js';

/** Campos aceitos por provedor: config (não sensível) e secrets (criptografados). */
const SPEC: Record<IntegrationProvider, { config: string[]; secrets: string[] }> = {
  PROMETHEUS: { config: ['url'], secrets: ['token'] },
  LOKI: { config: ['url', 'tenant'], secrets: [] },
  GITHUB: { config: ['repo', 'apiUrl'], secrets: ['token'] },
  SENTRY: { config: ['org', 'project', 'baseUrl'], secrets: ['token'] },
  POSTGRES: { config: [], secrets: ['connectionString'] },
  LAB_DEPLOYMENTS: { config: ['url'], secrets: [] },
  LAB_RECOVERY: { config: ['url'], secrets: ['adminToken'] },
};

export class CreateIntegrationDto {
  @ApiProperty({ enum: INTEGRATION_PROVIDERS }) @IsIn(INTEGRATION_PROVIDERS as unknown as string[]) provider: IntegrationProvider;
  @ApiProperty() @IsString() @MinLength(2) @MaxLength(100) name: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() projectId?: string;
  @ApiPropertyOptional() @IsOptional() @IsObject() config?: Record<string, string>;
  @ApiPropertyOptional({ description: 'Segredos (gravados criptografados; nunca retornados)' }) @IsOptional() @IsObject() secrets?: Record<string, string>;
}
export class UpdateIntegrationDto {
  @ApiPropertyOptional() @IsOptional() @IsObject() config?: Record<string, string>;
  @ApiPropertyOptional() @IsOptional() @IsObject() secrets?: Record<string, string>;
}

const allowedHosts = () => integrationAllowedHosts(process.env.INTEGRATION_ALLOWED_HOSTS);

function pick(provider: IntegrationProvider, kind: 'config' | 'secrets', input?: Record<string, string>) {
  if (!input) return undefined;
  const allowed = SPEC[provider][kind];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input)) {
    if (!allowed.includes(k)) throw new BadRequestException(`Campo ${kind}.${k} não suportado para ${provider}`);
    if (typeof v !== 'string' || v.length > 2000) throw new BadRequestException(`Valor inválido em ${kind}.${k}`);
    if (k.toLowerCase().includes('url') && !isAllowedIntegrationUrl(v, allowedHosts()))
      throw new BadRequestException(`${k} deve ser uma URL http(s) para um host em INTEGRATION_ALLOWED_HOSTS`);
    if (k === 'connectionString') {
      const check = validatePostgresConnectionString(v, allowedHosts());
      if (!check.ok) throw new BadRequestException(`connectionString rejeitada: ${check.reason}`);
    }
    out[k] = v;
  }
  return out;
}

type Row = {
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
/** Nunca retorna segredos: apenas quais chaves estão configuradas. */
function view(r: Row) {
  const secretKeys = r.secretsEncrypted ? Object.keys(decryptJson(r.secretsEncrypted, env.ENCRYPTION_KEY)) : [];
  return {
    id: r.id,
    provider: r.provider,
    name: r.name,
    projectId: r.projectId,
    config: r.config,
    configuredSecrets: secretKeys,
    status: r.status,
    statusMessage: r.statusMessage,
    lastCheckedAt: r.lastCheckedAt,
    createdAt: r.createdAt,
  };
}

async function probe(
  provider: IntegrationProvider,
  config: Record<string, string>,
  secrets: Record<string, string>,
): Promise<{ ok: boolean; message: string }> {
  const get = async (url: string, headers: Record<string, string> = {}) => {
    if (!isAllowedIntegrationUrl(url, allowedHosts())) return { ok: false, message: 'host fora de INTEGRATION_ALLOWED_HOSTS' };
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'manual' });
    return res.ok ? { ok: true, message: `HTTP ${res.status}` } : { ok: false, message: `HTTP ${res.status}` };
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
        const check = validatePostgresConnectionString(secrets.connectionString, allowedHosts());
        if (!check.ok) return { ok: false, message: check.reason };
        const client = new pg.Client({ connectionString: secrets.connectionString, connectionTimeoutMillis: 4000 });
        let r: { rows: Array<{ ro: string }> };
        try {
          await client.connect();
          r = await client.query<{ ro: string }>("SELECT current_setting('default_transaction_read_only') AS ro");
        } finally {
          await client.end().catch(() => undefined);
        }
        return r.rows[0]?.ro === 'on'
          ? { ok: true, message: 'conectado (somente leitura)' }
          : { ok: false, message: 'role NÃO é somente leitura — configure default_transaction_read_only' };
      }
    }
  } catch (err) {
    // Mensagem genérica: erros brutos de rede/driver podem revelar topologia interna.
    const code = (err as { code?: string }).code;
    return {
      ok: false,
      message:
        code === '28P01'
          ? 'falha de autenticação'
          : code === 'ECONNREFUSED'
            ? 'conexão recusada'
            : (err as Error).name === 'TimeoutError'
              ? 'tempo esgotado'
              : 'falha de conexão',
    };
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

  private async find(ctx: RequestContext, id: string) {
    const r = await this.prisma.client.integration.findFirst({ where: { id, organizationId: ctx.organizationId } });
    if (!r) throw new NotFoundException('Integração não encontrada');
    return r;
  }

  @Get()
  async list(@Ctx() ctx: RequestContext) {
    const rows = await this.prisma.client.integration.findMany({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: 'asc' } });
    return { providers: SPEC, items: rows.map(view) };
  }

  @Post()
  @RequirePermission('integrations:write')
  async create(@Ctx() ctx: RequestContext, @Body() dto: CreateIntegrationDto) {
    if (dto.projectId && !(await this.prisma.client.project.findFirst({ where: { id: dto.projectId, organizationId: ctx.organizationId } })))
      throw new NotFoundException('Projeto não encontrado');
    const secrets = pick(dto.provider, 'secrets', dto.secrets);
    const row = await this.prisma.client.integration.create({
      data: {
        organizationId: ctx.organizationId,
        projectId: dto.projectId ?? null,
        provider: dto.provider,
        name: dto.name,
        config: pick(dto.provider, 'config', dto.config) ?? {},
        secretsEncrypted: secrets && Object.keys(secrets).length ? encryptJson(secrets, env.ENCRYPTION_KEY) : null,
      },
    });
    await this.audit.log(ctx, 'integration.created', 'integration', row.id, { provider: row.provider, name: row.name, secretKeys: Object.keys(secrets ?? {}) });
    return view(row);
  }

  @Patch(':id')
  @RequirePermission('integrations:write')
  async update(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateIntegrationDto) {
    const current = await this.find(ctx, id);
    const currentConfig = (current.config ?? {}) as Record<string, string>;
    const endpointChanged = Object.entries(dto.config ?? {}).some(([k, v]) => k.toLowerCase().includes('url') && currentConfig[k] !== v);
    // Trocar o endpoint exige reenviar TODOS os segredos já configurados; eles substituem os antigos
    // (sem mescla), para que tokens existentes nunca sejam redirecionados a um novo host.
    const existingSecrets = decryptJson(current.secretsEncrypted, env.ENCRYPTION_KEY);
    const incoming = pick(current.provider, 'secrets', dto.secrets);
    if (endpointChanged) {
      const missing = Object.keys(existingSecrets).filter((k) => !incoming?.[k]);
      if (missing.length) throw new BadRequestException(`Ao alterar URLs da integração, reenvie os segredos: ${missing.join(', ')}`);
    }
    const secrets = incoming ? (endpointChanged ? incoming : { ...existingSecrets, ...incoming }) : undefined;
    const row = await this.prisma.client.integration.update({
      where: { id: current.id },
      data: {
        ...(dto.config ? { config: pick(current.provider, 'config', dto.config) } : {}),
        ...(secrets ? { secretsEncrypted: encryptJson(secrets, env.ENCRYPTION_KEY) } : {}),
        status: 'UNKNOWN',
      },
    });
    await this.audit.log(ctx, 'integration.updated', 'integration', id, {
      configKeys: Object.keys(dto.config ?? {}),
      secretKeys: Object.keys(dto.secrets ?? {}),
    });
    return view(row);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('integrations:write')
  async remove(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.find(ctx, id);
    await this.prisma.client.integration.delete({ where: { id } });
    await this.audit.log(ctx, 'integration.deleted', 'integration', id);
  }

  @Post(':id/test')
  @HttpCode(200)
  @RequirePermission('integrations:write')
  async test(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    const r = await this.find(ctx, id);
    const result = await probe(r.provider, r.config as Record<string, string>, decryptJson(r.secretsEncrypted, env.ENCRYPTION_KEY));
    const row = await this.prisma.client.integration.update({
      where: { id },
      data: { status: result.ok ? 'CONNECTED' : 'ERROR', statusMessage: result.message, lastCheckedAt: new Date() },
    });
    return view(row);
  }
}
