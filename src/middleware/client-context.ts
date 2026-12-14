import { Logger } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  type ClientContext,
  describeClient,
  readClientContext,
} from '../common/client-context';

declare module 'express-serve-static-core' {
  interface Request {
    /** What the calling app says about itself (common/client-context). */
    clientContext?: ClientContext;
  }
}

/**
 * Reads the app's headers once per request into `req.clientContext`, for
 * every route, and logs a request the gateway answers with a 5xx together
 * with them, so a failed upload or sign-in reported from a phone can be found.
 *
 * GraphQL failures answer 200 and are logged by the error-reporting plugin.
 * The health checks are left out: a probe failing every few seconds during an
 * outage would bury everything else, and the health controller logs why.
 */
export function clientContextMiddleware() {
  const logger = new Logger('HttpErrors');

  return (req: Request, res: Response, next: NextFunction): void => {
    const client = readClientContext(req.headers);
    req.clientContext = client;

    const started = Date.now();
    res.on('finish', () => {
      if (res.statusCode < 500 || req.path.startsWith('/health')) return;
      // The path only: a query string can carry a token.
      logger.error(
        `${req.method} ${req.path} answered ${res.statusCode} in ${Date.now() - started} ms | ip ${req.ip ?? 'unknown ip'} | ${describeClient(client)}`,
      );
    });

    next();
  };
}
