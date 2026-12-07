import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Request, Response, NextFunction } from 'express';
import logger, { logRequestEvent, runWithRequestLogContext } from '../utils/logger';
import { prisma } from '../utils/prisma';
import { getWorkspaceContext } from '../utils/workspaceContext';
import { getRequestIp } from '../utils/requestIp';

const loggedRouteMounts = new Set([
  '/admin', '/health', '/notifications', '/orders', '/payment-links',
  '/payouts', '/products', '/ready', '/verify', '/verify-abyssinia', '/verify-batch',
  '/verify-cbe', '/verify-cbebirr', '/verify-dashen', '/verify-image', '/verify-mpesa',
  '/verify-telebirr', '/webhooks',
]);

function requestGroup(path: string): string {
  if (path === '/') return '/';
  const mount = '/' + path.split('/', 2)[1]?.toLowerCase();
  if (mount === '/internal') {
    return /^\/internal\/status(?:\/|$)/i.test(path) ? '/internal/status' : '(unmatched)';
  }
  return loggedRouteMounts.has(mount) ? mount : '(unmatched)';
}

function resolvedRequestEndpoint(req: Request, group: string): string {
  const route = req.route?.path;
  if (req.baseUrl.toLowerCase() === group && typeof route === 'string' && route !== '/') {
    return group + route;
  }
  return group;
}

// In-memory cache for quick stats access
const statsCache = {
  totalRequests: 0,
  endpointStats: new Map<string, {
    count: number,
    successCount: number,
    failureCount: number,
    avgResponseTime: number
  }>(),
  ipStats: new Map<string, number>()
};

// Initialize cache from database on startup
export const initializeStatsCache = async () => {
  try {
    // Get total requests
    statsCache.totalRequests = await prisma.usageLog.count();

    // Get endpoint stats
    const endpointStats = await prisma.$queryRaw`
      SELECT 
        CONCAT(method, ' ', endpoint) as endpoint,
        COUNT(*) as count,
        SUM(CASE WHEN statusCode < 400 THEN 1 ELSE 0 END) as successCount,
        SUM(CASE WHEN statusCode >= 400 THEN 1 ELSE 0 END) as failureCount,
        AVG(responseTime) as avgResponseTime
      FROM UsageLog
      GROUP BY method, endpoint
    `;

    // Populate cache
    if (Array.isArray(endpointStats)) {
      endpointStats.forEach((stat: any) => {
        statsCache.endpointStats.set(stat.endpoint, {
          count: Number(stat.count),
          successCount: Number(stat.successCount),
          failureCount: Number(stat.failureCount),
          avgResponseTime: Number(stat.avgResponseTime)
        });
      });
    }

    // Get IP stats
    const ipStats = await prisma.$queryRaw`
      SELECT ip, COUNT(*) as count
      FROM UsageLog
      GROUP BY ip
    `;

    if (Array.isArray(ipStats)) {
      ipStats.forEach((stat: any) => {
        statsCache.ipStats.set(stat.ip, Number(stat.count));
      });
    }

    logger.info('Stats cache initialized from database');
  } catch (error) {
    logger.error('Error initializing stats cache:', error);
  }
};

export const requestLogger = (req: Request, res: Response, next: NextFunction) => {
  runWithRequestLogContext(randomUUID(), () => trackRequest(req, res, next));
};

function trackRequest(req: Request, res: Response, next: NextFunction): void {
  const start = Date.now();
  const forwardedIp = getRequestIp(req);
  const requestIp = isIP(forwardedIp) ? forwardedIp : req.socket.remoteAddress ?? 'unknown';
  const group = requestGroup(req.path);
  logRequestEvent('started', req.method, group);

  // Update in-memory cache for quick access
  statsCache.totalRequests++;

  // Track by IP address
  const ipCount = statsCache.ipStats.get(requestIp) || 0;
  statsCache.ipStats.set(requestIp, ipCount + 1);

  // Use the 'finish' event to capture response completion
  res.on('finish', AsyncLocalStorage.bind(async () => {
    const responseTime = Date.now() - start;
    const path = resolvedRequestEndpoint(req, group);
    const endpoint = `${req.method} ${path}`;
    if (!statsCache.endpointStats.has(endpoint)) {
      statsCache.endpointStats.set(endpoint, { count: 0, successCount: 0, failureCount: 0, avgResponseTime: 0 });
    }
    const endpointStat = statsCache.endpointStats.get(endpoint)!;
    endpointStat.count++;

    if (res.statusCode < 400) {
      endpointStat.successCount++;
    } else {
      endpointStat.failureCount++;
    }

    endpointStat.avgResponseTime =
      (endpointStat.avgResponseTime * (endpointStat.count - 1) + responseTime) / endpointStat.count;

    // Get auth context for logging
    const context = getWorkspaceContext(req);
    const source = context?.source ?? ((req as any).publicVerify ? 'public' : 'unknown');
    logRequestEvent('finished', req.method, path, {
      statusCode: res.statusCode,
      responseTime,
      source,
      workspaceId: context?.workspace.id,
    });

    // Store usage log in database only for API key auth (not dashboard auth)
    // Dashboard requests are internal management calls, not customer-facing API consumption
    try {
      if (context?.source === 'api_key' && (req as any).apiKeyData) {
        await prisma.usageLog.create({
          data: {
            apiKeyId: (req as any).apiKeyData.id,
            endpoint,
            method: req.method,
            statusCode: res.statusCode,
            responseTime,
            ip: requestIp
          }
        });
      }
    } catch (error) {
      logger.error('Error logging API usage:', error);
    }
  }));

  next();
}

// Get usage statistics with cache fallback
export const getUsageStats = async () => {
  try {
    // Try to get fresh data from database
    const totalLogs = await prisma.usageLog.count();

    const endpointStats = await prisma.$queryRaw`
      SELECT 
        CONCAT(method, ' ', endpoint) as endpoint,
        COUNT(*) as count,
        SUM(CASE WHEN statusCode < 400 THEN 1 ELSE 0 END) as successCount,
        SUM(CASE WHEN statusCode >= 400 THEN 1 ELSE 0 END) as failureCount,
        AVG(responseTime) as avgResponseTime
      FROM UsageLog
      GROUP BY method, endpoint
    `;

    const ipStats = await prisma.$queryRaw`
      SELECT ip, COUNT(*) as count
      FROM UsageLog
      GROUP BY ip
    `;

    // Convert raw results to proper format
    const formattedEndpointStats: Record<string, any> = {};
    if (Array.isArray(endpointStats)) {
      endpointStats.forEach((stat: any) => {
        formattedEndpointStats[stat.endpoint] = {
          count: Number(stat.count),
          successCount: Number(stat.successCount),
          failureCount: Number(stat.failureCount),
          avgResponseTime: Number(stat.avgResponseTime)
        };
      });
    }

    const formattedIpStats: Record<string, number> = {};
    if (Array.isArray(ipStats)) {
      ipStats.forEach((stat: any) => {
        formattedIpStats[stat.ip] = Number(stat.count);
      });
    }

    return {
      totalRequests: totalLogs,
      endpointStats: formattedEndpointStats,
      ipStats: formattedIpStats
    };
  } catch (error) {
    logger.error('Error fetching usage stats from database:', error);

    // Fallback to in-memory cache if database query fails
    logger.info('Falling back to in-memory cache for stats');

    // Convert Maps to objects for JSON serialization
    const endpointStatsObj: Record<string, any> = {};
    statsCache.endpointStats.forEach((value, key) => {
      endpointStatsObj[key] = value;
    });

    const ipStatsObj: Record<string, number> = {};
    statsCache.ipStats.forEach((value, key) => {
      ipStatsObj[key] = value;
    });

    return {
      totalRequests: statsCache.totalRequests,
      endpointStats: endpointStatsObj,
      ipStats: ipStatsObj
    };
  }
};
