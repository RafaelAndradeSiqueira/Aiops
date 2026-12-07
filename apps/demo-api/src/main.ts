import { telemetry } from './instrument.js';
import 'reflect-metadata';
import { Controller, Get, Header, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AllExceptionsFilter, httpObservability } from './common/http.js';
import { Database, migrateLab } from './lab/db.js';
import { Deployments } from './lab/deployments.js';
import { LabController } from './lab/lab.controller.js';
import { logger } from './lab/logger.js';
import { registry } from './lab/metrics.js';
import { ScenarioState } from './lab/scenarios.js';
import { startTraffic } from './lab/traffic.js';
import { ShopController } from './shop/shop.controller.js';
import { ShopService } from './shop/shop.service.js';

@Controller()
class MetricsController {
  @Get('metrics')
  @Header('Content-Type', registry.contentType)
  metrics() {
    return registry.metrics();
  }
}

async function bootstrap() {
  const connectionString = process.env.LAB_DATABASE_URL;

  if (!connectionString) throw new Error('LAB_DATABASE_URL não configurado');
  const database = new Database(connectionString);
  const adminDb = new Database(connectionString, { admin: true });

  await migrateLab(adminDb);
  const flags = new ScenarioState(adminDb);

  await flags.load();
  const deployments = new Deployments(adminDb);

  await deployments.load();
  const shop = new ShopService(database, flags, deployments);

  shop.syncCpuWorker();

  @Module({
    controllers: [ShopController, LabController, MetricsController],
    providers: [
      { provide: Database, useValue: database },
      { provide: 'ADMIN_DB', useValue: adminDb },
      { provide: ScenarioState, useValue: flags },
      { provide: Deployments, useValue: deployments },
      { provide: ShopService, useValue: shop },
    ],
  })
  class AppModule {}

  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn'] });

  app.use(httpObservability);
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
  const port = Number(process.env.DEMO_API_PORT ?? 4000);

  await app.listen(port);
  logger.info({ port, version: deployments.version, otel: telemetry.enabled }, `demo-api ouvindo na porta ${port}`);
  startTraffic(`http://127.0.0.1:${port}`);
}

bootstrap().catch((bootstrapError) => {
  logger.fatal({ err: bootstrapError }, 'Falha ao iniciar demo-api');
  setTimeout(() => process.exit(1), 500);
});
