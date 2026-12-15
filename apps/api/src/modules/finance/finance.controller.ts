import { Body, Controller, Get, Post, Put, Query, UseGuards } from '@nestjs/common';
import { Currency, RoleName } from '@prisma/client';
import { IsBoolean, IsEnum, IsString, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator';
import { SetExchangeRateDto } from './dto/set-exchange-rate.dto';
import { UpdatePricingDto } from './dto/update-pricing.dto';
import { FinanceService, PlatformSupportContact } from './finance.service';

class UpdateSupportContactDto implements PlatformSupportContact {
  @IsBoolean()
  isActive: boolean;

  @IsString()
  @MaxLength(100)
  serviceName: string;

  @IsString()
  @MaxLength(200)
  address: string;

  @IsString()
  @MaxLength(160)
  email: string;

  @IsString()
  @MaxLength(60)
  phone: string;

  @IsString()
  @MaxLength(60)
  whatsapp: string;

  @IsString()
  @MaxLength(120)
  hours: string;
}

class ExchangeRateQuery {
  @IsEnum(Currency)
  from: Currency;

  @IsEnum(Currency)
  to: Currency;
}

@Controller('platform')
export class PlatformPricingController {
  constructor(private readonly finance: FinanceService) {}

  @Get('support-contact')
  getSupportContact() {
    return this.finance.getSupportContact();
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Put('support-contact')
  updateSupportContact(@CurrentUser() admin: AuthenticatedUser, @Body() dto: UpdateSupportContactDto) {
    return this.finance.updateSupportContact(admin, dto);
  }

  @Get('pricing')
  getPricing() {
    return this.finance.getPlatformPricing();
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Put('pricing')
  updatePricing(@CurrentUser() admin: AuthenticatedUser, @Body() dto: UpdatePricingDto) {
    return this.finance.updatePlatformPricing(admin, dto);
  }
}

@UseGuards(JwtAuthGuard)
@Controller('finance')
export class FinanceController {
  constructor(private readonly finance: FinanceService) {}

  @Get('pricing')
  getPricing() {
    return this.finance.getPlatformPricing();
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Put('pricing')
  updatePricing(@CurrentUser() admin: AuthenticatedUser, @Body() dto: UpdatePricingDto) {
    return this.finance.updatePlatformPricing(admin, dto);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get('exchange-rates/history')
  history(@Query() query: ExchangeRateQuery) {
    return this.finance.getExchangeRateHistory(query.from, query.to);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get('exchange-rates')
  latest(@Query() query: ExchangeRateQuery) {
    return this.finance.getExchangeRateHistory(query.from, query.to).then((rates) => rates[0] ?? null);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Post('exchange-rates')
  set(@CurrentUser() admin: AuthenticatedUser, @Body() dto: SetExchangeRateDto) {
    return this.finance.setExchangeRate(admin, dto);
  }
}
