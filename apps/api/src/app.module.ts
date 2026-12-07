import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AccessGuard } from './common/access.guard.js';
import { env } from './common/config.js';
import { AuditService } from './common/audit.service.js';
import { EventsService } from './common/events.service.js';
import { AllExceptionsFilter } from './common/exceptions.filter.js';
import { QueueService } from './common/queue.service.js';
import { PrismaService } from './common/prisma.service.js';
import { ApprovalsController } from './modules/approvals.js';
import { AuditController } from './modules/audit.js';
import { AuthController } from './modules/auth.js';
import { ProjectsController, ServicesController } from './modules/catalog.js';
import { HealthController } from './modules/health.js';
import { IncidentsController, InvestigationsController } from './modules/incidents.js';
import { IntegrationsController } from './modules/integrations.js';
import { LabController } from './modules/lab.js';
import { OrganizationsController } from './modules/organizations.js';
import { ReportsController } from './modules/reports.js';

@Module({
  imports: [
    JwtModule.register({ secret: env.JWT_SECRET, signOptions: { expiresIn: env.JWT_EXPIRES_IN as never } }),
    ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 300 }]),
  ],
  controllers: [
    AuthController,
    OrganizationsController,
    ProjectsController,
    ServicesController,
    IntegrationsController,
    LabController,
    IncidentsController,
    InvestigationsController,
    ApprovalsController,
    ReportsController,
    AuditController,
    HealthController,
  ],
  providers: [
    PrismaService,
    AuditService,
    QueueService,
    EventsService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: AccessGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}
