import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';

/**
 * Two-step sign-in for sellers who turned it on (WEB-20): the pieces that need
 * no database. `TwoFactorService` stores and checks challenges with them.
 */

/** How long an emailed code works. Shown to the reader of the email. */
export const CODE_TTL_MINUTES = 10;

/** Wait between two emails for one challenge. */
export const RESEND_COOLDOWN_SECONDS = 60;

/** Emails one challenge may send, the first included. */
export const MAX_CODE_SENDS = 5;

/**
 * Wrong answers one challenge takes before it is thrown away. Each one also
 * counts toward the seller's 8-attempt lock, so a password that leaked still
 * buys only 8 guesses at a 6-digit code every 15 minutes.
 */
export const MAX_CHALLENGE_ATTEMPTS = 5;

/** Trusted phones kept per seller; enrolling one more drops the least used. */
export const MAX_TRUSTED_DEVICES = 5;

export type TwoFactorMethod = 'EMAIL' | 'BIOMETRIC';

/** What a client gets back instead of a session when a second step is due. */
export interface TwoFactorChallengeResponse {
  twoFactorRequired: true;
  challengeToken: string;
  /** BIOMETRIC first when this phone is enrolled; EMAIL is always offered. */
  methods: TwoFactorMethod[];
  /** False when the phone may confirm with biometrics and no email went out yet. */
  codeSent: boolean;
  expiresInSeconds: number;
  resendAfterSeconds: number;
  message: string;
}

/** What the caller sent to pass a challenge. */
export type TwoFactorAnswer =
  | { kind: 'code'; code: string }
  | { kind: 'device'; deviceId: string; deviceSecret: string };

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 256 random bits, URL-safe: challenge tokens and device secrets. */
export function randomSecret(): string {
  return randomBytes(32).toString('base64url');
}

/** Six digits, leading zeros kept. */
export function generateCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/**
 * The stored form of a code. Salting it with the challenge token means the
 * table alone can't confirm a guess: whoever reads it lacks the token, which
 * only the signing-in client holds.
 */
export function hashCode(challengeToken: string, code: string): string {
  return sha256(`${challengeToken}:${code}`);
}

/** Equal hex digests, compared in constant time. */
export function sameDigest(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Spaces and dashes people paste or type between the digits are dropped. */
export function normalizeCode(value: string): string | null {
  const digits = value.replace(/[\s-]/g, '');
  return /^\d{6}$/.test(digits) ? digits : null;
}

const MAX_TOKEN_LENGTH = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shortText(value: unknown): string | null {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TOKEN_LENGTH
    ? value
    : null;
}

/** A device id as the gateway issues them (a UUID), or null. */
export function readDeviceId(value: unknown): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}

/**
 * The challenge token and the answer of a `/session/auth/verify` body, or null
 * when the body holds neither a 6-digit code nor a device id and secret.
 */
export function readVerifyBody(
  body: unknown,
): { challengeToken: string; answer: TwoFactorAnswer } | null {
  if (typeof body !== 'object' || body === null) return null;
  const fields = body as Record<string, unknown>;
  const challengeToken = shortText(fields.challengeToken);
  if (!challengeToken) return null;

  if (typeof fields.code === 'string') {
    const code = normalizeCode(fields.code);
    return code ? { challengeToken, answer: { kind: 'code', code } } : null;
  }

  const deviceId = readDeviceId(fields.deviceId);
  const deviceSecret = shortText(fields.deviceSecret);
  if (deviceId && deviceSecret) {
    return {
      challengeToken,
      answer: { kind: 'device', deviceId, deviceSecret },
    };
  }
  return null;
}

/** The challenge token of a `/session/auth/resend` body, or null. */
export function readChallengeToken(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  return shortText((body as Record<string, unknown>).challengeToken);
}

/**
 * The language the code email is written in: the first of es/en/fr the
 * browser or phone asks for. The gateway's own messages only cover ES and EN,
 * but ekoru-users writes email in French too. Undefined lets users fall back
 * to the seller's content language.
 */
export function mailLocale(
  acceptLanguage: string | undefined,
): 'es' | 'en' | 'fr' | undefined {
  if (!acceptLanguage) return undefined;
  for (const part of acceptLanguage.split(',')) {
    const tag = part.trim().split(';')[0].split('-')[0].toLowerCase();
    if (tag === 'es' || tag === 'en' || tag === 'fr') return tag;
  }
  return undefined;
}
