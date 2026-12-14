import { register } from 'prom-client';
import { graphqlMetricsPlugin } from './error-metrics.plugin';

type Hooks = {
  didEncounterErrors(ctx: unknown): Promise<void>;
  willSendResponse(ctx: unknown): Promise<void>;
};

async function value(name: string, labels: Record<string, string>) {
  const metric = await register.getSingleMetric(name)?.get();
  return metric?.values.find((v) =>
    Object.entries(labels).every(([k, l]) => v.labels[k] === l),
  )?.value;
}

function starter() {
  const plugin = graphqlMetricsPlugin();
  return plugin.requestDidStart as unknown as (ctx: {
    contextValue: Record<string, unknown>;
  }) => Promise<Hooks>;
}

describe('graphqlMetricsPlugin (INF-5)', () => {
  it('counts requests by outcome and errors by code', async () => {
    const start = starter();

    const failed = await start({ contextValue: {} });
    await failed.didEncounterErrors({
      errors: [
        { extensions: { code: 'DOWNSTREAM_SERVICE_ERROR' } },
        { extensions: {} },
      ],
    });
    await failed.willSendResponse({ errors: [{}] });
    const ok = await start({ contextValue: {} });
    await ok.willSendResponse({ errors: undefined });

    expect(
      await value('ekoru_graphql_errors_total', {
        code: 'DOWNSTREAM_SERVICE_ERROR',
      }),
    ).toBe(1);
    expect(await value('ekoru_graphql_errors_total', { code: 'UNKNOWN' })).toBe(
      1,
    );
    expect(
      await value('ekoru_graphql_requests_total', { outcome: 'error' }),
    ).toBe(1);
    expect(await value('ekoru_graphql_requests_total', { outcome: 'ok' })).toBe(
      1,
    );
  });

  it('counts by app and platform, with only known values as labels', async () => {
    const start = starter();

    const android = await start({
      contextValue: { client: { client: 'ekoru-mobile', platform: 'android' } },
    });
    await android.didEncounterErrors({
      errors: [{ extensions: { code: 'INTERNAL_SERVER_ERROR' } }],
    });
    await android.willSendResponse({ errors: [{}] });
    const madeUp = await start({
      contextValue: { client: { client: 'my-bot-1234', platform: 'toaster' } },
    });
    await madeUp.willSendResponse({ errors: undefined });
    const web = await start({ contextValue: {} });
    await web.willSendResponse({ errors: undefined });

    expect(
      await value('ekoru_graphql_errors_total', {
        code: 'INTERNAL_SERVER_ERROR',
        client: 'ekoru-mobile',
        platform: 'android',
      }),
    ).toBe(1);
    expect(
      await value('ekoru_graphql_requests_total', {
        outcome: 'error',
        client: 'ekoru-mobile',
        platform: 'android',
      }),
    ).toBe(1);
    expect(
      await value('ekoru_graphql_requests_total', {
        client: 'other',
        platform: 'other',
      }),
    ).toBe(1);
    expect(
      await value('ekoru_graphql_requests_total', {
        client: 'unknown',
        platform: 'unknown',
      }),
    ).toBe(1);
  });
});
