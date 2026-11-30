import { PrismaClient } from '@prisma/client';

export function createPrisma(url) {
  return new PrismaClient(url ? { datasources: { db: { url } } } : undefined);
}
