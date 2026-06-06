import { PrismaClient } from '@prisma/client';

/** Typed as `PrismaClient` so delegates (e.g. `organizer`) always match the generated schema. */
export const prisma: PrismaClient = new PrismaClient({
  log: process.env.NODE_ENV === 'production' ? ['error'] : ['warn', 'error'],
});
