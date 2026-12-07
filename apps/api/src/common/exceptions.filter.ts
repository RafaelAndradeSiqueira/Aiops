import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { Prisma } from '@aiops/database';
import { scrubSecrets } from '@aiops/logger';
import type { Request, Response } from 'express';
import { logger } from './logger.js';

const PRISMA_ERRORS: Record<string, [number, string]> = {
  P2002: [409, 'Registro duplicado'],
  P2025: [404, 'Registro não encontrado'],
  P2003: [400, 'Referência inválida'],
};

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const request = host.switchToHttp().getRequest<Request>();
    let status: number = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Erro interno';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();

      message = typeof body === 'string' ? body : ((body as { message?: string | string[] }).message ?? exception.message);
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError && PRISMA_ERRORS[exception.code]) {
      [status, message] = PRISMA_ERRORS[exception.code]!;
    }

    if (status >= 500)
      logger.error(
        { err: exception instanceof Error ? { message: scrubSecrets(exception.message), stack: exception.stack } : exception, path: request.path },
        'Erro não tratado',
      );
    response.status(status).json({ statusCode: status, message, path: request.path, timestamp: new Date().toISOString() });
  }
}
