import { Logger } from '@nestjs/common';
import { GraphQLError } from 'graphql';
import { sign } from 'jsonwebtoken';
import { checkAccessToken, describeAccessToken } from '../auth/access-token';
import { readClientContext } from '../common/client-context';
import { graphqlErrorReportingPlugin } from './error-reporting.plugin';

const SECRET = 'test-secret';

/** Runs the plugin's hooks the way Apollo Server does, without a server. */
async function run(errors: GraphQLError[], context: Record<string, unknown>) {
  const plugin = graphqlErrorReportingPlugin();
  const hooks = (await plugin.requestDidStart!({} as never))!;
  await hooks.didEncounterErrors!({
    errors,
    operationName: 'UnreadNotificationCount',
    request: {},
    contextValue: context,
  } as never);
  const body = {
    kind: 'single' as const,
    singleResult: { errors: errors.map((e) => e.toJSON()) },
  };
  await hooks.willSendResponse!({
    response: { body },
    contextValue: context,
  } as never);
  return body.singleResult.errors;
}

describe('checkAccessToken', () => {
  it('names the seller and the expiry of an expired token', () => {
    const token = sign(
      { sellerId: 'seller-1', exp: Math.floor(Date.now() / 1000) - 11 },
      SECRET,
    );
    const check = checkAccessToken(token, SECRET, false);
    expect(check).toMatchObject({
      status: 'expired',
      subject: 'seller seller-1',
    });
    expect(describeAccessToken(check)).toMatch(
      /^access token of seller seller-1 expired at .+ \(1[12] s before this request\)$/,
    );
  });

  it('reports a token signed with another secret', () => {
    const token = sign({ sellerId: 'seller-1' }, 'other-secret');
    expect(describeAccessToken(checkAccessToken(token, SECRET, false))).toBe(
      'access token of seller seller-1 rejected: invalid signature',
    );
  });

  it('tells an expired access cookie from a visitor who never signed in', () => {
    expect(describeAccessToken(checkAccessToken('', SECRET, true))).toMatch(
      /access cookie expired/,
    );
    expect(describeAccessToken(checkAccessToken('', SECRET, false))).toMatch(
      /not signed in/,
    );
  });
});

describe('graphqlErrorReportingPlugin', () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  it('logs why a session was refused and passes the message through', async () => {
    const refused = new GraphQLError('Debe iniciar sesión', {
      path: ['unreadNotificationCount'],
      extensions: { code: 'UNAUTHORIZED', serviceName: 'users' },
    });
    const sent = await run([refused], {
      auth: checkAccessToken('', SECRET, true),
      clientIp: '203.0.113.7',
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /UNAUTHORIZED in UnreadNotificationCount at unreadNotificationCount from users: "Debe iniciar sesión" \| no access token, but a refresh cookie.* \| ip 203\.0\.113\.7 \| client=unknown$/,
      ),
    );
    expect(sent).toEqual([
      expect.objectContaining({
        message: 'Debe iniciar sesión',
        extensions: { code: 'UNAUTHORIZED' },
      }),
    ]);
  });

  it('names the app, the phone and its ids, to find the line from a report', async () => {
    const refused = new GraphQLError('Debe iniciar sesión', {
      extensions: { code: 'UNAUTHORIZED' },
    });
    await run([refused], {
      client: readClientContext({
        'x-ekoru-client': 'ekoru-mobile',
        'x-ekoru-app-version': '1.4.0',
        'x-ekoru-app-build': '57',
        'x-ekoru-platform': 'ios',
        'x-ekoru-device-model': 'Apple iPhone 15 Pro',
        'x-ekoru-auth': 'authenticated',
        'x-request-id': '2c5e4b1a-0000-4000-8000-000000000001',
        'x-ekoru-session-id': '41ab0000-0000-4000-8000-000000000002',
      }),
    });

    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        / \| client=ekoru-mobile app=1\.4\.0 build=57 platform=ios device="Apple iPhone 15 Pro" app-auth=authenticated request=2c5e4b1a-\S+ session=41ab0000-\S+$/,
      ),
    );
  });

  it('sends a generic message for an internal error and logs the original', async () => {
    const internal = new GraphQLError(
      'request to http://ekoru-users:4001/graphql failed, reason: connect ECONNREFUSED',
      { extensions: { code: 'INTERNAL_SERVER_ERROR', stacktrace: ['at …'] } },
    );
    const [sent] = await run([internal], {});

    const ref = (sent.extensions as { ref: string }).ref;
    expect(ref).toMatch(/^[0-9a-f]{8}$/);
    expect(sent).toEqual({
      message: `Ocurrió un error inesperado. Intenta de nuevo en unos minutos. (ref ${ref})`,
      extensions: { code: 'INTERNAL_SERVER_ERROR', ref },
    });
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(`[ref ${ref}] INTERNAL_SERVER_ERROR`),
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('connect ECONNREFUSED'),
    );
  });
});
