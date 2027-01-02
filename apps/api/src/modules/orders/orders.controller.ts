import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PaymentMethodCode, RoleName } from '@prisma/client';
import { Type } from 'class-transformer';
import { IsBoolean, IsEnum, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CheckoutDto } from './dto/checkout.dto';
import { UpdateSubOrderStatusDto } from './dto/update-suborder-status.dto';
import { OrdersService } from './orders.service';

class PayOrderDto {
  @IsEnum(PaymentMethodCode)
  methodCode: PaymentMethodCode;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phoneNumber?: string;
}

class ReconcileExpiredOrdersDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(720)
  maxAgeHours?: number;
}

class SetPaymentReminderDto {
  @IsBoolean()
  disabled: boolean;
}

@UseGuards(JwtAuthGuard)
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('checkout')
  checkout(@CurrentUser() user: AuthenticatedUser, @Body() dto: CheckoutDto) {
    return this.orders.checkout(user, dto);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Post('reconcile-expired')
  reconcileExpired(
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: ReconcileExpiredOrdersDto,
  ) {
    return this.orders.releaseExpiredPendingOrders(admin, dto.maxAgeHours);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Post('reminders/dispatch')
  dispatchPaymentReminders() {
    return this.orders.processPendingPaymentReminders();
  }

  @Get()
  getMine(@CurrentUser() user: AuthenticatedUser) {
    return this.orders.getMyOrders(user);
  }

  @Get(':id/invoice')
  getInvoice(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.orders.getOrderInvoice(user, id);
  }

  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Post(':id/pay')
  payOrder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: PayOrderDto,
  ) {
    return this.orders.payOrder(user, id, dto);
  }

  @Post(':id/release-escrow')
  releaseEscrow(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.orders.releaseEscrow(user, id);
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Patch(':id/payment-reminder')
  setPaymentReminder(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: SetPaymentReminderDto,
  ) {
    return this.orders.setPaymentReminderPreference(user, id, dto.disabled);
  }

  @Get(':id')
  getById(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.orders.getOrder(user, id);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Patch('sub-orders/:id/status')
  updateSubOrderStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateSubOrderStatusDto,
  ) {
    return this.orders.updateSubOrderStatus(user, id, dto);
  }
}
