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
export const RequirePermission = (permission: Permission) => SetMetadata(PERMISSION, permission);
export const AllowQueryToken = () => SetMetadata(QUERY_TOKEN, true);

export const Ctx = createParamDecorator((_: unknown, requestContext: ExecutionContext): RequestContext => {
  const request = requestContext.switchToHttp().getRequest<AuthedRequest>();

  if (!request.ctx) throw new Error('Contexto de organização ausente');

  return request.ctx;
});

export const CurrentUser = createParamDecorator(
  (_: unknown, executionContext: ExecutionContext) => executionContext.switchToHttp().getRequest<AuthedRequest>().user,
);
