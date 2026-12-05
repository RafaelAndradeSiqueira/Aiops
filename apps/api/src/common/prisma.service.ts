import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { createPrismaClient, type PrismaClient } from '@aiops/database';

@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly client: PrismaClient = createPrismaClient({ max: 10 });

  async onModuleDestroy() {
    await this.client.$disconnect();
  }
}
