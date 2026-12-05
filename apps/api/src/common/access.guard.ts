import { type CanActivate, type ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { hasPermission, type Permission, type Role } from '@aiops/shared-types';
import { PrismaService } from './prisma.service.js';
import { type AuthedRequest, IS_PUBLIC, NO_TENANT, PERMISSION, QUERY_TOKEN } from './context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Guard global: (1) autenticação JWT, (2) resolução do tenant pela membership
 * real do usuário (header X-Organization-Id), (3) autorização RBAC.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(JwtService) private readonly jwt: JwtService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
  ) {}

  private meta<T>(key: string, ctx: ExecutionContext): T | undefined {
    return this.reflector.getAllAndOverride<T>(key, [ctx.getHandler(), ctx.getClass()]);
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true;
    if (this.meta<boolean>(IS_PUBLIC, ctx)) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();

    const header = req.headers.authorization;
    let token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token && this.meta<boolean>(QUERY_TOKEN, ctx) && typeof req.query.access_token === 'string') token = req.query.access_token;
    if (!token) throw new UnauthorizedException('Token ausente');
    let payload: { sub: string; email: string };
    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Token inválido ou expirado');
    }
    req.user = { userId: payload.sub, email: payload.email };
    if (this.meta<boolean>(NO_TENANT, ctx)) return true;

    const orgHeader = req.headers['x-organization-id'];
    const orgId =
      (Array.isArray(orgHeader) ? orgHeader[0] : orgHeader) ??
      (this.meta<boolean>(QUERY_TOKEN, ctx) && typeof req.query.org === 'string' ? req.query.org : undefined);
    if (!orgId || !UUID.test(orgId)) throw new ForbiddenException('Cabeçalho X-Organization-Id ausente ou inválido');
    const membership = await this.prisma.client.organizationMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId: payload.sub } },
    });
    // Mesmo erro para "organização inexistente" e "sem acesso": não revela a existência de outras organizações.
    if (!membership) throw new ForbiddenException('Sem acesso a esta organização');
    req.ctx = { userId: payload.sub, email: payload.email, organizationId: orgId, role: membership.role as Role, ip: req.ip };

    const permission = this.meta<Permission>(PERMISSION, ctx) ?? 'read';
    if (!hasPermission(req.ctx.role, permission)) throw new ForbiddenException(`Permissão necessária: ${permission}`);
    return true;
  }
}
