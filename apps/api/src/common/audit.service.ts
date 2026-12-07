import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '@aiops/database';
import type { RequestContext } from './context.js';
import { PrismaService } from './prisma.service.js';

@Injectable()
export class AuditService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  log(
    requestContext: Pick<RequestContext, 'organizationId' | 'userId' | 'ip'>,
    action: string,
    resourceType: string,
    resourceId: string | null,
    data: Record<string, unknown> = {},
  ) {
    return this.prisma.client.auditLog.create({
      data: {
        organizationId: requestContext.organizationId,
        actorType: 'USER',
        actorId: requestContext.userId,
        action,
        resourceType,
        resourceId,
        data: data as Prisma.InputJsonValue,
        ip: requestContext.ip ?? null,
      },
    });
  }
}

export function userHistoryEntry(
  requestContext: Pick<RequestContext, 'organizationId' | 'userId'>,
  incidentId: string,
  eventType: string,
  message: string,
  data?: Record<string, unknown>,
) {
  return {
    organizationId: requestContext.organizationId,
    incidentId,
    eventType,
    message,
    actorUserId: requestContext.userId,
    ...(data ? { data: data as Prisma.InputJsonValue } : {}),
  };
}
