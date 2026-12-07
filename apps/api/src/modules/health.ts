import { Controller, Get, Header, HttpStatus, Inject, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import client from 'prom-client';
import { Public } from '../common/context.js';
import { QueueService } from '../common/queue.service.js';
import { PrismaService } from '../common/prisma.service.js';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry });
export const httpRequests = new client.Counter({
  name: 'aiops_api_http_requests_total',
  help: 'Requisições HTTP da API',
  labelNames: ['method', 'route', 'status'],
  registers: [registry],
});
export const httpDuration = new client.Histogram({
  name: 'aiops_api_http_request_duration_seconds',
  help: 'Latência HTTP da API',
  labelNames: ['method', 'route'],
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

@ApiTags('health')
@Controller()
@SkipThrottle()
export class HealthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(QueueService) private readonly queues: QueueService,
  ) {}

  @Public()
  @Get('health')
  async health(@Res({ passthrough: true }) response: Response) {
    const check = async (probe: () => Promise<unknown>) => {
      const startedAt = Date.now();

      try {
        await probe();

        return { status: 'up', latencyMs: Date.now() - startedAt };
      } catch {
        return { status: 'down', latencyMs: Date.now() - startedAt };
      }
    };

    const [database, redis] = await Promise.all([
      check(() => this.prisma.client.$queryRaw`SELECT 1`),
      check(() =>
        this.queues.ping().then((reachable) => {
          if (!reachable) throw new Error('redis');
        }),
      ),
    ]);
    const healthy = database.status === 'up' && redis.status === 'up';

    response.status(healthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);

    return { status: healthy ? 'ok' : 'degraded', checks: { database, redis }, uptimeSeconds: Math.round(process.uptime()) };
  }

  @Public()
  @Get('metrics')
  @Header('content-type', 'text/plain; version=0.0.4')
  metrics() {
    return registry.metrics();
  }
}
