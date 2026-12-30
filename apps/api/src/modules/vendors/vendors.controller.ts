import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Allow, IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { RoleName } from '@prisma/client';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CatalogService } from '../catalog/catalog.service';
import { CreateProductDto } from '../catalog/dto/create-product.dto';
import { UpdateProductDto } from '../catalog/dto/update-product.dto';
import { CreateStoreDto } from './dto/create-store.dto';
import { ReviewStoreDto } from './dto/review-store.dto';
import { UpdateStoreDto } from './dto/update-store.dto';
import { VendorsService } from './vendors.service';

class PayoutBlockDto {
  @IsBoolean()
  blocked: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

class ImmediateWithdrawalDto {
  @IsBoolean()
  enabled: boolean;
}

class SubscribeAdDto {
  @IsOptional()
  @IsIn(['ESSENTIAL_29', 'PRO_CAROUSEL_59'])
  plan?: string;
}

class SubscribeCertificationDto {
  @IsOptional()
  @IsIn(['MONTHLY', 'QUARTERLY'])
  billing?: string;
}

class ActivateStoreServiceDto {
  @IsIn(['PHYSICAL', 'DIGITAL', 'SERVICE'])
  service: 'PHYSICAL' | 'DIGITAL' | 'SERVICE';

  @IsOptional()
  @IsString()
  @MaxLength(64)
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  customerPhone?: string;
}

class UpdateStoreOrderStatusDto {
  @IsIn(['PROCESSING', 'SHIPPED'])
  status: 'PROCESSING' | 'SHIPPED';
}

class UpdateStockDto {
  @IsInt()
  @Min(0)
  stockQty: number;
}

class AddStoreStaffDto {
  @IsString()
  @MaxLength(160)
  identifier: string;
}

class UpdateStoreDeliveryConfigDto {
  @IsOptional()
  @Allow()
  defaultAgentId?: string | null;

  @IsOptional()
  @Allow()
  fixedFeeUsd?: number | string | null;

  @IsOptional()
  @IsBoolean()
  negotiableWithClient?: boolean;
}

@Controller('vendors/stores')
export class VendorsController {
  constructor(
    private readonly vendors: VendorsService,
    private readonly catalog: CatalogService,
  ) {}

  @UseGuards(JwtAuthGuard)
  @Post()
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateStoreDto) {
    return this.vendors.createStore(user, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('mine')
  getMine(@CurrentUser() user: AuthenticatedUser) {
    return this.vendors.getMyStores(user);
  }

  @Get('public')
  listPublic() {
    return this.vendors.listPublicStores();
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get('admin/all')
  listAllForAdmin() {
    return this.vendors.listAllStoresForAdmin();
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get('pending')
  listPending() {
    return this.vendors.listPendingStores();
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id')
  getById(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser | null) {
    return this.vendors.getStoreById(id, user ?? undefined);
  }

  @UseGuards(JwtAuthGuard)
  @Patch(':id')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateStoreDto,
  ) {
    return this.vendors.updateStore(user, id, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Patch(':id/review')
  review(
    @CurrentUser() admin: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: ReviewStoreDto,
  ) {
    return this.vendors.reviewStore(admin, id, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Patch(':id/payout-block')
  setPayoutBlock(
    @CurrentUser() admin: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: PayoutBlockDto,
  ) {
    return this.vendors.setPayoutBlock(admin, id, body.blocked, body.reason);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Patch(':id/immediate-withdrawal')
  setImmediateWithdrawal(
    @CurrentUser() admin: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: ImmediateWithdrawalDto,
  ) {
    return this.vendors.setImmediateWithdrawal(admin, id, body.enabled);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER)
  @Post(':id/subscribe-ad')
  subscribeAd(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: SubscribeAdDto,
  ) {
    return this.vendors.subscribeMonthlyAd(user, id, body.plan ?? 'PRO_CAROUSEL_59');
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER)
  @Post(':id/subscribe-certification')
  subscribeCertification(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: SubscribeCertificationDto,
  ) {
    return this.vendors.subscribeCertification(user, id, body.billing ?? 'MONTHLY');
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER)
  @Post(':id/activate-service')
  activateService(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: ActivateStoreServiceDto,
  ) {
    return this.vendors.activateStoreService(user, id, body);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Post(':storeId/products')
  createProduct(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
    @Body() dto: CreateProductDto,
  ) {
    return this.catalog.createProduct(user, storeId, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF)
  @Get(':storeId/products')
  listStoreProducts(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
  ) {
    return this.catalog.listStoreProducts(user, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get(':storeId/products/:productId/history')
  getProductStockHistory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
    @Param('productId') productId: string,
    @Query('page') page?: string,
  ) {
    return this.vendors.getProductStockHistory(
      user,
      storeId,
      productId,
      page === undefined ? 1 : Number(page),
    );
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Patch(':storeId/products/:productId')
  updateProduct(
    @CurrentUser() user: AuthenticatedUser,
    @Param('productId') productId: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.catalog.updateProduct(user, productId, dto);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Patch(':storeId/products/:productId/stock')
  updateProductStock(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
    @Param('productId') productId: string,
    @Body() dto: UpdateStockDto,
  ) {
    return this.vendors.updateProductStock(user, storeId, productId, dto.stockQty);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get(':storeId/orders')
  listStoreOrders(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
  ) {
    return this.vendors.listStoreOrders(user, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Patch(':storeId/orders/:subOrderId/status')
  updateStoreOrderStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
    @Param('subOrderId') subOrderId: string,
    @Body() dto: UpdateStoreOrderStatusDto,
  ) {
    return this.vendors.updateStoreOrderStatus(user, storeId, subOrderId, dto.status);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get(':storeId/staff')
  listStoreStaff(@CurrentUser() user: AuthenticatedUser, @Param('storeId') storeId: string) {
    return this.vendors.listStoreStaff(user, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Post(':storeId/staff')
  addStoreStaff(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
    @Body() dto: AddStoreStaffDto,
  ) {
    return this.vendors.addStoreStaff(user, storeId, dto.identifier);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Delete(':storeId/staff/:memberUserId')
  removeStoreStaff(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
    @Param('memberUserId') memberUserId: string,
  ) {
    return this.vendors.removeStoreStaff(user, storeId, memberUserId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get(':storeId/delivery-agents')
  listAvailableDeliveryAgents(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
  ) {
    return this.vendors.listAvailableDeliveryAgents(user, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Get(':storeId/delivery-config')
  getStoreDeliveryConfig(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
  ) {
    return this.vendors.getStoreDeliveryConfig(user, storeId);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleName.VENDOR_OWNER, RoleName.ADMIN, RoleName.SUPER_ADMIN)
  @Patch(':storeId/delivery-config')
  updateStoreDeliveryConfig(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storeId') storeId: string,
    @Body() dto: UpdateStoreDeliveryConfigDto,
  ) {
    return this.vendors.updateStoreDeliveryConfig(user, storeId, dto);
  }
}
