import {
  Controller,
  Post,
  Delete,
  Body,
  Param,
  Res,
  Req,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response, Request } from 'express';
import { AuthService } from './auth.service';
import { I18nService } from '../common/i18n';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import {
  mailLocale,
  readChallengeToken,
  readDeviceId,
  readVerifyBody,
} from './two-factor';

type SellerRequest = Request & { user: { sellerId: string } };

/** RFC 5321's longest address, and far more than bcrypt reads of a password. */
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_LENGTH = 200;

/**
 * Sign-in attempts per address per minute, instead of the 100 every other
 * route gets (GW-5). The lock after 8 wrong passwords protects one account;
 * this slows down trying one password against many. It stays at 20 rather than
 * fewer because everyone behind one network (an office, the expo's WiFi) counts
 * as one address.
 */
const SIGN_IN_LIMIT = { default: { limit: 20, ttl: 60_000 } };

/**
 * The email and password of a sign-in body, or null when either is missing or
 * isn't text. Unchecked, a body like `{}` reached `email.toLowerCase()` and
 * answered 500, which also counted in the error alerts (GW-7).
 */
export function readCredentials(
  body: unknown,
): { email: string; password: string } | null {
  if (typeof body !== 'object' || body === null) return null;
  const { email, password } = body as Record<string, unknown>;
  if (typeof email !== 'string' || typeof password !== 'string') return null;
  const address = email.trim();
  if (!address || address.length > MAX_EMAIL_LENGTH) return null;
  if (!password || password.length > MAX_PASSWORD_LENGTH) return null;
  return { email: address, password };
}

/**
 * Caller's address for the login-alert email: `req.ip`, which Express takes
 * from the one proxy hop the gateway trusts (`trust proxy` in main.ts). The
 * left-most `X-Forwarded-For` entry it used to read is whatever the caller
 * sent, so an alert could show any address (GW-7).
 */
function clientIp(req: Request): string | undefined {
  return req.ip || req.socket?.remoteAddress || undefined;
}

/** The access token a request carries: the web's cookie or the app's header. */
function accessTokenOf(req: Request): string | undefined {
  const cookie = req.cookies?.token as string | undefined;
  if (cookie) return cookie;
  const [scheme, token] = req.headers.authorization?.split(' ') ?? [];
  return scheme === 'Bearer' && token ? token : undefined;
}

/**
 * What a sign-in body adds for two-step verification (WEB-20): whether the
 * client can show the step, and the trusted phone it speaks for.
 */
export function readSignInHints(body: unknown): {
  twoFactorCapable: boolean;
  deviceId: string | null;
} {
  const fields =
    typeof body === 'object' && body !== null
      ? (body as Record<string, unknown>)
      : {};
  return {
    twoFactorCapable: fields.twoFactor === true,
    deviceId: readDeviceId(fields.deviceId),
  };
}

@Controller('session')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly i18nService: I18nService,
  ) {}

  /** The body's credentials, or a 400 with the same words as a wrong password. */
  private credentials(body: unknown, language: string) {
    const credentials = readCredentials(body);
    if (!credentials) {
      throw new BadRequestException(
        this.i18nService.translate('auth.invalid_credentials', language),
      );
    }
    return credentials;
  }

  @Throttle(SIGN_IN_LIMIT)
  @Post('auth')
  async login(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const language = this.i18nService.parseAcceptLanguage(
      req.headers['accept-language'],
    );
    const { email, password } = this.credentials(body, language);
    return this.authService.login(
      email,
      password,
      res,
      language,
      { userAgent: req.headers['user-agent'], ipAddress: clientIp(req) },
      {
        ...readSignInHints(body),
        locale: mailLocale(req.headers['accept-language']),
        sessionSellerId: this.authService.sellerOfAccessToken(
          accessTokenOf(req),
        ),
      },
    );
  }

  /** The second sign-in step: the emailed code or a trusted phone's secret. */
  @Throttle(SIGN_IN_LIMIT)
  @Post('auth/verify')
  async verifyTwoFactor(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const language = this.i18nService.parseAcceptLanguage(
      req.headers['accept-language'],
    );
    const parsed = readVerifyBody(body);
    if (!parsed) {
      throw new BadRequestException(
        this.i18nService.translate('auth.two_factor_invalid_code', language),
      );
    }
    return this.authService.verifyTwoFactor({
      ...parsed,
      res,
      language,
      device: {
        userAgent: req.headers['user-agent'],
        ipAddress: clientIp(req),
      },
    });
  }

  @Throttle(SIGN_IN_LIMIT)
  @Post('auth/resend')
  async resendTwoFactorCode(@Body() body: unknown, @Req() req: Request) {
    const language = this.i18nService.parseAcceptLanguage(
      req.headers['accept-language'],
    );
    const challengeToken = readChallengeToken(body);
    if (!challengeToken) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'TWO_FACTOR_EXPIRED',
        message: this.i18nService.translate(
          'auth.two_factor_expired',
          language,
        ),
      });
    }
    return this.authService.resendTwoFactorCode({
      challengeToken,
      language,
      locale: mailLocale(req.headers['accept-language']),
    });
  }

  /** Trusts the signed-in seller's phone for biometric sign-in (the app). */
  @UseGuards(JwtAuthGuard)
  @Post('devices')
  enrollTrustedDevice(@Body() body: unknown, @Req() req: SellerRequest) {
    const name =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>).name
        : undefined;
    return this.authService.enrollTrustedDevice({
      sellerId: req.user.sellerId,
      name: typeof name === 'string' ? name : null,
      language: this.i18nService.parseAcceptLanguage(
        req.headers['accept-language'],
      ),
    });
  }

  @UseGuards(JwtAuthGuard)
  @Delete('devices/:deviceId')
  removeTrustedDevice(
    @Param('deviceId') deviceId: string,
    @Req() req: SellerRequest,
  ) {
    const id = readDeviceId(deviceId);
    if (!id) return { success: false };
    return this.authService.removeTrustedDevice({
      sellerId: req.user.sellerId,
      deviceId: id,
    });
  }

  @Post('refresh')
  refreshToken(
    @Body('refreshToken') refreshToken: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token: string = refreshToken || (req.cookies?.refreshToken as string);
    const language = this.i18nService.parseAcceptLanguage(
      req.headers['accept-language'],
    );
    return this.authService.refreshToken(token, res, language);
  }

  @Throttle(SIGN_IN_LIMIT)
  @Post('authAdmin')
  async loginAdmin(
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const language = this.i18nService.parseAcceptLanguage(
      req.headers['accept-language'],
    );
    const { email, password } = this.credentials(body, language);
    return this.authService.loginAdmin(email, password, res, language);
  }

  @Post('refreshAdmin')
  refreshAdminToken(
    @Body('refreshToken') refreshToken: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token: string = refreshToken || (req.cookies?.refreshToken as string);
    const language = this.i18nService.parseAcceptLanguage(
      req.headers['accept-language'],
    );
    return this.authService.refreshAdminToken(token, res, language);
  }

  @Post('logout')
  logout(
    @Body('refreshToken') refreshTokenBody: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken =
      refreshTokenBody || (req.cookies?.refreshToken as string);
    return this.authService.logout(res, refreshToken);
  }
}
