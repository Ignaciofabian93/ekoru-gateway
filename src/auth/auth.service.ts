import {
  Injectable,
  Logger,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { JsonWebTokenError, TokenExpiredError } from 'jsonwebtoken';
import { ConfigService } from '@nestjs/config';
import { compare } from 'bcrypt';
import { randomUUID } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { Response } from 'express';
import { I18nService } from '../common/i18n';
import { DEFAULT_LANGUAGE, type SupportedLanguage } from '../i18n/messages';
import { TokenRepository } from './token.repository';
import { tokenSubject } from './access-token';
import {
  businessPanelRefusal,
  PANEL_REFUSAL_MESSAGE,
} from './business-panel-access';
import {
  NotificationsClient,
  type LoginAlertDetails,
} from '../mail/notifications.client';
import { TwoFactorService } from './two-factor.service';
import type { TwoFactorAnswer, TwoFactorChallengeResponse } from './two-factor';

/** What the sign-in request says beyond the email and password (WEB-20). */
export interface SignInContext {
  /** The client can show a second step: it sent `twoFactor: true`. */
  twoFactorCapable?: boolean;
  /** A phone the seller trusted, sent by the app that enrolled it. */
  deviceId?: string | null;
  /** Language for the code email (es, en or fr). */
  locale?: string;
  /** The seller a valid access token on the request belongs to, if any. */
  sessionSellerId?: string | null;
}

export interface SellerSession {
  token: string;
  refreshToken: string;
  message: string;
}

const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Failed attempts tolerated before a seller account is temporarily locked. */
const MAX_LOGIN_ATTEMPTS = 8;

/**
 * How long the lock lasts. Long enough to make online guessing pointless, short
 * enough that a legitimate owner who fat-fingered their password is not calling
 * support. The lock is timed rather than permanent (as Admin's is) because a
 * permanent lock on a public endpoint would let anyone disable any account.
 */
const LOCKOUT_MS = 15 * 60 * 1000;

/**
 * A real bcrypt hash, of a value nothing can log in with. Compared against when
 * the email is unknown so that "no such account" costs the same wall-clock time
 * as "wrong password" — otherwise the timing difference is itself the oracle
 * the shared error message is meant to close.
 */
const DUMMY_HASH =
  '$2b$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

/**
 * The address ekoru-users leaves on a deleted account (`deleteAccount` there
 * anonymises the row instead of removing it). Such a seller has no way in by
 * password; this closes the sessions that were open when it was deleted.
 */
const DELETED_EMAIL_SUFFIX = '@deleted.ekoru';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly refreshSecret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly i18nService: I18nService,
    private readonly tokenRepository: TokenRepository,
    private readonly notifications: NotificationsClient,
    private readonly twoFactor: TwoFactorService,
  ) {
    // No default: without its own secret a refresh token would be signed with
    // the access secret and accepted as a 7-day access token.
    this.refreshSecret = configService.getOrThrow<string>('JWT_REFRESH_SECRET');
  }

  /**
   * The app only ever hears "could not refresh". The log says why: expired,
   * already used or revoked, bad signature, or a failure on our side that the
   * app also sees as an invalid token.
   */
  private logRefreshFailure(token: string, error: unknown): void {
    const who = tokenSubject(token);
    if (error instanceof TokenExpiredError) {
      this.logger.warn(
        `Refresh refused for ${who}: refresh token expired at ${error.expiredAt.toISOString()}`,
      );
    } else if (error instanceof JsonWebTokenError) {
      this.logger.warn(`Refresh refused for ${who}: ${error.message}`);
    } else {
      this.logger.error(
        `Refresh failed for ${who} and was answered as an invalid token`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  /**
   * `lax`, not `strict`, in every environment: a strict cookie is withheld on
   * any arrival from another site, so a buyer returning from Mercado Pago, or
   * anyone opening an EKORU link from an email or a chat, landed signed out.
   * Lax still keeps the cookies off cross-site POSTs, which is what CSRF needs.
   */
  private setCookies(res: Response, token: string, refreshToken: string) {
    const environment = this.configService.get<string>(
      'ENVIRONMENT',
      'development',
    );
    const isSecure = environment === 'production' || environment === 'qa';
    const domain = isSecure ? '.ekoru.cl' : undefined;

    res.cookie('token', token, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      maxAge: 15 * 60 * 1000,
      domain,
    });

    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      maxAge: REFRESH_TOKEN_TTL_MS,
      domain,
    });
  }

  /**
   * Counts a failed attempt and locks the account once the threshold is hit.
   *
   * The counter is not reset when the lock is applied — it is cleared on the
   * next successful sign-in. That means an attacker who waits out one lock and
   * guesses wrong again is re-locked immediately rather than getting a fresh
   * budget of attempts.
   */
  private async registerFailedLogin(
    sellerId: string,
    currentAttempts: number,
  ): Promise<void> {
    const attempts = currentAttempts + 1;
    await this.prisma.seller.update({
      where: { id: sellerId },
      data: {
        loginAttempts: attempts,
        lockedUntil:
          attempts >= MAX_LOGIN_ATTEMPTS
            ? new Date(Date.now() + LOCKOUT_MS)
            : null,
      },
    });
  }

  /**
   * The admin's version of `registerFailedLogin` (GW-5): the same 8 attempts
   * and 15 minutes. The count was always kept, but nothing acted on it, so
   * guessing against a panel account never stopped.
   */
  private async registerFailedAdminLogin(
    adminId: string,
    currentAttempts: number,
  ): Promise<void> {
    const attempts = currentAttempts + 1;
    await this.prisma.admin.update({
      where: { id: adminId },
      data: {
        loginAttempts: attempts,
        lockedUntil:
          attempts >= MAX_LOGIN_ATTEMPTS
            ? new Date(Date.now() + LOCKOUT_MS)
            : null,
      },
    });
  }

  /**
   * Whether a ban is in force for the seller (USR-17): an active BannedSeller
   * row that has no end date or hasn't reached it. `Seller.isActive` can't
   * answer this, because a seller who paused their own account has it false
   * too and must still be able to sign in and resume it.
   *
   * It throws when the table can't be read, so a missing grant for
   * `ekoru_gateway` (`npm run db-roles:apply`) stops sign-in loudly instead of
   * letting banned sellers through.
   */
  private async hasActiveBan(sellerId: string): Promise<boolean> {
    const ban = await this.prisma.bannedSeller.findFirst({
      where: {
        sellerId,
        isActive: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      select: { id: true },
    });
    return ban !== null;
  }

  /**
   * Each refresh token carries a random `jti` (GW-8). Without it a token was
   * only the account id and the second it was signed, so two signed for one
   * account in the same second were the same string: saving the second failed
   * the unique key on `RefreshToken.token`, and that sign-in or renewal failed.
   */
  private signRefreshToken(payload: Record<string, string>): string {
    return this.jwtService.sign(payload, {
      secret: this.refreshSecret,
      expiresIn: '7d',
      jwtid: randomUUID(),
    });
  }

  async login(
    email: string,
    password: string,
    res: Response,
    language: SupportedLanguage = DEFAULT_LANGUAGE,
    device: LoginAlertDetails = {},
    context: SignInContext = {},
  ): Promise<SellerSession | TwoFactorChallengeResponse> {
    const formattedEmail = email.toLowerCase();
    const user = await this.prisma.seller.findUnique({
      where: { email: formattedEmail },
      include: {
        businessProfile: { select: { approvalStatus: true } },
        sellerPreferences: { select: { enableTwoFactorAuth: true } },
      },
    });

    // One message for "no such account" and "wrong password" alike. Answering
    // them differently turns this endpoint into a membership oracle: an
    // attacker learns which addresses have accounts without guessing a single
    // password. The password-reset flow (EK-4) was deliberately built this way;
    // login should match it.
    const rejectCredentials = () =>
      new BadRequestException(
        this.i18nService.translate('auth.invalid_credentials', language),
      );

    if (!user) {
      // Still spend the time a real bcrypt compare would, so response latency
      // does not leak whether the address exists.
      await compare(password, DUMMY_HASH);
      throw rejectCredentials();
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new BadRequestException(
        this.i18nService.translate('auth.account_locked', language),
      );
    }

    const valid = await compare(password, user.password);
    if (!valid) {
      await this.registerFailedLogin(user.id, user.loginAttempts);
      throw rejectCredentials();
    }

    await this.assertSellerMayEnter(user, language);

    // Two-step verification (WEB-20). A valid access token for this same
    // seller skips it: that session already passed (or predates) the second
    // step, and its holder could turn the setting off anyway. That is what
    // keeps a password change signed in on the web and in the app, which
    // sign in again with the new password right after it.
    if (
      user.sellerPreferences?.enableTwoFactorAuth &&
      context.sessionSellerId !== user.id
    ) {
      // A client that can't show the step would read the challenge as a
      // failed sign-in; say what to do instead (store builds of the app).
      if (!context.twoFactorCapable) {
        throw new BadRequestException(
          this.i18nService.translate(
            'auth.two_factor_update_required',
            language,
          ),
        );
      }
      // The failure counter is left alone until the second step passes. A
      // right password resetting it would hand whoever knows the password
      // a fresh set of guesses at the code on every sign-in.
      return this.twoFactor.start({
        sellerId: user.id,
        deviceId: context.deviceId,
        locale: context.locale,
        language,
      });
    }

    return this.issueSellerSession({ seller: user, res, language, device });
  }

  /**
   * The checks a seller passes after proving who they are (password, then the
   * second step when there is one).
   */
  private async assertSellerMayEnter(
    user: {
      id: string;
      businessProfile: { approvalStatus: string } | null;
    },
    language: SupportedLanguage,
  ): Promise<void> {
    // A banned seller stays out (USR-17). The ban revoked their sessions, but
    // nothing stopped them signing in again with the same password. Asked
    // after the password, so only the account's owner learns of the ban.
    if (await this.hasActiveBan(user.id)) {
      this.logger.warn(`Sign-in refused for seller ${user.id}: banned`);
      throw new BadRequestException(
        this.i18nService.translate('auth.account_suspended', language),
      );
    }

    // A business signs in only once EKORU has reviewed and approved it, so
    // nothing gets published before that review. Checked after the password
    // on purpose: only the account owner learns the review state.
    const approvalStatus = user.businessProfile?.approvalStatus;
    if (approvalStatus && approvalStatus !== 'APPROVED') {
      throw new BadRequestException(
        this.i18nService.translate(
          approvalStatus === 'REJECTED'
            ? 'auth.account_rejected'
            : 'auth.account_pending',
          language,
        ),
      );
    }
  }

  /** Signs the seller in: tokens, cookies and the login alert. */
  private async issueSellerSession({
    seller,
    res,
    language,
    device,
  }: {
    seller: { id: string; loginAttempts: number; lockedUntil: Date | null };
    res: Response;
    language: SupportedLanguage;
    device: LoginAlertDetails;
  }): Promise<SellerSession> {
    // Successful sign-in clears the counter and any expired lock.
    if (seller.loginAttempts !== 0 || seller.lockedUntil) {
      await this.prisma.seller.update({
        where: { id: seller.id },
        data: { loginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() },
      });
    } else {
      await this.prisma.seller.update({
        where: { id: seller.id },
        data: { lastLoginAt: new Date() },
      });
    }

    const token = this.jwtService.sign(
      { sellerId: seller.id },
      { expiresIn: '15m' },
    );

    const refreshToken = this.signRefreshToken({ sellerId: seller.id });

    await this.tokenRepository.save(
      refreshToken,
      seller.id,
      'seller',
      new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    );

    this.setCookies(res, token, refreshToken);

    // Security notice, not part of the sign-in contract: users decides whether
    // to actually send it (SellerPreferences.enableLoginAlerts). Not awaited so
    // a slow SMTP hop can't stall the login, and the rejection is caught here
    // rather than surfacing as an unhandled rejection.
    this.notifications
      .sendLoginAlert(seller.id, { ...device, occurredAt: new Date() })
      .catch(() => undefined);

    return {
      token,
      refreshToken,
      message: this.i18nService.translate('auth.login_success', language),
    };
  }

  /**
   * The second sign-in step (WEB-20): the emailed code, or the secret of a
   * trusted phone the app unlocked with biometrics. A wrong answer counts
   * toward the same 8-attempt lock as a wrong password.
   */
  async verifyTwoFactor({
    challengeToken,
    answer,
    res,
    language = DEFAULT_LANGUAGE,
    device = {},
  }: {
    challengeToken: string;
    answer: TwoFactorAnswer;
    res: Response;
    language?: SupportedLanguage;
    device?: LoginAlertDetails;
  }): Promise<SellerSession> {
    const challenge = await this.twoFactor.find(challengeToken);
    if (!challenge) throw this.twoFactor.expired(language);

    const user = await this.prisma.seller.findUnique({
      where: { id: challenge.sellerId },
      include: { businessProfile: { select: { approvalStatus: true } } },
    });
    if (!user || user.email.endsWith(DELETED_EMAIL_SUFFIX)) {
      throw this.twoFactor.expired(language);
    }

    // Before the answer is even looked at, as for the password.
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new BadRequestException(
        this.i18nService.translate('auth.account_locked', language),
      );
    }

    const matches = await this.twoFactor.answerMatches({
      challenge,
      challengeToken,
      answer,
    });
    if (!matches) {
      const exhausted = await this.twoFactor.registerWrongAnswer(challenge);
      await this.registerFailedLogin(user.id, user.loginAttempts);
      if (exhausted) throw this.twoFactor.expired(language);
      if (answer.kind === 'code') {
        throw new BadRequestException(
          this.i18nService.translate('auth.two_factor_invalid_code', language),
        );
      }
      // The code tells the app this phone is no longer trusted, so it forgets
      // it and asks for an email code, rather than stopping as for a lock.
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'TWO_FACTOR_DEVICE_REFUSED',
        message: this.i18nService.translate(
          'auth.two_factor_device_refused',
          language,
        ),
      });
    }

    if (!(await this.twoFactor.consume({ challenge, answer }))) {
      throw this.twoFactor.expired(language);
    }

    // A ban or a rejection can land while the code is on its way.
    await this.assertSellerMayEnter(user, language);
    return this.issueSellerSession({ seller: user, res, language, device });
  }

  resendTwoFactorCode({
    challengeToken,
    locale,
    language = DEFAULT_LANGUAGE,
  }: {
    challengeToken: string;
    locale?: string;
    language?: SupportedLanguage;
  }) {
    return this.twoFactor.resend({ challengeToken, locale, language });
  }

  /**
   * Trusts the phone a signed-in seller is using, so later sign-ins pass the
   * second step with biometrics. Only while two-step verification is on:
   * turning it off forgets every phone (ekoru-users).
   */
  async enrollTrustedDevice({
    sellerId,
    name,
    language = DEFAULT_LANGUAGE,
  }: {
    sellerId: string;
    name?: string | null;
    language?: SupportedLanguage;
  }) {
    const preferences = await this.prisma.sellerPreferences.findUnique({
      where: { sellerId },
      select: { enableTwoFactorAuth: true },
    });
    if (!preferences?.enableTwoFactorAuth) {
      throw new BadRequestException(
        this.i18nService.translate('auth.two_factor_off', language),
      );
    }
    return this.twoFactor.enrollDevice({ sellerId, name });
  }

  async removeTrustedDevice({
    sellerId,
    deviceId,
  }: {
    sellerId: string;
    deviceId: string;
  }) {
    return {
      success: await this.twoFactor.removeDevice({ sellerId, deviceId }),
    };
  }

  /**
   * The seller a valid access token belongs to, or null. A refresh token
   * never verifies here: it is signed with another secret.
   */
  sellerOfAccessToken(token: string | undefined): string | null {
    if (!token) return null;
    try {
      const claims = this.jwtService.verify<{ sellerId?: unknown }>(token);
      return typeof claims.sellerId === 'string' ? claims.sellerId : null;
    } catch {
      return null;
    }
  }

  async loginAdmin(
    email: string,
    password: string,
    res: Response,
    language: SupportedLanguage = DEFAULT_LANGUAGE,
  ) {
    const formattedEmail = email.toLowerCase();
    const admin = await this.prisma.admin.findUnique({
      where: { email: formattedEmail },
    });

    // One answer for an unknown address and a wrong password, as for sellers
    // (GW-5). "Admin not found" told anyone which addresses are panel accounts.
    const rejectCredentials = () =>
      new BadRequestException(
        this.i18nService.translate('auth.invalid_credentials', language),
      );

    if (!admin) {
      // Spend the time a real compare would, so timing doesn't tell either.
      await compare(password, DUMMY_HASH);
      throw rejectCredentials();
    }

    // The timed lock, set by wrong passwords, is checked before the password:
    // while it lasts, not even the right one is tried.
    if (admin.lockedUntil && admin.lockedUntil > new Date()) {
      throw new BadRequestException(
        this.i18nService.translate('auth.account_locked', language),
      );
    }

    const valid = await compare(password, admin.password);
    if (!valid) {
      await this.registerFailedAdminLogin(admin.id, admin.loginAttempts);
      throw rejectCredentials();
    }

    // Disabled, or locked by hand: said only to whoever knows the password.
    if (!admin.isActive) {
      throw new BadRequestException(
        this.i18nService.translate('auth.account_disabled', language),
      );
    }

    if (admin.accountLocked) {
      throw new BadRequestException(
        this.i18nService.translate('auth.account_locked', language),
      );
    }

    // A business admin needs a plan that includes the panel, and a free seat
    // in it (USR-15). Asked only after the password, so it reveals nothing to
    // a stranger.
    if (admin.adminType === 'BUSINESS') {
      const refusal = await businessPanelRefusal(this.prisma, admin);
      if (refusal) {
        throw new BadRequestException(
          this.i18nService.translate(PANEL_REFUSAL_MESSAGE[refusal], language),
        );
      }
    }

    // A good sign-in clears the counter and any lock that has run out.
    await this.prisma.admin.update({
      where: { id: admin.id },
      data: { loginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() },
    });

    // Role, type and business scope travel in the token so the subgraphs can
    // enforce them. Until now the token carried only `adminId`, and every
    // subgraph guard was a presence check — so any admin was effectively
    // SUPER_ADMIN against the API, and the PLATFORM/BUSINESS split existed
    // only in the React client.
    const adminClaims = {
      adminId: admin.id,
      adminRole: admin.role,
      adminType: admin.adminType,
      // Business admins are scoped to their own seller; null for platform staff.
      adminSellerId: admin.sellerId ?? null,
    };

    const token = this.jwtService.sign(adminClaims, { expiresIn: '15m' });

    const refreshToken = this.signRefreshToken({ adminId: admin.id });

    await this.tokenRepository.save(
      refreshToken,
      admin.id,
      'admin',
      new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    );

    this.setCookies(res, token, refreshToken);

    return {
      token,
      message: this.i18nService.translate('auth.login_success', language),
    };
  }

  async refreshToken(
    refreshToken: string,
    res: Response,
    language: SupportedLanguage = DEFAULT_LANGUAGE,
  ) {
    if (!refreshToken) {
      this.logger.warn(
        'Refresh refused: no refresh token in the body or cookie',
      );
      throw new UnauthorizedException(
        this.i18nService.translate('auth.token_refresh_failed', language),
      );
    }

    try {
      const payload: { sellerId: string } = this.jwtService.verify(
        refreshToken,
        { secret: this.refreshSecret },
      );

      const revoked = await this.tokenRepository.isRevoked(refreshToken);
      if (revoked) {
        this.logger.warn(
          `Refresh refused for ${tokenSubject(refreshToken)}: the refresh token was already used or revoked (a second refresh with the same token, or one after logout)`,
        );
        throw new UnauthorizedException(
          this.i18nService.translate('auth.token_revoked', language),
        );
      }

      // Rotate: revoke the used token and issue a new pair
      await this.tokenRepository.revoke(refreshToken);

      // Re-read the seller instead of trusting a token signed up to 7 days
      // ago (USR-17). This is where a ban or a deleted account ends a session
      // that was open at the time; the used token is already revoked above,
      // so a refusal here leaves nothing to try again with.
      const seller = await this.prisma.seller.findUnique({
        where: { id: payload.sellerId },
        select: { id: true, email: true },
      });
      const gone = !seller || seller.email.endsWith(DELETED_EMAIL_SUFFIX);
      if (gone || (await this.hasActiveBan(seller.id))) {
        this.logger.warn(
          `Refresh refused for seller ${payload.sellerId}: ${
            !seller ? 'no such seller' : gone ? 'account deleted' : 'banned'
          }`,
        );
        throw new UnauthorizedException(
          this.i18nService.translate(
            gone ? 'auth.account_disabled' : 'auth.account_suspended',
            language,
          ),
        );
      }

      const newToken = this.jwtService.sign(
        { sellerId: payload.sellerId },
        { expiresIn: '15m' },
      );

      const newRefreshToken = this.signRefreshToken({
        sellerId: payload.sellerId,
      });

      await this.tokenRepository.save(
        newRefreshToken,
        payload.sellerId,
        'seller',
        new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      );

      this.setCookies(res, newToken, newRefreshToken);
      this.logger.log(`Refreshed the session of seller ${payload.sellerId}`);

      return { token: newToken, refreshToken: newRefreshToken, success: true };
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      this.logRefreshFailure(refreshToken, error);
      throw new UnauthorizedException(
        this.i18nService.translate('auth.token_invalid', language),
      );
    }
  }

  async refreshAdminToken(
    refreshToken: string,
    res: Response,
    language: SupportedLanguage = DEFAULT_LANGUAGE,
  ) {
    if (!refreshToken) {
      this.logger.warn(
        'Refresh refused: no refresh token in the body or cookie',
      );
      throw new UnauthorizedException(
        this.i18nService.translate('auth.token_refresh_failed', language),
      );
    }

    try {
      const payload: { adminId: string } = this.jwtService.verify(
        refreshToken,
        { secret: this.refreshSecret },
      );

      const revoked = await this.tokenRepository.isRevoked(refreshToken);
      if (revoked) {
        this.logger.warn(
          `Refresh refused for ${tokenSubject(refreshToken)}: the refresh token was already used or revoked (a second refresh with the same token, or one after logout)`,
        );
        throw new UnauthorizedException(
          this.i18nService.translate('auth.token_revoked', language),
        );
      }

      await this.tokenRepository.revoke(refreshToken);

      // Re-read the admin rather than trusting the old token's claims. This is
      // the only point at which a role change, a deactivation or a lock takes
      // effect — without it, those were checked at login and then not again for
      // the seven-day life of the refresh token.
      const admin = await this.prisma.admin.findUnique({
        where: { id: payload.adminId },
        select: {
          id: true,
          role: true,
          adminType: true,
          sellerId: true,
          isActive: true,
          accountLocked: true,
        },
      });

      if (!admin || !admin.isActive || admin.accountLocked) {
        this.logger.warn(
          `Refresh refused for admin ${payload.adminId}: ${admin ? 'inactive or locked' : 'no such admin'}`,
        );
        throw new UnauthorizedException(
          this.i18nService.translate('auth.account_disabled', language),
        );
      }

      if (admin.adminType === 'BUSINESS') {
        const refusal = await businessPanelRefusal(this.prisma, admin);
        if (refusal) {
          this.logger.warn(
            `Refresh refused for admin ${admin.id}: ${refusal === 'no-seat' ? 'no free seat in its business panel' : "its business's plan has no panel"}`,
          );
          throw new UnauthorizedException(
            this.i18nService.translate(
              PANEL_REFUSAL_MESSAGE[refusal],
              language,
            ),
          );
        }
      }

      const newToken = this.jwtService.sign(
        {
          adminId: admin.id,
          adminRole: admin.role,
          adminType: admin.adminType,
          adminSellerId: admin.sellerId ?? null,
        },
        { expiresIn: '15m' },
      );

      const newRefreshToken = this.signRefreshToken({
        adminId: payload.adminId,
      });

      await this.tokenRepository.save(
        newRefreshToken,
        payload.adminId,
        'admin',
        new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      );

      this.setCookies(res, newToken, newRefreshToken);
      this.logger.log(`Refreshed the session of admin ${admin.id}`);

      return { token: newToken, refreshToken: newRefreshToken, success: true };
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      this.logRefreshFailure(refreshToken, error);
      throw new UnauthorizedException(
        this.i18nService.translate('auth.token_invalid', language),
      );
    }
  }

  decodeToken(token: string): { sellerId: string } | null {
    if (!token) {
      return null;
    }

    try {
      const decoded: { sellerId: string } = this.jwtService.verify(token);
      return decoded;
    } catch {
      console.error(
        'Failed to decode with regular secret, trying refresh secret',
      );
    }

    try {
      const refreshDecoded: { sellerId: string } = this.jwtService.verify(
        token,
        { secret: this.refreshSecret },
      );
      return refreshDecoded;
    } catch (error) {
      console.error('Error decoding token with both secrets:', error);
      return null;
    }
  }

  async logout(res: Response, refreshToken?: string) {
    if (refreshToken) {
      await this.tokenRepository.revoke(refreshToken);
    }

    const environment = this.configService.get<string>(
      'ENVIRONMENT',
      'development',
    );
    const isSecure = environment === 'production' || environment === 'qa';
    const domain = isSecure ? '.ekoru.cl' : undefined;

    res.clearCookie('token', {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      domain,
    });

    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: isSecure,
      sameSite: 'lax',
      domain,
    });

    return {
      success: true,
      message: this.i18nService.translate(
        'auth.session_closed',
        DEFAULT_LANGUAGE,
      ),
    };
  }
}
