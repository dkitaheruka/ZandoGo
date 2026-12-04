import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../../common/audit/audit.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { AfricasTalkingSmsService } from './africastalking-sms.service';

@Module({
  imports: [ConfigModule, AuditModule, PrismaModule],
  providers: [AfricasTalkingSmsService],
  exports: [AfricasTalkingSmsService],
})
export class SmsModule {}
