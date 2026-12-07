import { type CanActivate, type ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { hasPermission, type Permission, type Role } from '@aiops/shared-types';
import { PrismaService } from './prisma.service.js';
import { type AuthedRequest, IS_PUBLIC, NO_TENANT, PERMISSION, QUERY_TOKEN } from './context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  private getMetadata<T>(key: string, executionContext: ExecutionContext): T | undefined {
    return this.reflector.getAllAndOverride<T>(key, [executionContext.getHandler(), executionContext.getClass()]);
  }

  async canActivate(executionContext: ExecutionContext): Promise<boolean> {
    if (executionContext.getType() !== 'http') return true;
    if (this.getMetadata<boolean>(IS_PUBLIC, executionContext)) return true;
    const request = executionContext.switchToHttp().getRequest<AuthedRequest>();

    const header = request.headers.authorization;
    let token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;

    if (!token && this.getMetadata<boolean>(QUERY_TOKEN, executionContext) && typeof request.query.access_token === 'string')
      token = request.query.access_token;
    if (!token) throw new UnauthorizedException('Token ausente');
    let payload: { sub: string; email: string };

    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Token inválido ou expirado');
    }

    request.user = { userId: payload.sub, email: payload.email };
    if (this.getMetadata<boolean>(NO_TENANT, executionContext)) return true;

    const orgHeader = request.headers['x-organization-id'];
    const orgId =
      (Array.isArray(orgHeader) ? orgHeader[0] : orgHeader) ??
      (this.getMetadata<boolean>(QUERY_TOKEN, executionContext) && typeof request.query.org === 'string' ? request.query.org : undefined);

    if (!orgId || !UUID.test(orgId)) throw new ForbiddenException('Cabeçalho X-Organization-Id ausente ou inválido');
    const membership = await this.prisma.client.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId: payload.sub } },
    });

    if (!membership) throw new ForbiddenException('Sem acesso a esta organização');
    request.ctx = { userId: payload.sub, email: payload.email, organizationId: orgId, role: membership.role as Role, ip: request.ip };

    const permission = this.getMetadata<Permission>(PERMISSION, executionContext) ?? 'read';

    if (!hasPermission(request.ctx.role, permission)) throw new ForbiddenException(`Permissão necessária: ${permission}`);

    return true;
  }
}
