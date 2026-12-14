import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ConfigService } from '@nestjs/config';
import { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import type { IncomingMessage } from 'http';
import { CLIENT_CONTEXT_HEADERS } from './common/client-context';
import { clientContextMiddleware } from './middleware/client-context';
import { metricsGuard } from './middleware/metrics-guard';

/** Largest JSON or form body the gateway parses. */
const BODY_LIMIT = '1mb';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const configService = app.get(ConfigService);

  const environment = configService.get<string>('ENVIRONMENT', 'development');
  const port = configService.get<number>('PORT', 4000);

  // The gateway sits behind exactly one reverse proxy (nginx), so trust its
  // X-Forwarded-For hop. Without this `req.ip` is nginx's address, every
  // visitor shares one rate-limit bucket, and the client IP forwarded to the
  // subgraphs (x-client-ip) is meaningless.
  app.set('trust proxy', 1);

  // Metrics stay on the docker network: through nginx they are a 404 (GW-1).
  app.use('/metrics', metricsGuard(configService.get<string>('METRICS_TOKEN')));

  // Security headers with Helmet
  app.use(
    helmet({
      contentSecurityPolicy:
        environment === 'production'
          ? {
              directives: {
                defaultSrc: ["'self'"],
                styleSrc: ["'self'", "'unsafe-inline'"],
                scriptSrc: ["'self'"],
                imgSrc: ["'self'", 'data:', 'https:'],
              },
            }
          : false, // Disable CSP in development for GraphQL playground
      crossOriginEmbedderPolicy: false, // Allow GraphQL playground to load
    }),
  );

  // CORS configuration based on environment.
  //
  // Development uses `true` to reflect any origin back, which is fine locally.
  //
  // Staging previously listed `'*'` alongside the real origin, which — with
  // `credentials: true` — let any site on the internet make credentialed
  // cross-origin calls against an environment that shares its auth model with
  // production. Native clients are unaffected by removing it: CORS is a browser
  // mechanism, and React Native sends no Origin header to enforce against.
  const origin =
    environment === 'development'
      ? true
      : environment === 'staging'
        ? ['https://staging-app.ekoru.cl', 'https://staging-admin.ekoru.cl']
        : ['https://app.ekoru.cl', 'https://admin.ekoru.cl'];

  app.enableCors({
    origin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    // Plus what an app says about itself (common/client-context), so the web
    // can send it too: a browser refuses any header not listed here.
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Cookie',
      ...CLIENT_CONTEXT_HEADERS,
    ],
  });

  // Cookie parser middleware
  app.use(cookieParser());

  // What the app says about itself, on `req.clientContext` for every route,
  // and 5xx answers logged with it.
  app.use(clientContextMiddleware());

  // Bodies up to 1 MB, like every subgraph (GW-6). It was 20 MB, parsed on
  // every route before any check, so a few large posts at once could use up
  // the container's memory. Photos don't come through here: they are multipart
  // and multer takes them, 10 MB each.
  //
  // `verify` runs before the JSON is parsed and is the only place the exact
  // bytes are still available. Provider webhook signatures are HMACs over
  // those bytes, so re-serializing the parsed object would change key order and
  // whitespace and never match. Stashed on the request and forwarded to the
  // transactions subgraph, which owns the verification.
  app.useBodyParser('json', {
    limit: BODY_LIMIT,
    verify: (
      req: IncomingMessage & { rawBody?: string },
      _res,
      buf: Buffer,
    ) => {
      if (buf?.length) req.rawBody = buf.toString('utf8');
    },
  });
  app.useBodyParser('urlencoded', { limit: BODY_LIMIT, extended: true });

  // On `docker stop`, finish the requests and jobs in progress, then exit.
  app.enableShutdownHooks(['SIGTERM', 'SIGINT']);

  await app.listen(port);

  console.log(`Gateway running on port: ${port}`);
  console.log(`Environment: ${environment}`);
}
bootstrap().catch((error) => {
  console.error('Failed to start application:', error);
  process.exit(1);
});
