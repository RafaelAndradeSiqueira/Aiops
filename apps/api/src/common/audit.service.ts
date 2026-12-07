import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@aiops/database';
import type { RequestContext } from './context.js';
import { PrismaService } from './prisma.service.js';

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
