import {
  BadGatewayException,
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { decryptJson } from '@aiops/database';
import { integrationAllowedHosts, isAllowedIntegrationUrl } from '@aiops/shared-schemas';
import { AuditService } from '../common/audit.service.js';
import { env } from '../common/config.js';
import { Ctx, RequirePermission, type RequestContext } from '../common/context.js';
import { PrismaService } from '../common/prisma.service.js';

interface LabScenario {
  id: string;
  title: string;
  description: string;
  category: string;
  enabled: boolean;
  since: string | null;
}

interface LabTarget {
  id: string;
  name: string;
  url: string;
  adminToken: string | undefined;
}

const allowedHosts = integrationAllowedHosts(env.INTEGRATION_ALLOWED_HOSTS);
const SCENARIO_ID = /^[a-z0-9-]{1,50}$/;
const ACTIONS = { enable: 'enable', disable: 'disable' } as const;

async function callLab<T>(target: LabTarget, path: string, method: 'GET' | 'POST' = 'GET'): Promise<T> {
  if (!isAllowedIntegrationUrl(target.url, allowedHosts)) throw new BadGatewayException('Host do laboratório fora de INTEGRATION_ALLOWED_HOSTS');
  if (!target.adminToken) throw new BadGatewayException('Integração sem adminToken configurado');
  let response: Response;

  try {
    response = await fetch(`${target.url.replace(/\/$/, '')}${path}`, {
      method,
      headers: { 'x-lab-admin-token': target.adminToken },
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
    });
  } catch {
    throw new BadGatewayException('Laboratório inacessível');
  }

  if (!response.ok) throw new BadGatewayException(`Laboratório respondeu HTTP ${response.status}`);

  return (await response.json()) as T;
}

@ApiTags('lab')
@ApiBearerAuth()
@Controller('lab')
export class LabController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private async targets(requestContext: RequestContext, id?: string): Promise<LabTarget[]> {
    const rows = await this.prisma.client.integration.findMany({
      where: { organizationId: requestContext.organizationId, provider: 'LAB_RECOVERY', ...(id ? { id } : {}) },
      orderBy: { createdAt: 'asc' },
    });

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      url: String((row.config as { url?: string }).url ?? ''),
      adminToken: decryptJson(row.secretsEncrypted, env.ENCRYPTION_KEY).adminToken,
    }));
  }

  @Get('scenarios')
  async list(@Ctx() requestContext: RequestContext) {
    const targets = await this.targets(requestContext);

    return Promise.all(
      targets.map(async (target) => {
        try {
          const scenarios = await callLab<LabScenario[]>(target, '/lab/scenarios');

          return {
            id: target.id,
            name: target.name,
            reachable: true,
            scenarios: scenarios.map(({ id, title, description, category, enabled, since }) => ({ id, title, description, category, enabled, since })),
          };
        } catch (labError) {
          return { id: target.id, name: target.name, reachable: false, error: (labError as Error).message, scenarios: [] };
        }
      }),
    );
  }

  @Post('environments/:targetId/scenarios/:scenarioId/:action')
  @HttpCode(200)
  @RequirePermission('lab:trigger')
  async toggle(
    @Ctx() requestContext: RequestContext,
    @Param('targetId', ParseUUIDPipe) targetId: string,
    @Param('scenarioId') scenarioId: string,
    @Param('action', new ParseEnumPipe(ACTIONS)) action: keyof typeof ACTIONS,
  ) {
    if (!SCENARIO_ID.test(scenarioId)) throw new BadRequestException('Cenário inválido');
    const [target] = await this.targets(requestContext, targetId);

    if (!target) throw new NotFoundException('Ambiente de laboratório não encontrado');
    const result = await callLab<{ id: string; enabled: boolean }>(target, `/lab/scenarios/${scenarioId}/${action}`, 'POST');

    await this.audit.log(requestContext, `lab.scenario.${action}d`, 'integration', target.id, { scenario: scenarioId, environment: target.name });

    return result;
  }
}
