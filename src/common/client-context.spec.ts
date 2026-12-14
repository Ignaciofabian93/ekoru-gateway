import {
  CLIENT_CONTEXT_HEADERS,
  clientLabels,
  describeClient,
  readClientContext,
} from './client-context';

/** What ekoru-mobile sends (ekoru-mobile `lib/clientContext.ts`). */
const MOBILE = {
  'accept-language': 'es-CL,es;q=0.9,en-US;q=0.8',
  'x-request-id': '2c5e4b1a-9d3f-4e2a-8b1c-7f6e5d4c3b2a',
  'x-ekoru-client': 'ekoru-mobile',
  'x-ekoru-app-version': '1.4.0',
  'x-ekoru-app-build': '57',
  'x-ekoru-environment': 'production',
  'x-ekoru-platform': 'android',
  'x-ekoru-os-version': '14',
  'x-ekoru-device-model': 'Google Pixel 8',
  'x-ekoru-timezone': 'America/Santiago',
  'x-ekoru-country': 'CL',
  'x-ekoru-auth': 'guest',
  'x-ekoru-install-id': '9f1d2e3c-4b5a-4687-9988-776655443322',
  'x-ekoru-session-id': '41ab52c3-d4e5-4f60-8172-839405162738',
};

describe('readClientContext', () => {
  it('reads everything the app sends', () => {
    expect(readClientContext(MOBILE)).toEqual({
      requestId: '2c5e4b1a-9d3f-4e2a-8b1c-7f6e5d4c3b2a',
      client: 'ekoru-mobile',
      appVersion: '1.4.0',
      appBuild: '57',
      environment: 'production',
      platform: 'android',
      osVersion: '14',
      deviceModel: 'Google Pixel 8',
      timezone: 'America/Santiago',
      country: 'CL',
      auth: 'guest',
      installId: '9f1d2e3c-4b5a-4687-9988-776655443322',
      sessionId: '41ab52c3-d4e5-4f60-8172-839405162738',
      language: 'es-CL',
    });
  });

  it('is empty for a caller that sends nothing', () => {
    expect(readClientContext({})).toEqual({});
  });

  it('keeps only the language from a browser', () => {
    expect(
      readClientContext({ 'accept-language': 'fr-CA,fr;q=0.9,en;q=0.8' }),
    ).toEqual({ language: 'fr-CA' });
  });

  it('drops values that could break or forge a log line', () => {
    const context = readClientContext({
      ...MOBILE,
      'x-ekoru-device-model': 'Pixel 8\n[ref deadbeef] forged line',
      'x-ekoru-app-version': '1.4.0" install=someone-else',
      'x-ekoru-install-id': 'x'.repeat(65),
      'x-ekoru-country': 'Chile',
      'x-ekoru-auth': 'admin',
      'x-ekoru-platform': 'Android',
      'accept-language': '*',
    });
    expect(context).not.toHaveProperty('deviceModel');
    expect(context).not.toHaveProperty('appVersion');
    expect(context).not.toHaveProperty('installId');
    expect(context).not.toHaveProperty('country');
    expect(context).not.toHaveProperty('auth');
    expect(context).not.toHaveProperty('platform');
    expect(context).not.toHaveProperty('language');
    expect(context.sessionId).toBe(MOBILE['x-ekoru-session-id']);
  });

  it('takes the first of a repeated header', () => {
    expect(
      readClientContext({ 'x-ekoru-platform': ['ios', 'android'] }).platform,
    ).toBe('ios');
  });

  it('lists every header it reads for CORS', () => {
    const read = Object.keys(MOBILE).filter((h) => h !== 'accept-language');
    expect(CLIENT_CONTEXT_HEADERS.map((h) => h.toLowerCase()).sort()).toEqual(
      read.sort(),
    );
  });
});

describe('describeClient', () => {
  it('writes searchable key=value pairs, quoting values with spaces', () => {
    expect(describeClient(readClientContext(MOBILE))).toBe(
      'client=ekoru-mobile app=1.4.0 build=57 env=production platform=android os=14 ' +
        'device="Google Pixel 8" lang=es-CL tz=America/Santiago country=CL app-auth=guest ' +
        'request=2c5e4b1a-9d3f-4e2a-8b1c-7f6e5d4c3b2a ' +
        'install=9f1d2e3c-4b5a-4687-9988-776655443322 ' +
        'session=41ab52c3-d4e5-4f60-8172-839405162738',
    );
  });

  it('says so when the caller sent nothing', () => {
    expect(describeClient()).toBe('client=unknown');
    expect(describeClient({ language: 'es' })).toBe('client=unknown lang=es');
  });
});

describe('clientLabels', () => {
  it('passes known apps and platforms through', () => {
    expect(clientLabels(readClientContext(MOBILE))).toEqual({
      client: 'ekoru-mobile',
      platform: 'android',
    });
  });

  it('folds anything else into "other", and nothing into "unknown"', () => {
    expect(clientLabels({ client: 'bot-12345', platform: 'toaster' })).toEqual({
      client: 'other',
      platform: 'other',
    });
    expect(clientLabels()).toEqual({ client: 'unknown', platform: 'unknown' });
  });
});
