import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { RoleName } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { DeliveryService } from './delivery.service';
import { ApplyAgentDto } from './dto/apply-agent.dto';
import { CreateDeliveryDto } from './dto/create-delivery.dto';
import { UpdateDeliveryStatusDto } from './dto/update-delivery-status.dto';
import { CompleteDeliveryDto } from './dto/complete-delivery.dto';
import { PingDto } from './dto/ping.dto';

class SetAvailabilityDto {
  @IsIn(['AVAILABLE', 'OFFLINE'])
  status: 'AVAILABLE' | 'OFFLINE';
}

class NegotiateDeliveryFeeDto {
  @IsIn(['ACCEPT', 'COUNTER', 'PROPOSE', 'REJECT'])
  action: 'ACCEPT' | 'COUNTER' | 'PROPOSE' | 'REJECT';

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  feeUsd: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  googleMapsUrl?: string;
}

@UseGuards(JwtAuthGuard)
@Controller('delivery')
export class DeliveryController {
  constructor(private readonly deliveryService: DeliveryService) {}

  @Get('options')
  getDeliveryOptions() {
    return this.deliveryService.getDeliveryOptions();
  }

  // ---- Profil livreur ----

  @Post('agents/apply')
  apply(@CurrentUser() user: AuthenticatedUser, @Body() dto: ApplyAgentDto) {
    return this.deliveryService.applyAsAgent(user, dto);
  }

  @Get('agents/me')
  getMyProfile(@CurrentUser() user: AuthenticatedUser) {
    return this.deliveryService.getMyProfile(user);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.SUPER_ADMIN, RoleName.ADMIN)
  @Get('agents/pending')
  listPendingAgents() {
    return this.deliveryService.listPendingAgents();
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.DELIVERY_AGENT)
  @Patch('agents/me/location')
  updateMyLocation(@CurrentUser() user: AuthenticatedUser, @Body() dto: PingDto) {
    return this.deliveryService.updateMyLocation(user, dto);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.DELIVERY_AGENT)
  @Get('deliveries/mine')
  listMyDeliveries(@CurrentUser() user: AuthenticatedUser) {
    return this.deliveryService.listMyDeliveries(user);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.SUPER_ADMIN, RoleName.ADMIN)
  @Patch('agents/:id/approve')
  approve(@CurrentUser() admin: AuthenticatedUser, @Param('id') id: string) {
    return this.deliveryService.approveAgent(admin, id);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.DELIVERY_AGENT)
  @Patch('agents/me/availability')
  setAvailability(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SetAvailabilityDto,
  ) {
    return this.deliveryService.setAvailability(user, dto.status);
  }

  // ---- Création / assignation (vendeur) ----

  @UseGuards(RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Post('deliveries')
  createDelivery(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateDeliveryDto) {
    return this.deliveryService.createDelivery(user, dto);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Get('deliveries/:id/nearby-agents')
  listNearbyAgents(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.deliveryService.listNearbyAgentsForVendor(user, id);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Post('deliveries/:id/assign/:agentId')
  assignNearbyAgent(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Param('agentId') agentId: string,
  ) {
    return this.deliveryService.assignNearbyAgent(user, id, agentId);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Post('deliveries/:id/assign-nearest')
  assignNearestAgent(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.deliveryService.assignNearestAgent(user, id);
  }

  // ---- Négociation de tarif ----

  @Post('deliveries/:id/negotiate')
  negotiateFee(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: NegotiateDeliveryFeeDto,
  ) {
    return this.deliveryService.negotiateDeliveryFee(user, id, dto);
  }

  // ---- Actions du livreur (ou vendeur en auto-livraison) ----

  @UseGuards(RolesGuard)
  @Roles(RoleName.DELIVERY_AGENT, RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Patch('deliveries/:id/status')
  updateStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateDeliveryStatusDto,
  ) {
    return this.deliveryService.updateStatus(user, id, dto);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.DELIVERY_AGENT)
  @Post('deliveries/:id/ping')
  ping(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string, @Body() dto: PingDto) {
    return this.deliveryService.recordPing(user, id, dto);
  }

  @UseGuards(RolesGuard)
  @Roles(RoleName.DELIVERY_AGENT, RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Post('deliveries/:id/complete')
  complete(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: CompleteDeliveryDto,
  ) {
    return this.deliveryService.completeDelivery(user, id, dto);
  }

  // ---- Suivi (client, vendeur, admin) ----

  @Get('by-order/:orderId')
  getDeliveryForOrder(@CurrentUser() user: AuthenticatedUser, @Param('orderId') orderId: string) {
    return this.deliveryService.getDeliveryForOrder(user, orderId);
  }

  @Get('deliveries/:id/tracking')
  getTracking(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.deliveryService.getTracking(user, id);
  }
}
