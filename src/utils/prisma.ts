import { PrismaClient } from '@prisma/client';
import logger from './logger';

// Declare global variable for PrismaClient
declare global {
    var prisma: PrismaClient | undefined;
}

// Create a singleton Prisma client that can be shared across files
export const prisma = global.prisma || new PrismaClient({
    log: [
        { emit: 'event', level: 'error' },
        ...(process.env.NODE_ENV === 'development' ? [{ emit: 'event', level: 'query' } as const] : []),
    ],
});

// Prevent multiple instances during hot reloading in development
if (process.env.NODE_ENV !== 'production') global.prisma = prisma;

// Handle Prisma connection events
// Handle Prisma connection events with proper type assertions
(prisma as any).$on('query', (e: { duration: number }) => {
    if (process.env.NODE_ENV === 'development') {
        logger.debug('Database query completed.', { duration: e.duration });
    }
});

(prisma as any).$on('error', () => {
    logger.error('Prisma reported an error.');
});

// Graceful shutdown function to close Prisma connections
export const disconnectPrisma = async () => {
    await prisma.$disconnect();
    logger.info('Disconnected from database');
};
