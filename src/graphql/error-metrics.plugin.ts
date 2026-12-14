import type { ApolloServerPlugin, BaseContext } from '@apollo/server';
import { Counter, register } from 'prom-client';
import { type ClientContext, clientLabels } from '../common/client-context';

const REQUESTS = 'ekoru_graphql_requests_total';
const ERRORS = 'ekoru_graphql_errors_total';

interface MetricsContext extends BaseContext {
  client?: ClientContext;
}

/**
 * Counts GraphQL requests and the errors they return, by error code (INF-5).
 * A GraphQL failure answers HTTP 200, so an HTTP 5xx rate would never see a
 * subgraph that is down; these counters do. The codes are a small fixed set
 * (BAD_REQUEST, UNAUTHENTICATED, INTERNAL_SERVER_ERROR,
 * DOWNSTREAM_SERVICE_ERROR…), so the label stays cheap.
 *
 * Both also count by the app (`client`: ekoru-mobile, other, unknown) and its
 * `platform` (ios, android, web, other, unknown), so a failure confined to one
 * app or phone shows. Only listed values become labels (`clientLabels`); the
 * app version stays in the logs, as any client could send a new one each time.
 */
export function graphqlMetricsPlugin(): ApolloServerPlugin<MetricsContext> {
  // A second module instance (watch-mode reloads) would otherwise throw on the duplicate name.
  register.removeSingleMetric(REQUESTS);
  register.removeSingleMetric(ERRORS);
  const requests = new Counter({
    name: REQUESTS,
    help: 'GraphQL requests answered by the gateway, by outcome, app and platform',
    labelNames: ['outcome', 'client', 'platform'] as const,
  });
  const errors = new Counter({
    name: ERRORS,
    help: 'GraphQL errors returned by the gateway, by error code, app and platform',
    labelNames: ['code', 'client', 'platform'] as const,
  });

  return {
    requestDidStart({ contextValue }) {
      const labels = clientLabels(contextValue.client);
      return Promise.resolve({
        didEncounterErrors({ errors: list }) {
          for (const error of list) {
            const code = error.extensions?.code;
            errors.inc({
              ...labels,
              code: typeof code === 'string' ? code : 'UNKNOWN',
            });
          }
          return Promise.resolve();
        },
        willSendResponse({ errors: list }) {
          requests.inc({ ...labels, outcome: list?.length ? 'error' : 'ok' });
          return Promise.resolve();
        },
      });
    },
  };
}
