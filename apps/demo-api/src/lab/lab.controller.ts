import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { ShopService } from '../shop/shop.service.js';
import { Database } from './db.js';
import { BAD_VERSION, Deployments } from './deployments.js';
import { isScenarioId, ScenarioState } from './scenarios.js';

function assertAdmin(token: string | undefined) {
  const expected = process.env.LAB_ADMIN_TOKEN;
  if (!expected) throw new UnauthorizedException('LAB_ADMIN_TOKEN não configurado no laboratório');
  const a = Buffer.from(token ?? '');
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException('Token administrativo inválido');
}

/**
 * Endpoints do laboratório:
 * - leitura pública: health, versão e histórico de deployments (fonte do Deployment MCP);
 * - administrativos (x-lab-admin-token): ativar/desativar cenários e operações de recuperação.
 */
@Controller()
export class LabController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject('ADMIN_DB') private readonly adminDb: Database,
    @Inject(ScenarioState) private readonly flags: ScenarioState,
    @Inject(Deployments) private readonly deployments: Deployments,
    @Inject(ShopService) private readonly shop: ShopService,
  ) {}

  @Get('health')
  async health() {
    let database = 'ok';
    try {
      await this.db.query('health', 'SELECT 1');
    } catch {
      database = 'error';
    }
    const pool = this.db.stats();
    const status = database === 'ok' && pool.waiting < pool.max ? 'ok' : 'degraded';
    return { status, version: this.deployments.version, database, pool };
  }

  @Get('lab/deployments')
  async listDeployments(@Query('limit') limit?: string) {
    return { active: this.deployments.version, items: await this.deployments.list(Number(limit ?? 20)) };
  }

  @Get('lab/deployments/:version')
  async getDeployment(@Param('version') version: string) {
    const d = await this.deployments.get(version);
    if (!d) throw new NotFoundException(`Deployment ${version} não encontrado`);
    return d;
  }

  @Get('lab/scenarios')
  scenarios(@Headers('x-lab-admin-token') token?: string) {
    assertAdmin(token);
    return this.flags.list();
  }

  @Post('lab/scenarios/:id/:action')
  async toggle(@Param('id') id: string, @Param('action') action: string, @Headers('x-lab-admin-token') token?: string) {
    assertAdmin(token);
    if (!isScenarioId(id)) throw new NotFoundException(`Cenário ${id} desconhecido`);
    if (action !== 'enable' && action !== 'disable') throw new BadRequestException('Ação deve ser enable|disable');
    const enable = action === 'enable';
    if (id === 'bad-deployment') {
      if (enable) {
        await this.deployments.deploy({ ...BAD_VERSION, kind: 'deploy' });
      } else if (this.deployments.version === BAD_VERSION.version) {
        await this.deployments.rollback('v1.3.2');
      }
    }
    await this.flags.set(id, enable, 'lab-admin');
    this.shop.syncCpuWorker();
    return { id, enabled: enable };
  }

  // ───────────── Operações de recuperação (chamadas apenas pelo Recovery MCP) ─────────────

  @Post('lab/recovery/disable-feature-flag')
  async disableFlag(@Body() body: { flag?: string }, @Headers('x-lab-admin-token') token?: string) {
    assertAdmin(token);
    if (!body.flag || !isScenarioId(body.flag)) throw new BadRequestException('flag inválida');
    const wasEnabled = this.flags.isOn(body.flag);
    await this.flags.set(body.flag, false, 'recovery');
    this.shop.syncCpuWorker();
    return { flag: body.flag, wasEnabled, enabled: false };
  }

  @Post('lab/recovery/rollback')
  async rollback(@Body() body: { targetVersion?: string }, @Headers('x-lab-admin-token') token?: string) {
    assertAdmin(token);
    if (!body.targetVersion) throw new BadRequestException('targetVersion obrigatório');
    const from = this.deployments.version;
    try {
      const target = await this.deployments.rollback(body.targetVersion);
      if (from === BAD_VERSION.version) await this.flags.set('bad-deployment', false, 'recovery');
      return { from, to: target.version };
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Post('lab/recovery/reset-connection-pool')
  async resetPool(@Headers('x-lab-admin-token') token?: string) {
    assertAdmin(token);
    const released = this.shop.forgetLeakedConnections();
    const result = await this.db.resetPool();
    return { ...result, leakedConnectionsDiscarded: released };
  }

  @Post('lab/recovery/cancel-blocking-queries')
  async cancelBlocking(@Body() body: { minDurationSeconds?: number }, @Headers('x-lab-admin-token') token?: string) {
    assertAdmin(token);
    const min = Number(body.minDurationSeconds ?? 30);
    if (!Number.isInteger(min) || min < 1 || min > 3600) throw new BadRequestException('minDurationSeconds inválido');
    // Restrito às conexões do PRÓPRIO serviço (application_name demo-api-*) que bloqueiam outras.
    const { rows } = await this.adminDb.query<{ pid: number; cancelled: boolean }>(
      'cancel_blocking',
      `SELECT pid, pg_cancel_backend(pid) AS cancelled
         FROM pg_stat_activity
        WHERE application_name LIKE 'demo-api-%'
          AND state <> 'idle'
          AND now() - query_start > make_interval(secs => $1)
          AND pid IN (SELECT unnest(pg_blocking_pids(a.pid)) FROM pg_stat_activity a)
          AND pid <> pg_backend_pid()`,
      [min],
    );
    return { cancelled: rows.filter((r) => r.cancelled).map((r) => r.pid) };
  }
}
