import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module.js';
import { env } from './common/config.js';
import { logger } from './common/logger.js';
import { httpDuration, httpRequests } from './modules/health.js';

export async function createApp() {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn'] });

  app.enableCors({
    origin: env.WEB_ORIGIN.split(',').map((origin) => origin.trim()),
    credentials: false,
    allowedHeaders: ['authorization', 'content-type', 'x-organization-id'],
  });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.use((request: Request, response: Response, next: NextFunction) => {
    const end = httpDuration.startTimer();

    response.on('finish', () => {
      const route = (request.route?.path as string | undefined) ?? 'unmatched';

      httpRequests.inc({ method: request.method, route, status: String(response.statusCode) });
      end({ method: request.method, route });
      if (route !== '/health' && route !== '/metrics') logger.info({ method: request.method, route, status: response.statusCode }, 'http');
    });
    next();
  });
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
