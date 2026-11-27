import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { LoginChallenge } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { I18nService } from '../common/i18n';
import type { SupportedLanguage } from '../i18n/messages';
import { NotificationsClient } from '../mail/notifications.client';
import {
  CODE_TTL_MINUTES,
  MAX_CHALLENGE_ATTEMPTS,
  MAX_CODE_SENDS,
  MAX_TRUSTED_DEVICES,
  RESEND_COOLDOWN_SECONDS,
  generateCode,
  hashCode,
  randomSecret,
  sameDigest,
  sha256,
  type TwoFactorAnswer,
  type TwoFactorChallengeResponse,
} from './two-factor';

const CODE_TTL_MS = CODE_TTL_MINUTES * 60 * 1000;
const RESEND_COOLDOWN_MS = RESEND_COOLDOWN_SECONDS * 1000;

/**
 * Challenges and trusted phones for two-step seller sign-in (WEB-20).
 *
 * This class keeps the rows and checks answers. It issues no session and
 * counts nothing on the seller: `AuthService` does both, so a wrong code
 * reaches the same 8-attempt lock as a wrong password.
 */
@Injectable()
export class TwoFactorService {
  private readonly logger = new Logger(TwoFactorService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsClient,
    private readonly i18n: I18nService,
  ) {}

  /**
   * Opens a challenge for a seller whose password was right. When `deviceId`
   * names one of the seller's trusted phones, no email goes out: the app asks
   * for the fingerprint or face first and requests a code only if that fails.
   */
  async start({
    sellerId,
    deviceId,
    locale,
    language,
  }: {
    sellerId: string;
    deviceId?: string | null;
    locale?: string;
    language: SupportedLanguage;
  }): Promise<TwoFactorChallengeResponse> {
    const now = new Date();
    // Nothing else sweeps this table; a sign-in is frequent enough.
    await this.prisma.loginChallenge.deleteMany({
      where: { expiresAt: { lt: now } },
    });

    const device = deviceId
      ? await this.prisma.trustedDevice.findFirst({
          where: { id: deviceId, sellerId },
          select: { id: true },
        })
      : null;

    const challengeToken = randomSecret();
    const expiresAt = new Date(now.getTime() + CODE_TTL_MS);

    if (device) {
      await this.prisma.loginChallenge.create({
        data: { sellerId, tokenHash: sha256(challengeToken), expiresAt },
      });
      return {
        twoFactorRequired: true,
        challengeToken,
        methods: ['BIOMETRIC', 'EMAIL'],
        codeSent: false,
        expiresInSeconds: CODE_TTL_MINUTES * 60,
        resendAfterSeconds: 0,
        message: this.i18n.translate(
          'auth.two_factor_confirm_device',
          language,
        ),
      };
    }

    const code = generateCode();
    const challenge = await this.prisma.loginChallenge.create({
      data: {
        sellerId,
        tokenHash: sha256(challengeToken),
        codeHash: hashCode(challengeToken, code),
        sends: 1,
        lastSentAt: now,
        expiresAt,
      },
      select: { id: true },
    });

    if (!(await this.notifications.sendLoginCode(sellerId, { code, locale }))) {
      // A challenge nobody can answer would only leave the person waiting.
      await this.prisma.loginChallenge.deleteMany({
        where: { id: challenge.id },
      });
      throw new ServiceUnavailableException(
        this.i18n.translate('auth.two_factor_send_failed', language),
      );
    }

    return {
      twoFactorRequired: true,
      challengeToken,
      methods: ['EMAIL'],
      codeSent: true,
      expiresInSeconds: CODE_TTL_MINUTES * 60,
      resendAfterSeconds: RESEND_COOLDOWN_SECONDS,
      message: this.i18n.translate('auth.two_factor_code_sent', language),
    };
  }

  /**
   * Emails a new code for an open challenge; the previous code stops working.
   * Also how a phone that couldn't confirm with biometrics gets its first one.
   */
  async resend({
    challengeToken,
    locale,
    language,
  }: {
    challengeToken: string;
    locale?: string;
    language: SupportedLanguage;
  }) {
    const challenge = await this.find(challengeToken);
    if (!challenge) throw this.expired(language);

    if (challenge.sends >= MAX_CODE_SENDS) {
      await this.prisma.loginChallenge.deleteMany({
        where: { id: challenge.id },
      });
      throw this.expired(language);
    }

    const now = Date.now();
    const waitMs = challenge.lastSentAt
      ? challenge.lastSentAt.getTime() + RESEND_COOLDOWN_MS - now
      : 0;
    if (waitMs > 0) {
      throw new BadRequestException(
        this.i18n.translate('auth.two_factor_resend_wait', language, {
          seconds: String(Math.ceil(waitMs / 1000)),
        }),
      );
    }

    const code = generateCode();
    await this.prisma.loginChallenge.update({
      where: { id: challenge.id },
      data: {
        codeHash: hashCode(challengeToken, code),
        sends: { increment: 1 },
        lastSentAt: new Date(now),
        expiresAt: new Date(now + CODE_TTL_MS),
      },
    });

    if (
      !(await this.notifications.sendLoginCode(challenge.sellerId, {
        code,
        locale,
      }))
    ) {
      // Give the send back, so trying again isn't held up by the cooldown.
      await this.prisma.loginChallenge.updateMany({
        where: { id: challenge.id },
        data: { sends: challenge.sends, lastSentAt: challenge.lastSentAt },
      });
      throw new ServiceUnavailableException(
        this.i18n.translate('auth.two_factor_send_failed', language),
      );
    }

    return {
      codeSent: true,
      expiresInSeconds: CODE_TTL_MINUTES * 60,
      resendAfterSeconds: RESEND_COOLDOWN_SECONDS,
      message: this.i18n.translate('auth.two_factor_code_sent', language),
    };
  }

  /** The open challenge a token belongs to, or null when unknown or expired. */
  async find(challengeToken: string): Promise<LoginChallenge | null> {
    const challenge = await this.prisma.loginChallenge.findUnique({
      where: { tokenHash: sha256(challengeToken) },
    });
    if (!challenge || challenge.expiresAt <= new Date()) return null;
    return challenge;
  }

  /** Whether the code, or the phone's secret, answers the challenge. */
  async answerMatches({
    challenge,
    challengeToken,
    answer,
  }: {
    challenge: LoginChallenge;
    challengeToken: string;
    answer: TwoFactorAnswer;
  }): Promise<boolean> {
    if (answer.kind === 'code') {
      return (
        challenge.codeHash !== null &&
        sameDigest(hashCode(challengeToken, answer.code), challenge.codeHash)
      );
    }
    const device = await this.prisma.trustedDevice.findFirst({
      where: { id: answer.deviceId, sellerId: challenge.sellerId },
      select: { secretHash: true },
    });
    return (
      device !== null &&
      sameDigest(sha256(answer.deviceSecret), device.secretHash)
    );
  }

  /**
   * Counts a wrong answer. Returns true when that was the last one the
   * challenge takes, in which case it is gone and the person signs in again.
   */
  async registerWrongAnswer(challenge: LoginChallenge): Promise<boolean> {
    const { attempts } = await this.prisma.loginChallenge.update({
      where: { id: challenge.id },
      data: { attempts: { increment: 1 } },
      select: { attempts: true },
    });
    if (attempts < MAX_CHALLENGE_ATTEMPTS) return false;
    await this.prisma.loginChallenge.deleteMany({
      where: { id: challenge.id },
    });
    return true;
  }

  /**
   * Uses the challenge up. False when another request already did (two taps
   * on "Verify"), so only one of them gets a session.
   */
  async consume({
    challenge,
    answer,
  }: {
    challenge: LoginChallenge;
    answer: TwoFactorAnswer;
  }): Promise<boolean> {
    const { count } = await this.prisma.loginChallenge.deleteMany({
      where: { id: challenge.id },
    });
    if (count === 0) return false;
    if (answer.kind === 'device') {
      await this.prisma.trustedDevice.updateMany({
        where: { id: answer.deviceId },
        data: { lastUsedAt: new Date() },
      });
    }
    return true;
  }

  /**
   * Trusts the phone a signed-in seller is using. The secret is returned once,
   * for the app to keep behind biometrics; only its hash is stored.
   */
  async enrollDevice({
    sellerId,
    name,
  }: {
    sellerId: string;
    name?: string | null;
  }): Promise<{ deviceId: string; deviceSecret: string }> {
    const deviceSecret = randomSecret();
    const device = await this.prisma.trustedDevice.create({
      data: {
        sellerId,
        secretHash: sha256(deviceSecret),
        name: name?.slice(0, 60) || null,
        lastUsedAt: new Date(),
      },
      select: { id: true },
    });

    // A reinstalled app enrolls again; don't let old installs pile up. The
    // new phone is left out of the count, so a tie can never drop it.
    const surplus = await this.prisma.trustedDevice.findMany({
      where: { sellerId, id: { not: device.id } },
      orderBy: [
        { lastUsedAt: { sort: 'desc', nulls: 'last' } },
        { createdAt: 'desc' },
      ],
      skip: MAX_TRUSTED_DEVICES - 1,
      select: { id: true },
    });
    if (surplus.length > 0) {
      await this.prisma.trustedDevice.deleteMany({
        where: { id: { in: surplus.map((d) => d.id) } },
      });
    }

    this.logger.log(`Seller ${sellerId} trusted phone ${device.id}`);
    return { deviceId: device.id, deviceSecret };
  }

  /** Stops trusting one of the seller's phones. False when it wasn't theirs. */
  async removeDevice({
    sellerId,
    deviceId,
  }: {
    sellerId: string;
    deviceId: string;
  }): Promise<boolean> {
    const { count } = await this.prisma.trustedDevice.deleteMany({
      where: { id: deviceId, sellerId },
    });
    return count > 0;
  }

  /**
   * The challenge is gone (expired, used, or out of tries). The `code` tells
   * the web and the app to go back to the password step; the shape is
   * otherwise Nest's own 400 body.
   */
  expired(language: SupportedLanguage): BadRequestException {
    return new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'TWO_FACTOR_EXPIRED',
      message: this.i18n.translate('auth.two_factor_expired', language),
    });
  }
}
