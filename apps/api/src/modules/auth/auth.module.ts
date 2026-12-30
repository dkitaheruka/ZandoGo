import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuditModule } from '../../common/audit/audit.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { SmsModule } from '../realtime/sms.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { OtpEmailService } from './otp-email.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from './guards/optional-jwt-auth.guard';
import { JwtRefreshGuard } from './guards/jwt-refresh.guard';
import { RolesGuard } from './guards/roles.guard';
import { JwtRefreshStrategy } from './strategies/jwt-refresh.strategy';
import { JwtStrategy } from './strategies/jwt.strategy';

@Module({
  imports: [ConfigModule, JwtModule.register({}), PassportModule, PrismaModule, AuditModule, SmsModule],
  controllers: [AuthController],
  providers: [
    AuthService,
    OtpEmailService,
    JwtStrategy,
    JwtRefreshStrategy,
    JwtAuthGuard,
    OptionalJwtAuthGuard,
    JwtRefreshGuard,
    RolesGuard,
  ],
  exports: [AuthService, JwtModule, JwtAuthGuard, OptionalJwtAuthGuard, JwtRefreshGuard, RolesGuard],
})
export class AuthModule {}
