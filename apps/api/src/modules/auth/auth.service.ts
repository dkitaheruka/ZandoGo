import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { RoleName } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { LoginAttemptTracker } from '../../common/security-rules';
import { AfricasTalkingSmsService } from '../realtime/africastalking-sms.service';
import { OtpEmailService } from './otp-email.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { GoogleLoginDto } from './dto/google-login.dto';
import { ForgotPasswordDto, ResetPasswordDto } from './dto/password-otp.dto';

const SALT_ROUNDS = 12;
const PASSWORD_RESET_REQUEST_MESSAGE =
  'Si un compte correspond à cet identifiant, vous recevrez un code de réinitialisation valable 15 minutes. Si aucun code n’arrive, vérifiez le numéro puis réessayez.';

function expirationSeconds(value: string | undefined, fallback: string): number {
  const duration = value ?? fallback;
  const match = /^(\d+)(s|m|h|d)$/.exec(duration);
  if (!match) {
    throw new Error(`Invalid JWT expiration duration: ${duration}`);
  }

  const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };
  return Number(match[1]) * units[match[2]];
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly loginTracker = new LoginAttemptTracker(5, 15 * 60 * 1000, 15 * 60 * 1000);
  private readonly googleClient: OAuth2Client;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly sms: AfricasTalkingSmsService,
    private readonly otpEmail: OtpEmailService,
  ) {
    this.googleClient = new OAuth2Client(config.get<string>('GOOGLE_CLIENT_ID'));
  }

  /**
   * Inscription client par défaut. Les rôles VENDOR_OWNER / DELIVERY_AGENT
   * sont attribués ensuite via un processus de demande + validation KYC
   * par un ADMIN (jamais auto-attribués à l'inscription).
   */
  async register(dto: RegisterDto, ip?: string) {
    const email = dto.email?.trim().toLowerCase() || undefined;
    const phone = dto.phone?.trim() || undefined;

    if (!email && !phone) {
      throw new ConflictException('Un email ou un numéro de téléphone est requis');
    }

    const existing = await this.prisma.user.findFirst({
      where: {
        OR: [
          email ? { email: { equals: email, mode: 'insensitive' } } : undefined,
          phone ? { phone } : undefined,
        ].filter(Boolean) as any,
      },
    });

    if (existing) {
      throw new ConflictException('Un compte existe déjà avec cet email ou ce numéro');
    }

    const passwordHash = await bcrypt.hash(dto.password, SALT_ROUNDS);

    const user = await this.prisma.user.create({
      data: {
        email,
        phone,
        passwordHash,
        fullName: dto.fullName.trim(),
        preferredCurrency: dto.preferredCurrency ?? 'USD',
        status: 'PENDING_VERIFICATION',
        roles: {
          create: [{ role: RoleName.CUSTOMER }],
        },
      },
      include: { roles: true },
    });

    const initialChannel = phone ? 'SMS' : 'EMAIL';
    const otpCode = await this.createVerificationCode(user.id, 'VERIFY_ACCOUNT', initialChannel);
    const verificationDelivery = await this.deliverOtp({
      phone,
      email,
      fullName: user.fullName,
      code: otpCode,
      purpose: 'VERIFY_ACCOUNT',
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'user.register',
      entityType: 'User',
      entityId: user.id,
      afterState: {
        email: user.email,
        phone: user.phone,
        otpChannel: verificationDelivery.channel,
        otpSent: verificationDelivery.sent,
        otpStatus: verificationDelivery.status,
      },
      ipAddress: ip,
    });

    const tokens = await this.issueTokens(user.id);
    return {
      ...tokens,
      verificationPending: true,
      verificationDelivery,
      ...(this.isDevPreviewAllowed() ? { devOtpPreview: otpCode } : {}),
    };
  }

  async login(dto: LoginDto, ip?: string) {
    const email = dto.email?.trim().toLowerCase() || undefined;
    const phone = dto.phone?.trim() || undefined;
    const identifier = email || phone || '';

    if (!identifier) {
      throw new UnauthorizedException('Identifiants invalides');
    }

    const lockState = this.loginTracker.isLocked(identifier);
    if (lockState.locked) {
      await this.audit.log({
        action: 'user.login_blocked_lockout',
        entityType: 'Auth',
        entityId: identifier,
        afterState: { retryAfterSeconds: lockState.retryAfterSeconds },
        ipAddress: ip,
      });
      throw new HttpException(
        `Trop de tentatives échouées. Réessayez dans ${Math.ceil(lockState.retryAfterSeconds / 60)} minute(s).`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          email ? { email: { equals: email, mode: 'insensitive' } } : undefined,
          phone ? { phone } : undefined,
        ].filter(Boolean) as any,
      },
    });

    if (!user) {
      this.loginTracker.recordFailure(identifier);
      throw new UnauthorizedException('Identifiants invalides');
    }

    const passwordValid = Boolean(
      user.passwordHash && (await bcrypt.compare(dto.password, user.passwordHash)),
    );
    if (!passwordValid) {
      const failure = this.loginTracker.recordFailure(identifier);
      await this.audit.log({
        actorUserId: user.id,
        action: failure.locked ? 'user.login_locked' : 'user.login_failed',
        entityType: 'User',
        entityId: user.id,
        afterState: { attemptsRemaining: failure.attemptsRemaining },
        ipAddress: ip,
      });
      if (failure.locked) {
        throw new HttpException(
          'Trop de tentatives échouées. Compte temporairement verrouillé pendant 15 minutes.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException('Identifiants invalides');
    }

    if (user.status === 'BANNED' || user.status === 'SUSPENDED') {
      throw new UnauthorizedException('Ce compte est suspendu. Contactez le support.');
    }

    this.loginTracker.recordSuccess(identifier);
    await this.audit.log({
      actorUserId: user.id,
      action: 'user.login_success',
      entityType: 'User',
      entityId: user.id,
      ipAddress: ip,
    });

    return this.issueTokens(user.id);
  }

  async loginWithGoogle(credential: string, ip?: string) {
    const clientId = this.config.get<string>('GOOGLE_CLIENT_ID')?.trim();
    if (!clientId) {
      throw new ServiceUnavailableException('La connexion Google n’est pas configurée.');
    }

    let payload:
      | {
          sub?: string;
          email?: string;
          email_verified?: boolean;
          name?: string;
        }
      | undefined;
    try {
      const ticket = await this.googleClient.verifyIdToken({
        idToken: credential,
        audience: clientId,
      });
      payload = ticket.getPayload();
    } catch {
      this.logger.warn('Échec de vérification du jeton Google.');
      throw new UnauthorizedException('Jeton Google invalide ou expiré.');
    }

    if (!payload?.sub || !payload.email || payload.email_verified !== true) {
      throw new UnauthorizedException('Google doit fournir une adresse email vérifiée.');
    }

    const email = payload.email.trim().toLowerCase();
    let user = await this.prisma.user.findUnique({
      where: { googleSubject: payload.sub },
      include: { roles: true },
    });

    if (!user) {
      const existing = await this.prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        include: { roles: true },
      });
      if (existing?.status === 'BANNED' || existing?.status === 'SUSPENDED') {
        throw new UnauthorizedException('Ce compte est suspendu. Contactez le support.');
      }
      if (existing?.googleSubject && existing.googleSubject !== payload.sub) {
        throw new ConflictException('Cette adresse Google est liée à une autre identité.');
      }

      try {
        user = existing
          ? await this.prisma.user.update({
              where: { id: existing.id },
              data: {
                googleSubject: payload.sub,
                ...(existing.status === 'PENDING_VERIFICATION' ? { status: 'ACTIVE' } : {}),
              },
              include: { roles: true },
            })
          : await this.prisma.user.create({
              data: {
                email,
                googleSubject: payload.sub,
                passwordHash: null,
                fullName: payload.name?.trim() || email.split('@')[0],
                status: 'ACTIVE',
                roles: { create: [{ role: RoleName.CUSTOMER }] },
              },
              include: { roles: true },
            });
      } catch (error) {
        const concurrentLogin = await this.prisma.user.findUnique({
          where: { googleSubject: payload.sub },
          include: { roles: true },
        });
        if (!concurrentLogin) throw error;
        user = concurrentLogin;
      }
    }

    if (user.status === 'BANNED' || user.status === 'SUSPENDED') {
      throw new UnauthorizedException('Ce compte est suspendu. Contactez le support.');
    }

    this.loginTracker.recordSuccess(email);
    await this.audit.log({
      actorUserId: user.id,
      action: 'user.google_login_success',
      entityType: 'User',
      entityId: user.id,
      ipAddress: ip,
    });
    return this.issueTokens(user.id);
  }

  async refresh(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.status === 'BANNED' || user.status === 'SUSPENDED') {
      throw new UnauthorizedException('Session invalide');
    }
    return this.issueTokens(user.id);
  }

  private isDevPreviewAllowed(): boolean {
    return this.config.get<string>('NODE_ENV') !== 'production';
  }

  private async findUserByIdentifier(dto: { identifier?: string; email?: string; phone?: string }) {
    const raw = (dto.identifier || dto.email || dto.phone || '').trim();
    if (!raw) return null;
    const isEmail = raw.includes('@');
    return this.prisma.user.findFirst({
      where: isEmail
        ? { email: { equals: raw.toLowerCase(), mode: 'insensitive' } }
        : { OR: [{ phone: raw }, { email: { equals: raw.toLowerCase(), mode: 'insensitive' } }] },
    });
  }

  private async createVerificationCode(
    userId: string,
    purpose: 'VERIFY_ACCOUNT' | 'RESET_PASSWORD',
    channel: string,
  ): Promise<string> {
    const code = String(crypto.randomInt(100000, 999999));
    const codeHash = await bcrypt.hash(code, 10);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    await this.prisma.authVerificationCode.updateMany({
      where: { userId, purpose, consumedAt: null },
      data: { consumedAt: new Date() },
    });

    await this.prisma.authVerificationCode.create({
      data: {
        userId,
        purpose,
        codeHash,
        channel,
        expiresAt,
      },
    });

    return code;
  }

  private async sendOtpSms(
    phone: string,
    code: string,
    purpose: 'VERIFY_ACCOUNT' | 'RESET_PASSWORD',
  ): Promise<{ sent: boolean; status: string }> {
    const purposeText =
      purpose === 'VERIFY_ACCOUNT' ? 'vérification de votre compte' : 'réinitialisation de votre mot de passe';
    let result: { sent: boolean; status: string };
    try {
      result = await this.sms.sendSms(
        phone,
        `ZandoGo : code de ${purposeText} ${code}. Valable 15 minutes. Ne le partagez avec personne.`,
        {
          notificationKey:
            purpose === 'VERIFY_ACCOUNT' ? 'ACCOUNT_VERIFICATION_CLIENT' : 'PASSWORD_RESET_CLIENT',
        },
      );
    } catch (err) {
      this.logger.warn(`OTP SMS bloqué pour ${purpose} : réglage de notification indisponible (${String(err)}).`);
      return { sent: false, status: 'SKIPPED_SETTINGS_UNAVAILABLE' };
    }

    if (result.sent) {
      this.logger.log(`OTP SMS accepté par le fournisseur pour ${purpose} (${result.status}).`);
    } else {
      this.logger.warn(`OTP SMS non accepté pour ${purpose} (${result.status}).`);
    }
    return { sent: result.sent, status: result.status };
  }

  private hasSmsKeyConfigured(): boolean {
    return Boolean((this.config.get<string>('AFRICASTALKING_API_KEY') || '').trim());
  }

  private isAnyOtpChannelConfigured(): boolean {
    return this.hasSmsKeyConfigured() || this.otpEmail.isConfigured();
  }

  private async deliverOtp(params: {
    phone?: string | null;
    email?: string | null;
    fullName?: string | null;
    code: string;
    purpose: 'VERIFY_ACCOUNT' | 'RESET_PASSWORD';
  }): Promise<{
    sent: boolean;
    channel: 'SMS' | 'EMAIL' | 'NONE';
    status: string;
    provider?: string;
    message: string;
  }> {
    let lastStatus = 'NO_CHANNEL_AVAILABLE';

    if (params.phone) {
      const smsRes = await this.sendOtpSms(params.phone, params.code, params.purpose);
      if (smsRes.sent) {
        return {
          sent: true,
          channel: 'SMS',
          status: smsRes.status,
          provider: 'AFRICASTALKING',
          message: 'Un code OTP à 6 chiffres a été envoyé par SMS et reste valable 15 minutes.',
        };
      }
      lastStatus = smsRes.status;
    }

    if (params.email) {
      const emailRes = await this.otpEmail.sendOtpEmail({
        to: params.email,
        code: params.code,
        purpose: params.purpose,
        fullName: params.fullName,
      });
      if (emailRes.sent) {
        return {
          sent: true,
          channel: 'EMAIL',
          status: emailRes.status,
          provider: emailRes.provider,
          message:
            'Un code OTP à 6 chiffres a été envoyé à votre adresse e-mail (pensez aussi à vérifier les spams).',
        };
      }
      if (lastStatus === 'NO_CHANNEL_AVAILABLE' || emailRes.status !== 'EMAIL_DELIVERY_NOT_CONFIGURED') {
        lastStatus = emailRes.status;
      }
    }

    const noProviderActive =
      (!params.phone || !this.hasSmsKeyConfigured()) &&
      (!params.email || !this.otpEmail.isConfigured());

    return {
      sent: false,
      channel: 'NONE',
      status: noProviderActive ? 'NO_CHANNEL_AVAILABLE' : lastStatus,
      message: noProviderActive
        ? 'L’envoi automatique du code OTP (SMS / e-mail) n’est pas encore activé sur la plateforme. Vous pouvez continuer à utiliser votre compte et le vérifier ultérieurement.'
        : 'Le code OTP n’a pas pu être transmis (service SMS / e-mail indisponible ou refusé). Vérifiez vos coordonnées puis réessayez.',
    };
  }

  async forgotPassword(dto: ForgotPasswordDto, ip?: string) {
    const deliveryAvailable = this.isAnyOtpChannelConfigured();
    const user = await this.findUserByIdentifier(dto);
    if (!user) {
      return {
        sent: deliveryAvailable,
        deliveryAvailable,
        message: deliveryAvailable
          ? PASSWORD_RESET_REQUEST_MESSAGE
          : 'L’envoi automatique des codes par SMS et e-mail n’est pas encore activé sur la plateforme. Contactez le support ZandoGo pour réinitialiser votre mot de passe.',
      };
    }

    const code = await this.createVerificationCode(
      user.id,
      'RESET_PASSWORD',
      user.phone ? 'SMS' : 'EMAIL',
    );
    const delivery = await this.deliverOtp({
      phone: user.phone,
      email: user.email,
      fullName: user.fullName,
      code,
      purpose: 'RESET_PASSWORD',
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'user.password_reset_requested',
      entityType: 'User',
      entityId: user.id,
      afterState: { channel: delivery.channel, sent: delivery.sent, status: delivery.status },
      ipAddress: ip,
    });

    return {
      sent: delivery.sent,
      deliveryAvailable,
      message: deliveryAvailable
        ? PASSWORD_RESET_REQUEST_MESSAGE
        : 'L’envoi automatique des codes par SMS et e-mail n’est pas encore activé sur la plateforme. Contactez le support ZandoGo pour réinitialiser votre mot de passe.',
      ...(this.isDevPreviewAllowed() ? { devOtpPreview: code } : {}),
    };
  }

  async resetPassword(dto: ResetPasswordDto, ip?: string) {
    const user = await this.findUserByIdentifier(dto);
    if (!user) {
      throw new BadRequestException('Code de réinitialisation invalide ou expiré');
    }

    const record = await this.prisma.authVerificationCode.findFirst({
      where: {
        userId: user.id,
        purpose: 'RESET_PASSWORD',
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!record || !(await bcrypt.compare(dto.code.trim(), record.codeHash))) {
      throw new BadRequestException('Code de réinitialisation invalide ou expiré');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, SALT_ROUNDS);
    await this.prisma.$transaction([
      this.prisma.authVerificationCode.update({
        where: { id: record.id },
        data: { consumedAt: new Date() },
      }),
      this.prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash,
          ...(user.status === 'PENDING_VERIFICATION' ? { status: 'ACTIVE' } : {}),
        },
      }),
    ]);

    this.loginTracker.recordSuccess(user.email || user.phone || user.id);
    await this.audit.log({
      actorUserId: user.id,
      action: 'user.password_reset_completed',
      entityType: 'User',
      entityId: user.id,
      ipAddress: ip,
    });

    return {
      success: true,
      message: 'Mot de passe mis à jour avec succès. Vous pouvez vous connecter.',
    };
  }

  async verifyAccountOtp(userId: string, code: string, ip?: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('Utilisateur introuvable');
    if (user.status === 'ACTIVE') {
      return { verified: true, status: 'ACTIVE', message: 'Compte déjà vérifié.' };
    }

    const record = await this.prisma.authVerificationCode.findFirst({
      where: {
        userId,
        purpose: 'VERIFY_ACCOUNT',
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!record || !(await bcrypt.compare(code.trim(), record.codeHash))) {
      throw new BadRequestException('Code OTP invalide ou expiré');
    }

    await this.prisma.$transaction([
      this.prisma.authVerificationCode.update({
        where: { id: record.id },
        data: { consumedAt: new Date() },
      }),
      this.prisma.user.update({
        where: { id: userId },
        data: { status: 'ACTIVE' },
      }),
    ]);

    await this.audit.log({
      actorUserId: userId,
      action: 'user.otp_verified',
      entityType: 'User',
      entityId: userId,
      ipAddress: ip,
    });

    return {
      verified: true,
      status: 'ACTIVE',
      message: 'Votre compte est désormais vérifié et actif.',
    };
  }

  async resendAccountOtp(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('Utilisateur introuvable');
    if (user.status === 'ACTIVE') {
      return { sent: false, status: 'ACTIVE', message: 'Compte déjà vérifié.' };
    }

    const code = await this.createVerificationCode(
      user.id,
      'VERIFY_ACCOUNT',
      user.phone ? 'SMS' : 'EMAIL',
    );
    const delivery = await this.deliverOtp({
      phone: user.phone,
      email: user.email,
      fullName: user.fullName,
      code,
      purpose: 'VERIFY_ACCOUNT',
    });

    return {
      sent: delivery.sent,
      channel: delivery.channel,
      deliveryStatus: delivery.status,
      message: delivery.message,
      ...(this.isDevPreviewAllowed() ? { devOtpPreview: code } : {}),
    };
  }

  private async issueTokens(userId: string) {
    const accessToken = await this.jwtService.signAsync(
      { sub: userId, type: 'access' },
      {
        secret: this.config.get<string>('JWT_ACCESS_SECRET'),
        expiresIn: expirationSeconds(this.config.get<string>('JWT_ACCESS_EXPIRES_IN'), '15m'),
      },
    );

    const refreshToken = await this.jwtService.signAsync(
      { sub: userId, type: 'refresh' },
      {
        secret: this.config.get<string>('JWT_REFRESH_SECRET'),
        expiresIn: expirationSeconds(this.config.get<string>('JWT_REFRESH_EXPIRES_IN'), '365d'),
      },
    );

    return { accessToken, refreshToken };
  }
}
