import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../lab/logger.js';
import { httpDuration, httpRequests } from '../lab/metrics.js';
import { HttpError } from '../shop/shop.service.js';

const IGNORED = new Set(['/metrics', '/favicon.ico']);

export function httpObservability(request: Request, response: Response, next: NextFunction) {
  if (IGNORED.has(request.path)) return next();
  const end = httpDuration.startTimer();
  const startedAt = Date.now();

  response.on('finish', () => {
    const route = normalizeRoute(request.path);
    const labels = { method: request.method, route, status: String(response.statusCode) };

    end(labels);
    httpRequests.inc(labels);
    const durationMs = Date.now() - startedAt;
    const level = response.statusCode >= 500 ? 'error' : response.statusCode >= 400 || durationMs > 1500 ? 'warn' : 'info';

    if (level !== 'info' || Math.random() < 0.2 || route.startsWith('/lab')) {
      logger[level](
        { http: { method: request.method, route, status: response.statusCode, durationMs } },
        `${request.method} ${route} ${response.statusCode} ${durationMs}ms`,
      );
    }
  });
  next();
}

function normalizeRoute(path: string): string {
  return path.replace(/\/v\d+\.\d+\.\d+$/, '/:version').replace(/\/\d+(?=\/|$)/g, '/:id');
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const httpContext = host.switchToHttp();
    const response = httpContext.getResponse<Response>();
    const request = httpContext.getRequest<Request>();
    let status = 500;
    let message = 'Internal server error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      message = exception.message;
    } else if (exception instanceof HttpError) {
      status = exception.status;
      message = exception.message;
    } else if (exception instanceof Error && (exception as { code?: string }).code === '40P01') {
      status = 409;
      message = 'deadlock detected';
    } else if (exception instanceof Error && exception.message.includes('timeout exceeded when trying to connect')) {
      status = 503;
      message = 'database connection pool exhausted';
    }

    if (status >= 500 || status === 409) {
      const normalizedError = exception instanceof Error ? exception : new Error(String(exception));

      logger.error(
        {
          error: {
            type: normalizedError.name,
            message: normalizedError.message,
            stack: normalizedError.stack,
            code: (normalizedError as { code?: string }).code,
          },
          http: { method: request.method, route: normalizeRoute(request.path), status },
        },
        `Unhandled error on ${request.method} ${normalizeRoute(request.path)}: ${normalizedError.name}: ${normalizedError.message}`,
      );
      if (process.env.SENTRY_DSN) Sentry.captureException(normalizedError, { tags: { route: normalizeRoute(request.path) } });
    }

    response.status(status).json({ statusCode: status, message });
  }
}
