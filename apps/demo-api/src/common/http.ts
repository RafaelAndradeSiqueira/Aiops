import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import type { NextFunction, Request, Response } from 'express';
import { logger } from '../lab/logger.js';
import { httpDuration, httpRequests } from '../lab/metrics.js';
import { HttpError } from '../shop/shop.service.js';

const IGNORED = new Set(['/metrics', '/favicon.ico']);

/** Métricas RED + log estruturado por requisição. */
export function httpObservability(req: Request, res: Response, next: NextFunction) {
  if (IGNORED.has(req.path)) return next();
  const end = httpDuration.startTimer();
  const started = Date.now();
  res.on('finish', () => {
    const route = normalizeRoute(req.path);
    const labels = { method: req.method, route, status: String(res.statusCode) };
    end(labels);
    httpRequests.inc(labels);
    const ms = Date.now() - started;
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 || ms > 1500 ? 'warn' : 'info';
    if (level !== 'info' || Math.random() < 0.2 || route.startsWith('/lab')) {
      logger[level]({ http: { method: req.method, route, status: res.statusCode, durationMs: ms } }, `${req.method} ${route} ${res.statusCode} ${ms}ms`);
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
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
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
      const err = exception instanceof Error ? exception : new Error(String(exception));
      logger.error(
        {
          error: { type: err.name, message: err.message, stack: err.stack, code: (err as { code?: string }).code },
          http: { method: req.method, route: normalizeRoute(req.path), status },
        },
        `Unhandled error on ${req.method} ${normalizeRoute(req.path)}: ${err.name}: ${err.message}`,
      );
      if (process.env.SENTRY_DSN) Sentry.captureException(err, { tags: { route: normalizeRoute(req.path) } });
    }
    res.status(status).json({ statusCode: status, message });
  }
}
