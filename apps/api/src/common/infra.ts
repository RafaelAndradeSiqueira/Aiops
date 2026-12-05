import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus, Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@aiops/database';
import { createLogger, scrubSecrets } from '@aiops/logger';
import { investigationChannel, QUEUES, type InvestigationEvent } from '@aiops/shared-types';
import { Queue, type JobsOptions } from 'bullmq';
import type { Request, Response } from 'express';
import { Redis } from 'ioredis';
import type { RequestContext } from './context.js';
import { env } from './config.js';
import { PrismaService } from './prisma.service.js';

export const logger = createLogger({ name: 'aiops-api' });

/** Erros padronizados; nunca expõe stack, SQL ou segredos ao cliente. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request>();
    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Erro interno';
    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      message = typeof body === 'string' ? body : ((body as { message?: string | string[] }).message ?? exception.message);
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2002') [status, message] = [409, 'Registro duplicado'];
      else if (exception.code === 'P2025') [status, message] = [404, 'Registro não encontrado'];
      else if (exception.code === 'P2003') [status, message] = [400, 'Referência inválida'];
    }
    if (status >= 500)
      logger.error(
        { err: exception instanceof Error ? { message: scrubSecrets(exception.message), stack: exception.stack } : exception, path: req.path },
        'Erro não tratado',
      );
    res.status(status).json({ statusCode: status, message, path: req.path, timestamp: new Date().toISOString() });
  }
}

/** Auditoria de operações sensíveis. */
@Injectable()
export class AuditService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  log(
    ctx: Pick<RequestContext, 'organizationId' | 'userId' | 'ip'>,
    action: string,
    resourceType: string,
    resourceId: string | null,
    data: Record<string, unknown> = {},
  ) {
    return this.prisma.client.auditLog.create({
      data: {
        organizationId: ctx.organizationId,
        actorType: 'USER',
        actorId: ctx.userId,
        action,
        resourceType,
        resourceId,
        data: data as Prisma.InputJsonValue,
        ip: ctx.ip ?? null,
      },
    });
  }
}

export function redisConnection() {
  const u = new URL(env.REDIS_URL);
  return { host: u.hostname, port: Number(u.port || 6379), password: u.password || undefined, maxRetriesPerRequest: null };
}

/** Publicação de jobs nas filas BullMQ (execução longa nunca roda na requisição HTTP). */
@Injectable()
export class QueueService implements OnModuleDestroy {
  private queues = new Map<string, Queue>();

  private queue(name: string) {
    let q = this.queues.get(name);
    if (!q) {
      q = new Queue(name, { connection: redisConnection() });
      this.queues.set(name, q);
    }
    return q;
  }

  /** jobId determinístico = idempotência (BullMQ ignora jobs duplicados com o mesmo id). */
  add(queue: (typeof QUEUES)[keyof typeof QUEUES], name: string, data: Record<string, unknown>, jobId: string, opts: JobsOptions = {}) {
    return this.queue(queue).add(name, data, {
      jobId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: 500,
      removeOnFail: 1000,
      ...opts,
    });
  }

  async ping(): Promise<boolean> {
    // Consulta leve ao Redis através da própria fila (com timeout).
    const counts = await Promise.race([
      this.queue(QUEUES.investigation).getJobCounts('waiting'),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000)),
    ]);
    return typeof counts.waiting === 'number';
  }

  async onModuleDestroy() {
    await Promise.all([...this.queues.values()].map((q) => q.close()));
  }
}

/** Assinatura de eventos em tempo real (Redis pub/sub) para o SSE. */
@Injectable()
export class EventsService implements OnModuleDestroy {
  private sub: Redis | null = null;
  private listeners = new Map<string, Set<(e: InvestigationEvent) => void>>();

  private subscriber() {
    if (!this.sub) {
      const c = redisConnection();
      this.sub = new Redis({ host: c.host, port: c.port, password: c.password, lazyConnect: false });
      this.sub.on('message', (channel: string, raw: string) => {
        const set = this.listeners.get(channel);
        if (!set) return;
        try {
          const event = JSON.parse(raw) as InvestigationEvent;
          for (const l of set) l(event);
        } catch {
          /* ignora mensagens malformadas */
        }
      });
    }
    return this.sub;
  }

  async subscribe(investigationId: string, listener: (e: InvestigationEvent) => void): Promise<() => Promise<void>> {
    const channel = investigationChannel(investigationId);
    const sub = this.subscriber();
    let set = this.listeners.get(channel);
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
      await sub.subscribe(channel);
    }
    set.add(listener);
    return async () => {
      set!.delete(listener);
      if (set!.size === 0) {
        this.listeners.delete(channel);
        await sub.unsubscribe(channel).catch(() => undefined);
      }
    };
  }

  async onModuleDestroy() {
    this.sub?.disconnect();
  }
}

export interface PageQuery {
  page?: number;
  pageSize?: number;
}

export function paginate(q: PageQuery) {
  const page = Math.max(1, Number(q.page ?? 1));
  const pageSize = Math.min(100, Math.max(1, Number(q.pageSize ?? 20)));
  return { skip: (page - 1) * pageSize, take: pageSize, page, pageSize };
}
