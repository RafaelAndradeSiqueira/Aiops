import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission, Role } from '@aiops/shared-types';
import type { Request } from 'express';

export interface RequestContext {
  userId: string;
  email: string;
  organizationId: string;
  role: Role;
  ip?: string | undefined;
}

export interface AuthedRequest extends Request {
  user?: { userId: string; email: string };
  ctx?: RequestContext;
}

export const IS_PUBLIC = 'aiops:public';
export const NO_TENANT = 'aiops:no-tenant';
export const PERMISSION = 'aiops:permission';
export const QUERY_TOKEN = 'aiops:query-token';

export const Public = () => SetMetadata(IS_PUBLIC, true);
export const NoTenant = () => SetMetadata(NO_TENANT, true);
export const RequirePermission = (p: Permission) => SetMetadata(PERMISSION, p);
export const AllowQueryToken = () => SetMetadata(QUERY_TOKEN, true);

export const Ctx = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestContext => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();

  if (!req.ctx) throw new Error('Contexto de organização ausente');

  return req.ctx;
});

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext) => ctx.switchToHttp().getRequest<AuthedRequest>().user);
