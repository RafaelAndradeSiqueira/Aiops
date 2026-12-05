import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module.js';
import { env } from './common/config.js';
import { logger } from './common/infra.js';
import { httpDuration, httpRequests } from './modules/health.js';

export async function createApp() {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn'] });
  app.enableCors({
    origin: env.WEB_ORIGIN.split(',').map((s) => s.trim()),
    credentials: false,
    allowedHeaders: ['authorization', 'content-type', 'x-organization-id'],
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.use((req: Request, res: Response, next: NextFunction) => {
    const end = httpDuration.startTimer();
    res.on('finish', () => {
      const route = (req.route?.path as string | undefined) ?? 'unmatched';
      httpRequests.inc({ method: req.method, route, status: String(res.statusCode) });
      end({ method: req.method, route });
      if (route !== '/health' && route !== '/metrics') logger.info({ method: req.method, route, status: res.statusCode }, 'http');
    });
    next();
  });
  // Swagger: http://localhost:3000/docs
  const doc = new DocumentBuilder()
    .setTitle('AIOps Commander API')
    .setDescription('Investigação autônoma de incidentes com aprovação humana obrigatória. Envie `Authorization: Bearer <token>` e `X-Organization-Id`.')
    .setVersion('0.1.0')
    .addBearerAuth()
    .addGlobalParameters({ name: 'X-Organization-Id', in: 'header', required: false, schema: { type: 'string', format: 'uuid' } })
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, doc));
  app.enableShutdownHooks();
  return app;
}
