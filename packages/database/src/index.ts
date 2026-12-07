import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';

export * from './generated/prisma/client.js';
export * from './crypto.js';
export * from './vector.js';

export interface CreatePrismaOptions {
  connectionString?: string;
  max?: number;
}

export function createPrismaClient(options: CreatePrismaOptions = {}): PrismaClient {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;

  if (!connectionString) throw new Error('DATABASE_URL não configurado');
  const adapter = new PrismaPg({ connectionString, max: options.max ?? 10 });

  return new PrismaClient({ adapter });
}
