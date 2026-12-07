import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client.js';

export * from './generated/prisma/client.js';
export * from './crypto.js';
export * from './vector.js';

export interface CreatePrismaOptions {
  connectionString?: string;
  max?: number;
}

export function createPrismaClient(opts: CreatePrismaOptions = {}): PrismaClient {
  const connectionString = opts.connectionString ?? process.env.DATABASE_URL;

  if (!connectionString) throw new Error('DATABASE_URL não configurado');
  const adapter = new PrismaPg({ connectionString, max: opts.max ?? 10 });

  return new PrismaClient({ adapter });
}
