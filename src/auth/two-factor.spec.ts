import {
  BadRequestException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { hash } from 'bcrypt';
import { AuthService, type SellerSession } from './auth.service';
import { TwoFactorService } from './two-factor.service';
import { I18nService } from '../common/i18n';
import type { PrismaService } from '../prisma/prisma.service';
import type { TokenRepository } from './token.repository';
import type { NotificationsClient } from '../mail/notifications.client';
import {
  hashCode,
  mailLocale,
  normalizeCode,
  readVerifyBody,
  sha256,
  type TwoFactorChallengeResponse,
} from './two-factor';

/**
 * Two-step seller sign-in (WEB-20), run through the real AuthService and
 * TwoFactorService over an in-memory copy of the four tables they touch.
 */

type Row = Record<string, any>;

const DEVICE_ID = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';

function applyData(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && 'increment' in value) {
      row[key] = (row[key] as number) + (value.increment as number);
    } else {
      row[key] = value;
    }
  }
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('lt' in cond) return row[key] < cond.lt;
      if ('in' in cond) return (cond.in as unknown[]).includes(row[key]);
      if ('not' in cond) return row[key] !== cond.not;
    }
    return row[key] === cond;
  });
}

function fakeTable() {
  const rows: Row[] = [];
  let nextId = 0;
  return {
    rows,
    create: jest.fn(({ data }: { data: Row }) => {
      const row = {
        id:
          data.id ??
          `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`,
        attempts: 0,
        sends: 0,
        codeHash: null,
        lastSentAt: null,
        createdAt: new Date(),
        ...data,
      };
      rows.push(row);
      return Promise.resolve({ ...row });
    }),
    // Copies, as Prisma returns: a later update must not reach a row read before it.
    findUnique: jest.fn(({ where }: { where: Row }) => {
      const row = rows.find((r) => matches(r, where));
      return Promise.resolve(row ? { ...row } : null);
    }),
    findFirst: jest.fn(({ where }: { where: Row }) => {
      const row = rows.find((r) => matches(r, where));
      return Promise.resolve(row ? { ...row } : null);
    }),
    findMany: jest.fn(({ where, skip = 0 }: { where: Row; skip?: number }) =>
      Promise.resolve(
        rows
          .filter((r) => matches(r, where))
          .sort(
            (a, b) =>
              (b.lastUsedAt?.getTime() ?? 0) - (a.lastUsedAt?.getTime() ?? 0),
          )
          .slice(skip),
      ),
    ),
    update: jest.fn(({ where, data }: { where: Row; data: Row }) => {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error('no row');
      applyData(row, data);
      return Promise.resolve({ ...row });
    }),
    updateMany: jest.fn(({ where, data }: { where: Row; data: Row }) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((row) => applyData(row, data));
      return Promise.resolve({ count: hit.length });
    }),
    deleteMany: jest.fn(({ where }: { where: Row }) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (matches(rows[i], where)) rows.splice(i, 1);
      }
      return Promise.resolve({ count: before - rows.length });
    }),
  };
}

describe('Two-step seller sign-in (WEB-20)', () => {
  let seller: Row;
  let preferences: Row;
  let challenges: ReturnType<typeof fakeTable>;
  let devices: ReturnType<typeof fakeTable>;
  let sendLoginCode: jest.Mock;
  let sendLoginAlert: jest.Mock;
  let jwt: JwtService;
  let auth: AuthService;
  let res: Response;
  let passwordHash: string;

  /** The last code the fake users subgraph was asked to email. */
  const lastCode = (): string =>
    (sendLoginCode.mock.calls.at(-1) as [string, { code: string }])[1].code;

  const signIn = (context: Row = { twoFactorCapable: true }) =>
    auth.login(
      'ana@example.com',
      'right-password',
      res,
      'ES',
      {},
      context,
    ) as Promise<SellerSession & TwoFactorChallengeResponse>;

  beforeAll(async () => {
    passwordHash = await hash('right-password', 4);
  });

  beforeEach(() => {
    seller = {
      id: 'seller-1',
      email: 'ana@example.com',
      password: passwordHash,
      loginAttempts: 0,
      lockedUntil: null,
      businessProfile: null,
    };
    preferences = { enableTwoFactorAuth: true };
    challenges = fakeTable();
    devices = fakeTable();
    sendLoginCode = jest.fn().mockResolvedValue(true);
    sendLoginAlert = jest.fn().mockResolvedValue(true);

    const prisma = {
      seller: {
        findUnique: jest.fn(({ where }: { where: Row }) =>
          Promise.resolve(
            where.email === seller.email || where.id === seller.id
              ? { ...seller, sellerPreferences: preferences }
              : null,
          ),
        ),
        update: jest.fn(({ data }: { data: Row }) => {
          applyData(seller, data);
          return Promise.resolve(seller);
        }),
      },
      bannedSeller: { findFirst: jest.fn().mockResolvedValue(null) },
      sellerPreferences: {
        findUnique: jest.fn(() => Promise.resolve(preferences)),
      },
      loginChallenge: challenges,
      trustedDevice: devices,
    } as unknown as PrismaService;

    const config = {
      get: jest.fn((_key: string, fallback?: string) => fallback),
      getOrThrow: jest.fn(() => 'refresh-secret'),
    } as unknown as ConfigService;
    const tokens = {
      save: jest.fn().mockResolvedValue(undefined),
    } as unknown as TokenRepository;
    const notifications = {
      sendLoginCode,
      sendLoginAlert,
    } as unknown as NotificationsClient;
    const i18n = new I18nService();
    jwt = new JwtService({ secret: 'access-secret' });

    auth = new AuthService(
      prisma,
      jwt,
      config,
      i18n,
      tokens,
      notifications,
      new TwoFactorService(prisma, notifications, i18n),
    );
    res = { cookie: jest.fn() } as unknown as Response;
  });

  it('asks for an emailed code instead of signing in, and sets no cookie', async () => {
    const result = await signIn({ twoFactorCapable: true, locale: 'fr' });

    expect(result).toEqual(
      expect.objectContaining({
        twoFactorRequired: true,
        methods: ['EMAIL'],
        codeSent: true,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      }),
    );
    expect(result).not.toHaveProperty('token');
    expect(res.cookie).not.toHaveBeenCalled();
    expect(sendLoginAlert).not.toHaveBeenCalled();
    expect(sendLoginCode).toHaveBeenCalledWith('seller-1', {
      code: expect.stringMatching(/^\d{6}$/),
      locale: 'fr',
    });
  });

  it('stores neither the challenge token nor the code in the clear', async () => {
    const { challengeToken } = await signIn();
    const [row] = challenges.rows;

    expect(row.tokenHash).toBe(sha256(challengeToken));
    expect(row.codeHash).toBe(hashCode(challengeToken, lastCode()));
    expect(JSON.stringify(row)).not.toContain(lastCode());
  });

  it('signs in with the right code, once', async () => {
    const { challengeToken } = await signIn();

    const session = await auth.verifyTwoFactor({
      challengeToken,
      answer: { kind: 'code', code: lastCode() },
      res,
      language: 'ES',
    });

    expect(jwt.verify<{ sellerId: string }>(session.token).sellerId).toBe(
      'seller-1',
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'token',
      session.token,
      expect.any(Object),
    );
    expect(sendLoginAlert).toHaveBeenCalledTimes(1);
    expect(challenges.rows).toHaveLength(0);

    await expect(
      auth.verifyTwoFactor({
        challengeToken,
        answer: { kind: 'code', code: lastCode() },
        res,
        language: 'ES',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('counts a wrong code toward the seller lock and keeps the challenge', async () => {
    const { challengeToken } = await signIn();
    const wrong = lastCode() === '000000' ? '111111' : '000000';

    await expect(
      auth.verifyTwoFactor({
        challengeToken,
        answer: { kind: 'code', code: wrong },
        res,
        language: 'ES',
      }),
    ).rejects.toThrow('El código no es correcto.');

    expect(seller.loginAttempts).toBe(1);
    expect(challenges.rows[0].attempts).toBe(1);
    expect(res.cookie).not.toHaveBeenCalled();
  });

  it('throws the challenge away after 5 wrong codes', async () => {
    const { challengeToken } = await signIn();
    const right = lastCode();
    const wrong = right === '000000' ? '111111' : '000000';
    const attempt = (code: string) =>
      auth.verifyTwoFactor({
        challengeToken,
        answer: { kind: 'code', code },
        res,
        language: 'ES',
      });

    for (let i = 0; i < 4; i++) {
      await expect(attempt(wrong)).rejects.toThrow('El código no es correcto.');
    }
    await expect(attempt(wrong)).rejects.toThrow('Inicia sesión de nuevo');
    await expect(attempt(right)).rejects.toThrow('Inicia sesión de nuevo');
    expect(challenges.rows).toHaveLength(0);
  });

  it('does not reset the failure count on a right password, and locks on the 8th wrong code', async () => {
    seller.loginAttempts = 7;
    const { challengeToken } = await signIn();
    expect(seller.loginAttempts).toBe(7);

    const wrong = lastCode() === '000000' ? '111111' : '000000';
    await expect(
      auth.verifyTwoFactor({
        challengeToken,
        answer: { kind: 'code', code: wrong },
        res,
        language: 'ES',
      }),
    ).rejects.toThrow(BadRequestException);
    expect(seller.lockedUntil).toBeInstanceOf(Date);

    // Locked: not even the right code is tried.
    await expect(
      auth.verifyTwoFactor({
        challengeToken,
        answer: { kind: 'code', code: lastCode() },
        res,
        language: 'ES',
      }),
    ).rejects.toThrow('La cuenta está bloqueada');
  });

  it('marks a gone challenge so clients go back to the password step', async () => {
    const error = await auth
      .verifyTwoFactor({
        challengeToken: 'never-issued',
        answer: { kind: 'code', code: '123456' },
        res,
        language: 'ES',
      })
      .catch((e: BadRequestException) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      code: 'TWO_FACTOR_EXPIRED',
      message:
        'El código caducó o se intentó demasiadas veces. Inicia sesión de nuevo.',
    });
  });

  it('clears the failure count once the second step passes', async () => {
    seller.loginAttempts = 3;
    const { challengeToken } = await signIn();
    await auth.verifyTwoFactor({
      challengeToken,
      answer: { kind: 'code', code: lastCode() },
      res,
      language: 'ES',
    });
    expect(seller.loginAttempts).toBe(0);
  });

  it('refuses a client that cannot show the step, with words that say why', async () => {
    await expect(signIn({})).rejects.toThrow('Actualiza la app');
    expect(challenges.rows).toHaveLength(0);
    expect(sendLoginCode).not.toHaveBeenCalled();
  });

  it('skips the step for a request that already holds a session of the same seller', async () => {
    const result = await signIn({
      twoFactorCapable: false,
      sessionSellerId: auth.sellerOfAccessToken(
        jwt.sign({ sellerId: 'seller-1' }),
      ),
    });
    expect(result.token).toEqual(expect.any(String));
    expect(sendLoginCode).not.toHaveBeenCalled();
  });

  it("still asks when the session on the request is someone else's", async () => {
    const result = await signIn({
      twoFactorCapable: true,
      sessionSellerId: auth.sellerOfAccessToken(
        jwt.sign({ sellerId: 'seller-2' }),
      ),
    });
    expect(result.twoFactorRequired).toBe(true);
  });

  it('accepts neither a refresh token nor a forged token as a session', () => {
    const refresh = new JwtService({ secret: 'refresh-secret' }).sign({
      sellerId: 'seller-1',
    });
    expect(auth.sellerOfAccessToken(refresh)).toBeNull();
    expect(auth.sellerOfAccessToken('not-a-jwt')).toBeNull();
    expect(auth.sellerOfAccessToken(undefined)).toBeNull();
  });

  it('signs in as before when two-step verification is off', async () => {
    preferences = { enableTwoFactorAuth: false };
    const result = await signIn({});
    expect(result.token).toEqual(expect.any(String));
  });

  it('answers 503 and keeps no challenge when the email cannot be sent', async () => {
    sendLoginCode.mockResolvedValue(false);
    await expect(signIn()).rejects.toThrow(ServiceUnavailableException);
    expect(challenges.rows).toHaveLength(0);
  });

  describe('resend', () => {
    it('waits out the cooldown, then sends a new code that replaces the old one', async () => {
      const { challengeToken } = await signIn();
      const first = lastCode();

      await expect(
        auth.resendTwoFactorCode({ challengeToken, language: 'ES' }),
      ).rejects.toThrow(/Espera \d+ segundos/);

      challenges.rows[0].lastSentAt = new Date(Date.now() - 61_000);
      await auth.resendTwoFactorCode({ challengeToken, language: 'ES' });
      const second = lastCode();
      expect(sendLoginCode).toHaveBeenCalledTimes(2);

      if (first !== second) {
        await expect(
          auth.verifyTwoFactor({
            challengeToken,
            answer: { kind: 'code', code: first },
            res,
            language: 'ES',
          }),
        ).rejects.toThrow('El código no es correcto.');
      }
      await expect(
        auth.verifyTwoFactor({
          challengeToken,
          answer: { kind: 'code', code: second },
          res,
          language: 'ES',
        }),
      ).resolves.toEqual(
        expect.objectContaining({ token: expect.any(String) }),
      );
    });

    it('stops after 5 emails for one challenge', async () => {
      const { challengeToken } = await signIn();
      challenges.rows[0].sends = 5;
      challenges.rows[0].lastSentAt = new Date(0);
      await expect(
        auth.resendTwoFactorCode({ challengeToken, language: 'ES' }),
      ).rejects.toThrow('Inicia sesión de nuevo');
    });

    it('does not use up a send that failed', async () => {
      const { challengeToken } = await signIn();
      challenges.rows[0].lastSentAt = new Date(Date.now() - 61_000);
      sendLoginCode.mockResolvedValueOnce(false);
      await expect(
        auth.resendTwoFactorCode({ challengeToken, language: 'ES' }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(challenges.rows[0].sends).toBe(1);
    });
  });

  describe('trusted phone', () => {
    const enroll = () => auth.enrollTrustedDevice({ sellerId: 'seller-1' });

    it('offers biometrics first and sends no email to an enrolled phone', async () => {
      const { deviceId } = await enroll();
      const result = await signIn({ twoFactorCapable: true, deviceId });

      expect(result.methods).toEqual(['BIOMETRIC', 'EMAIL']);
      expect(result.codeSent).toBe(false);
      expect(sendLoginCode).not.toHaveBeenCalled();
    });

    it('signs in with the secret the phone was given', async () => {
      const { deviceId, deviceSecret } = await enroll();
      expect(devices.rows[0].secretHash).toBe(sha256(deviceSecret));

      const { challengeToken } = await signIn({
        twoFactorCapable: true,
        deviceId,
      });
      const session = await auth.verifyTwoFactor({
        challengeToken,
        answer: { kind: 'device', deviceId, deviceSecret },
        res,
        language: 'ES',
      });
      expect(session.token).toEqual(expect.any(String));
    });

    it('refuses a wrong secret and counts it', async () => {
      const { deviceId } = await enroll();
      const { challengeToken } = await signIn({
        twoFactorCapable: true,
        deviceId,
      });
      const error = await auth
        .verifyTwoFactor({
          challengeToken,
          answer: { kind: 'device', deviceId, deviceSecret: 'guess' },
          res,
          language: 'ES',
        })
        .catch((e: BadRequestException) => e);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({
          code: 'TWO_FACTOR_DEVICE_REFUSED',
          message: expect.stringContaining(
            'Este teléfono ya no puede confirmar',
          ),
        }),
      );
      expect(seller.loginAttempts).toBe(1);
    });

    it("refuses another seller's phone, and emails a code for an unknown one", async () => {
      const { deviceId, deviceSecret } = await enroll();
      devices.rows[0].sellerId = 'seller-2';

      const result = await signIn({ twoFactorCapable: true, deviceId });
      expect(result.methods).toEqual(['EMAIL']);
      await expect(
        auth.verifyTwoFactor({
          challengeToken: result.challengeToken,
          answer: { kind: 'device', deviceId, deviceSecret },
          res,
          language: 'ES',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('lets a phone that failed biometrics ask for an email code', async () => {
      const { deviceId } = await enroll();
      const { challengeToken } = await signIn({
        twoFactorCapable: true,
        deviceId,
      });
      await auth.resendTwoFactorCode({ challengeToken, language: 'ES' });
      await expect(
        auth.verifyTwoFactor({
          challengeToken,
          answer: { kind: 'code', code: lastCode() },
          res,
          language: 'ES',
        }),
      ).resolves.toEqual(
        expect.objectContaining({ token: expect.any(String) }),
      );
    });

    it('enrolls only while two-step verification is on', async () => {
      preferences = { enableTwoFactorAuth: false };
      await expect(enroll()).rejects.toThrow('Activa la verificación');
    });

    it('keeps at most 5 phones, dropping the least used and never the new one', async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        const { deviceId } = await enroll();
        devices.rows.find((r) => r.id === deviceId)!.lastUsedAt = new Date(
          2026,
          0,
          i + 1,
        );
        ids.push(deviceId);
      }
      const { deviceId: newest } = await enroll();

      const kept = devices.rows.map((r) => r.id as string);
      expect(kept).toHaveLength(5);
      expect(kept).toContain(newest);
      expect(kept).not.toContain(ids[0]);
    });

    it("removes only the seller's own phone", async () => {
      await enroll();
      const id = devices.rows[0].id as string;
      await expect(
        auth.removeTrustedDevice({ sellerId: 'seller-2', deviceId: id }),
      ).resolves.toEqual({ success: false });
      await expect(
        auth.removeTrustedDevice({ sellerId: 'seller-1', deviceId: id }),
      ).resolves.toEqual({ success: true });
      expect(devices.rows).toHaveLength(0);
    });
  });
});

describe('two-factor helpers', () => {
  it('reads codes typed with spaces or dashes, and nothing else', () => {
    expect(normalizeCode('123 456')).toBe('123456');
    expect(normalizeCode('123-456')).toBe('123456');
    expect(normalizeCode('12345')).toBeNull();
    expect(normalizeCode('12345a')).toBeNull();
  });

  it('reads a verify body with a code or with a device', () => {
    expect(readVerifyBody({ challengeToken: 't', code: '000 001' })).toEqual({
      challengeToken: 't',
      answer: { kind: 'code', code: '000001' },
    });
    expect(
      readVerifyBody({
        challengeToken: 't',
        deviceId: DEVICE_ID,
        deviceSecret: 's',
      }),
    ).toEqual({
      challengeToken: 't',
      answer: { kind: 'device', deviceId: DEVICE_ID, deviceSecret: 's' },
    });
    expect(readVerifyBody({ challengeToken: 't' })).toBeNull();
    expect(readVerifyBody({ code: '123456' })).toBeNull();
    expect(
      readVerifyBody({ challengeToken: 'x'.repeat(101), code: '123456' }),
    ).toBeNull();
  });

  it('picks the email language from Accept-Language', () => {
    expect(mailLocale('fr-CA,fr;q=0.9,en;q=0.8')).toBe('fr');
    expect(mailLocale('de-DE,en;q=0.5')).toBe('en');
    expect(mailLocale('de-DE')).toBeUndefined();
    expect(mailLocale(undefined)).toBeUndefined();
  });
});
