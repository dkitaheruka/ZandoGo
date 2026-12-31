import {
  Body,
  Controller,
  ForbiddenException,
  HttpCode,
  HttpStatus,
  Ip,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { CookieOptions, Request, Response } from 'express';
import { parseAllowedCorsOrigins } from '../../common/security-rules';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { GoogleLoginDto } from './dto/google-login.dto';
import { ForgotPasswordDto, ResetPasswordDto, VerifyOtpDto } from './dto/password-otp.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { JwtRefreshGuard } from './guards/jwt-refresh.guard';
import { CurrentUser, AuthenticatedUser } from './decorators/current-user.decorator';

function parseDurationMs(value: string | undefined, fallback: string): number {
  const duration = value ?? fallback;
  const match = /^(\d+)(s|m|h|d)$/.exec(duration);
  if (!match) return 365 * 24 * 60 * 60 * 1000;
  const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Number(match[1]) * units[match[2]];
}

function getRefreshCookieOptions(includeMaxAge: boolean): CookieOptions & { partitioned?: boolean } {
  const isProd = process.env.NODE_ENV === 'production';
  // SameSite=None + Secure + Partitioned (CHIPS) est indispensable en production
  // lorsque le frontend (Vercel) et l'API (Render) sont sur des domaines distincts :
  // avec SameSite=Strict, le navigateur supprimait le cookie refresh_token au moindre
  // rechargement ou retour sur l'application.
  const base: CookieOptions & { partitioned?: boolean } = {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    ...(isProd ? { partitioned: true } : {}),
    path: '/api/auth',
  };
  if (includeMaxAge) {
    base.maxAge = parseDurationMs(process.env.JWT_REFRESH_EXPIRES_IN, '365d');
  }
  return base;
}

const CLEAR_REFRESH_COOKIE_OPTIONS: CookieOptions & { partitioned?: boolean } =
  getRefreshCookieOptions(false);

const REFRESH_COOKIE_OPTIONS: CookieOptions & { partitioned?: boolean } =
  getRefreshCookieOptions(true);

function assertTrustedCookieRequest(req: Request): void {
  const isProd = process.env.NODE_ENV === 'production';
  const rawOrigin = req.headers.origin;
  const origin = typeof rawOrigin === 'string' ? rawOrigin.trim().replace(/\/+$/, '') : '';
  if (origin) {
    const allowed = parseAllowedCorsOrigins(process.env.APP_URL, isProd);
    if (allowed.includes(origin)) return;
    const rawHost = req.headers.host;
    const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost ?? '').trim();
    try {
      if (host && new URL(origin).host === host) return;
    } catch {
      // Origine malformée : rejetée ci-dessous
    }
    throw new ForbiddenException('Origine non autorisée pour cette session.');
  }

  const requestedWith = req.headers['x-requested-with'];
  if (typeof requestedWith === 'string' && requestedWith.trim().length > 0) {
    return;
  }

  if (req.headers['sec-fetch-site'] === 'cross-site') {
    throw new ForbiddenException('Origine non autorisée pour cette session.');
  }
}

/**
 * Limitation de débit par adresse IP (ThrottlerGuard doit être déclaré ici : le décorateur
 * @Throttle seul ne limite rien). Les plafonds sont volontairement modérés : sur les réseaux
 * mobiles, de nombreux utilisateurs partagent la même IP publique, et un plafond trop strict
 * bloquerait des clients légitimes. Limite connue : une attaque répartie sur plusieurs IP
 * contre un seul compte n'est pas couverte par ce mécanisme (voir le verrouillage par compte).
 */
@UseGuards(ThrottlerGuard)
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Throttle({ default: { limit: 10, ttl: 600_000 } }) // 10 créations / 10 min / IP
  @Post('register')
  async register(
    @Body() dto: RegisterDto,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { accessToken, refreshToken, verificationPending, verificationDelivery, devOtpPreview } =
      await this.authService.register(dto, ip);
    res.cookie('refresh_token', refreshToken, REFRESH_COOKIE_OPTIONS);
    return {
      accessToken,
      verificationPending,
      verificationDelivery,
      ...(devOtpPreview ? { devOtpPreview } : {}),
    };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } }) // 10 tentatives / min / IP
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() dto: LoginDto,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { accessToken, refreshToken } = await this.authService.login(dto, ip);
    res.cookie('refresh_token', refreshToken, REFRESH_COOKIE_OPTIONS);
    return { accessToken };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('google')
  @HttpCode(HttpStatus.OK)
  async loginWithGoogle(
    @Body() dto: GoogleLoginDto,
    @Ip() ip: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { accessToken, refreshToken } = await this.authService.loginWithGoogle(dto.credential, ip);
    res.cookie('refresh_token', refreshToken, REFRESH_COOKIE_OPTIONS);
    return { accessToken };
  }

  // Appelé à chaque chargement de page par le frontend : plafond plus large
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseGuards(JwtRefreshGuard)
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    assertTrustedCookieRequest(req);
    const userId = (req.user as { id: string }).id;
    const { accessToken, refreshToken } = await this.authService.refresh(userId);
    res.cookie('refresh_token', refreshToken, REFRESH_COOKIE_OPTIONS);
    return { accessToken };
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    assertTrustedCookieRequest(req);
    res.clearCookie('refresh_token', CLEAR_REFRESH_COOKIE_OPTIONS);
    return { success: true };
  }

  @Throttle({ default: { limit: 5, ttl: 600_000 } })
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() dto: ForgotPasswordDto, @Ip() ip: string) {
    return this.authService.forgotPassword(dto, ip);
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() dto: ResetPasswordDto, @Ip() ip: string) {
    return this.authService.resetPassword(dto, ip);
  }

  @Throttle({ default: { limit: 10, ttl: 600_000 } })
  @UseGuards(JwtAuthGuard)
  @Post('verify-otp')
  @HttpCode(HttpStatus.OK)
  async verifyOtp(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: VerifyOtpDto,
    @Ip() ip: string,
  ) {
    return this.authService.verifyAccountOtp(user.id, dto.code, ip);
  }

  @Throttle({ default: { limit: 5, ttl: 600_000 } })
  @UseGuards(JwtAuthGuard)
  @Post('resend-otp')
  @HttpCode(HttpStatus.OK)
  async resendOtp(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.resendAccountOtp(user.id);
  }
}
