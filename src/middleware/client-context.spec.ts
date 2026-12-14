import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { clientContextMiddleware } from './client-context';

function run(path: string, status: number, headers: Record<string, string>) {
  const req = {
    method: 'POST',
    path,
    ip: '203.0.113.7',
    headers,
  } as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    statusCode: status,
  }) as unknown as Response;
  const next = jest.fn();

  clientContextMiddleware()(req, res, next);
  res.emit('finish');
  return { req, next };
}

const MOBILE = {
  'x-ekoru-client': 'ekoru-mobile',
  'x-ekoru-app-version': '1.4.0',
  'x-ekoru-platform': 'ios',
  'x-request-id': '2c5e4b1a-9d3f-4e2a-8b1c-7f6e5d4c3b2a',
};

describe('clientContextMiddleware', () => {
  let error: jest.SpyInstance;

  beforeEach(() => {
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  it('puts what the app sent on the request and lets it through', () => {
    const { req, next } = run('/session/refresh', 201, MOBILE);
    expect(req.clientContext).toMatchObject({
      client: 'ekoru-mobile',
      appVersion: '1.4.0',
      platform: 'ios',
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('logs a 5xx with the app and its request id', () => {
    run('/images/profile', 502, MOBILE);
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(
        /^POST \/images\/profile answered 502 in \d+ ms \| ip 203\.0\.113\.7 \| client=ekoru-mobile app=1\.4\.0 platform=ios request=2c5e4b1a-/,
      ),
    );
  });

  it('leaves client errors and the health checks out of the log', () => {
    run('/session/auth', 401, MOBILE);
    run('/health/ready', 503, {});
    expect(error).not.toHaveBeenCalled();
  });
});
