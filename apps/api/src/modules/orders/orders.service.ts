import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PaymentMethodCode, RoleName } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { evaluateCustomerDisputeEligibility } from '../../common/commerce-rules';
import { haversineDistanceKm } from '../../common/geo/haversine';
import { CatalogService } from '../catalog/catalog.service';
import { PaymentsService } from '../payments/payments.service';
import { ChatService } from '../realtime/chat.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { CheckoutDto } from './dto/checkout.dto';
import { UpdateSubOrderStatusDto } from './dto/update-suborder-status.dto';
import { buildOfficialInvoicePayload, OfficialInvoicePayload } from './invoice.helpers';
import {
  extractLatestReminderDates,
  extractLatestReminderPreferences,
  formatReminderDelayLabel,
  isOrderEligibleForPaymentReminder,
  PAYMENT_REMINDER_AUDIT_ACTION,
  PAYMENT_REMINDER_INTERVAL_MS,
  PAYMENT_REMINDER_NOTIFICATION_TYPE,
} from './payment-reminder.helper';
import {
  getStoreDeliveryConfigKey,
  parseStoreDeliveryConfig,
  sumExactUsdAmounts,
} from '../vendors/store-delivery-config.helper';

interface SubOrderDraft {
  storeId: string;
  subtotal: number;
  commissionAmount: number;
  commissionRateApplied: number;
  items: { productVariantId: string; quantity: number; unitPrice: number; totalPrice: number }[];
}

const PUBLIC_STORE_SELECT = { select: { id: true, storeName: true, slug: true, city: true } } as const;

const DELIVERY_FEE_BY_OPTION: Record<string, number> = {
  EXPRESS_MOTO: 3.5,
  PARTNER_LOGISTICS: 8.0,
  CLICK_AND_COLLECT: 0,
};

function withoutCommission<T extends object>(subOrder: T) {
  const { commissionAmount: _a, commissionRateApplied: _r, ...rest } = subOrder as T & {
    commissionAmount?: unknown;
    commissionRateApplied?: unknown;
  };
  return rest;
}

function generateOrderNumber(): string {
  const stamp = Date.now().toString(36).toUpperCase();
  const random = randomBytes(2).toString('hex').toUpperCase();
  return `CMD-${stamp}-${random}`;
}

const PAYMENT_REMINDER_SWEEP_MS = 60 * 60 * 1000; // Vérification horaire
const PAYMENT_REMINDER_STARTUP_DELAY_MS = 30 * 1000;

@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrdersService.name);
  private reminderStartupTimer?: ReturnType<typeof setTimeout>;
  private reminderIntervalTimer?: ReturnType<typeof setInterval>;
  private reminderSweepRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly catalog: CatalogService,
    private readonly payments: PaymentsService,
    private readonly chat: ChatService,
    private readonly notifications: NotificationsGateway,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.reminderStartupTimer = setTimeout(() => {
      void this.processPendingPaymentReminders();
    }, PAYMENT_REMINDER_STARTUP_DELAY_MS);
    this.reminderStartupTimer.unref?.();

    this.reminderIntervalTimer = setInterval(() => {
      void this.processPendingPaymentReminders();
    }, PAYMENT_REMINDER_SWEEP_MS);
    this.reminderIntervalTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.reminderStartupTimer) clearTimeout(this.reminderStartupTimer);
    if (this.reminderIntervalTimer) clearInterval(this.reminderIntervalTimer);
  }

  private async getPaymentReminderDisabledMap(orderIds: string[]): Promise<Map<string, boolean>> {
    if (orderIds.length === 0) return new Map();
    const logs = await this.prisma.auditLog.findMany({
      where: {
        entityType: 'Order',
        entityId: { in: orderIds },
        action: PAYMENT_REMINDER_AUDIT_ACTION,
      },
      orderBy: { createdAt: 'desc' },
      select: { entityId: true, afterState: true, createdAt: true },
    });
    return extractLatestReminderPreferences(logs);
  }

  private isOrderPaid(order: {
    status: string;
    paidAt?: Date | null;
    paymentTransactions?: { status: string }[];
  }): boolean {
    if (order.paidAt) return true;
    if (order.paymentTransactions?.some((t) => t.status === 'SUCCESS')) return true;
    return ['PAID', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.status) &&
      order.status !== 'PROCESSING'
      ? true
      : Boolean(order.paymentTransactions?.some((t) => t.status === 'SUCCESS'));
  }

  private buildDigitalDownloadsForOrder(order: {
    id: string;
    status: string;
    paidAt?: Date | null;
    paymentTransactions?: { status: string }[];
    subOrders?: {
      items?: {
        variant?: {
          product?: {
            id: string;
            title: string;
            productType?: string;
            digitalFileName?: string | null;
            digitalFileSize?: string | null;
          };
        };
      }[];
    }[];
  }) {
    const paid = this.isOrderPaid(order);
    if (!paid) return [];

    const seen = new Set<string>();
    const downloads: {
      productId: string;
      title: string;
      fileName: string;
      fileSize?: string;
      downloadUrl: string;
    }[] = [];

    for (const so of order.subOrders || []) {
      for (const item of so.items || []) {
        const prod = item.variant?.product;
        if (!prod || prod.productType !== 'DIGITAL' || seen.has(prod.id)) continue;
        seen.add(prod.id);
        const token = this.catalog.signDigitalDownloadToken(prod.id, order.id);
        downloads.push({
          productId: prod.id,
          title: prod.title,
          fileName: prod.digitalFileName || `${prod.title.toLowerCase().replace(/[^a-z0-9]+/gi, '-')}.pdf`,
          fileSize: prod.digitalFileSize || undefined,
          downloadUrl: `/api/downloads/${prod.id}/${order.id}?token=${token}`,
        });
      }
    }

    return downloads;
  }

  private formatOrderSummary(order: any) {
    const paid = this.isOrderPaid(order);
    const latestTx = order.paymentTransactions?.[0];
    const allItems = (order.subOrders || []).flatMap((so: any) => so.items || []);
    const noDeliveryNeeded =
      allItems.length > 0 &&
      allItems.every((it: any) => it.variant?.product?.productType === 'DIGITAL');

    return {
      ...order,
      deliveryFee: Number(order.shippingFee ?? 0),
      isPaid: paid,
      paymentStatus: paid ? 'PAID' : latestTx?.status === 'PENDING' ? 'PENDING' : 'UNPAID',
      paymentOperator: order.paymentMethodCode || latestTx?.methodCode || undefined,
      paymentRef: order.paymentRef || latestTx?.providerReference || undefined,
      noDeliveryNeeded,
      digitalDownloads: this.buildDigitalDownloadsForOrder(order),
      subOrders: (order.subOrders || []).map((so: any) => {
        const mappedItems = (so.items || []).map((it: any) => ({
          ...it,
          productTitle: it.variant?.product?.title,
          productType: it.variant?.product?.productType,
          productImage: it.variant?.product?.images?.[0]?.url,
        }));
        return {
          ...so,
          items: mappedItems,
          productTitle: mappedItems[0]?.productTitle,
        };
      }),
    };
  }

  async checkout(user: AuthenticatedUser, dto: CheckoutDto) {
    const cart = await this.prisma.cart.findUnique({
      where: { customerId: user.id },
      include: {
        items: {
          include: {
            variant: {
              include: {
                product: { include: { store: true, images: { orderBy: { position: 'asc' }, take: 1 } } },
              },
            },
          },
        },
      },
    });

    if (!cart || cart.items.length === 0) {
      throw new BadRequestException('Le panier est vide');
    }

    const onlyDigital = cart.items.every(
      (item) => item.variant.product.productType === 'DIGITAL',
    );

    let address = null;
    if (!onlyDigital) {
      if (!dto.deliveryAddressId) {
        throw new BadRequestException('Adresse de livraison requise pour une commande physique ou service');
      }
      address = await this.prisma.address.findUnique({ where: { id: dto.deliveryAddressId } });
      if (!address || address.userId !== user.id) {
        throw new BadRequestException('Adresse de livraison invalide');
      }
    } else if (dto.deliveryAddressId) {
      address = await this.prisma.address.findUnique({ where: { id: dto.deliveryAddressId } });
      if (!address || address.userId !== user.id) {
        address = null;
      }
    }

    for (const item of cart.items) {
      if (item.variant.product.productType === 'PHYSICAL' && item.variant.stockQty < item.quantity) {
        throw new BadRequestException(
          `Stock insuffisant pour "${item.variant.product.title}" (${item.variant.stockQty} restant(s))`,
        );
      }
      if (item.variant.product.status !== 'ACTIVE' || item.variant.product.store.status !== 'ACTIVE') {
        throw new BadRequestException(`"${item.variant.product.title}" n'est plus disponible`);
      }
    }

    const itemsByStore = new Map<string, typeof cart.items>();
    for (const item of cart.items) {
      const storeId = item.variant.product.storeId;
      const list = itemsByStore.get(storeId) ?? [];
      list.push(item);
      itemsByStore.set(storeId, list);
    }

    const orderNumber = generateOrderNumber();
    let orderSubtotal = 0;

    const subOrdersData: SubOrderDraft[] = [];
    for (const [storeId, items] of itemsByStore) {
      const store = items[0].variant.product.store;
      let subTotal = 0;
      let commissionAmount = 0;
      const orderItemsData = [];

      for (const item of items) {
        const unitPrice = Number(item.unitPriceSnapshot);
        const totalPrice = unitPrice * item.quantity;
        subTotal += totalPrice;

        const categoryId = item.variant.product.categoryId;
        const rate =
          store.commissionRate !== null
            ? Number(store.commissionRate)
            : await this.catalog.getActiveCommissionRate(categoryId);

        commissionAmount += totalPrice * (rate / 100);

        orderItemsData.push({
          productVariantId: item.productVariantId,
          quantity: item.quantity,
          unitPrice,
          totalPrice,
        });
      }

      const commissionRateApplied = subTotal > 0 ? (commissionAmount / subTotal) * 100 : 0;
      orderSubtotal += subTotal;

      subOrdersData.push({
        storeId,
        subtotal: subTotal,
        commissionAmount,
        commissionRateApplied,
        items: orderItemsData,
      });
    }

    const deliveryOptionCode = onlyDigital ? 'DIGITAL_INSTANT' : dto.deliveryOptionId || 'EXPRESS_MOTO';

    let hasFixedVendorFee = false;
    let negotiableWithClient = true;
    let hasDefaultAgent = false;
    let fixedVendorFees: number[] = [];

    if (!onlyDigital && deliveryOptionCode !== 'CLICK_AND_COLLECT') {
      const physicalStoreIds = Array.from(itemsByStore.entries())
        .filter(([, items]) => items.some((it) => it.variant.product.productType !== 'DIGITAL'))
        .map(([storeId]) => storeId);

      if (physicalStoreIds.length > 0) {
        const configRows = await this.prisma.platformSetting.findMany({
          where: { key: { in: physicalStoreIds.map(getStoreDeliveryConfigKey) } },
          select: { key: true, value: true },
        });
        const configMap = new Map(
          configRows.map((row) => [
            row.key.slice('store_delivery_config:'.length),
            parseStoreDeliveryConfig(row.value),
          ]),
        );
        const configs = physicalStoreIds.map((id) => configMap.get(id) ?? parseStoreDeliveryConfig(null));
        hasFixedVendorFee = configs.every((cfg) => cfg.fixedFeeUsd !== null);
        hasDefaultAgent = configs.every((cfg) => Boolean(cfg.defaultAgentId));
        if (hasFixedVendorFee) {
          fixedVendorFees = configs.map((cfg) => cfg.fixedFeeUsd as number);
          negotiableWithClient = configs.some((cfg) => cfg.negotiableWithClient);
        }
      }
    }

    const shippingFee = onlyDigital
      ? 0
      : hasFixedVendorFee
      ? sumExactUsdAmounts(fixedVendorFees)
      : DELIVERY_FEE_BY_OPTION[deliveryOptionCode] ?? 3.5;
    const total = sumExactUsdAmounts([orderSubtotal, shippingFee]);

    const order = await this.prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          orderNumber,
          customerId: user.id,
          status: 'PENDING_PAYMENT',
          currency: dto.currency,
          subtotal: orderSubtotal,
          shippingFee,
          platformFee: 0,
          total,
          deliveryAddressId: address?.id ?? null,
          deliveryOptionCode,
          vendorMayChooseAgent:
            !onlyDigital &&
            deliveryOptionCode === 'EXPRESS_MOTO' &&
            Boolean(dto.vendorMayChooseAgent),
          subOrders: {
            create: subOrdersData.map((so) => ({
              storeId: so.storeId,
              status: 'PENDING',
              subtotal: so.subtotal,
              commissionAmount: so.commissionAmount,
              commissionRateApplied: so.commissionRateApplied,
              items: { create: so.items },
            })),
          },
          statusHistory: {
            create: { toStatus: 'PENDING_PAYMENT', changedByUserId: user.id, note: 'Commande créée' },
          },
        },
        include: { subOrders: { include: { items: true, store: PUBLIC_STORE_SELECT } } },
      });

      for (const item of cart.items) {
        if (item.variant.product.productType !== 'PHYSICAL') continue;
        const reserved = await tx.productVariant.updateMany({
          where: { id: item.productVariantId, stockQty: { gte: item.quantity } },
          data: { stockQty: { decrement: item.quantity } },
        });
        if (reserved.count === 0) {
          throw new BadRequestException(
            `Stock insuffisant pour "${item.variant.product.title}" (stock modifié entre-temps)`,
          );
        }
        const variant = await tx.productVariant.findUnique({
          where: { id: item.productVariantId },
          select: { stockQty: true },
        });
        const afterQty = variant?.stockQty ?? 0;
        await tx.productStockMovement.create({
          data: {
            productId: item.variant.productId,
            variantId: item.productVariantId,
            actorUserId: user.id,
            movementType: 'ORDER_RESERVED',
            quantityDelta: -item.quantity,
            quantityBefore: afterQty + item.quantity,
            quantityAfter: afterQty,
            referenceId: created.id,
            note: `Stock réservé pour la commande ${created.orderNumber}`,
          },
        });
      }

      await tx.cartItem.deleteMany({ where: { cartId: cart.id } });

      return created;
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'order.create',
      entityType: 'Order',
      entityId: order.id,
      afterState: { orderNumber, total, subOrdersCount: order.subOrders.length },
    });

    const orderCurrency = order.currency || dto.currency || 'USD';
    for (const so of order.subOrders) {
      await this.notifications.notifyStoreOperators(
        so.storeId,
        {
          type: 'order.created',
          title: `Nouvelle commande · ${order.orderNumber}`,
          body: `${so.store.storeName} : sous-commande de ${String(so.subtotal)} ${orderCurrency} (${so.items.length} article${so.items.length > 1 ? 's' : ''}).`,
          data: { orderId: order.id, orderNumber: order.orderNumber, subOrderId: so.id, storeId: so.storeId },
        },
        user.id,
      );
    }
    await this.notifications.notifyAdmins(
      {
        type: 'order.created',
        title: `Nouvelle commande · ${order.orderNumber}`,
        body: `Montant : ${String(order.total)} ${orderCurrency} (${order.subOrders.length} boutique${order.subOrders.length > 1 ? 's' : ''}).`,
        data: { orderId: order.id, orderNumber: order.orderNumber },
      },
      user.id,
    );

    let deliveryConversationId: string | undefined;
    let distanceKm: number | undefined;
    if (!onlyDigital) {
      if (address?.latitude && address?.longitude) {
        distanceKm = Number(
          haversineDistanceKm(-1.6741, 29.2285, address.latitude, address.longitude).toFixed(1),
        );
      }
      try {
        const conv = await this.chat.startConversation(user, {
          type: 'CUSTOMER_DELIVERY',
          orderId: order.id,
          orderNumber: order.orderNumber,
          storeName: 'Livreur ZandoGo Express',
          productTitle: `Livraison ${order.orderNumber}`,
          productPriceUsd: shippingFee,
        });
        deliveryConversationId = conv.id;
      } catch {
        // Ne bloque jamais le checkout s'il n'y a pas encore de livreur disponible en base
      }
    }

      return {
      ...order,
      orderId: order.id,
      deliveryFee: shippingFee,
      noDeliveryNeeded: onlyDigital,
      deliveryConversationId,
      distanceKm,
      deliveryPricing: {
        hasFixedVendorFee,
        fixedFeeUsd: hasFixedVendorFee ? shippingFee : null,
        negotiableWithClient,
        hasDefaultAgent,
      },
      digitalDownloads: [],
    };
  }

  async getMyOrders(user: AuthenticatedUser) {
    const orders = await this.prisma.order.findMany({
      where: { customerId: user.id },
      include: {
        deliveryAddress: true,
        paymentTransactions: { orderBy: { createdAt: 'desc' }, take: 2 },
        statusHistory: { orderBy: { createdAt: 'desc' } },
        subOrders: {
          include: {
            items: {
              include: {
                variant: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        title: true,
                        productType: true,
                        digitalFileName: true,
                        digitalFileSize: true,
                        images: { orderBy: { position: 'asc' }, take: 1 },
                      },
                    },
                  },
                },
              },
            },
            delivery: true,
            store: PUBLIC_STORE_SELECT,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const reminderDisabledMap = await this.getPaymentReminderDisabledMap(orders.map((o) => o.id));

    return orders.map((order) => {
      const deliveredAt =
        order.subOrders.find((so) => so.delivery?.deliveredAt)?.delivery?.deliveredAt ??
        order.statusHistory.find((h) => h.toStatus === 'DELIVERED')?.createdAt ??
        order.paymentTransactions.find((t) => t.status === 'SUCCESS')?.confirmedAt ??
        order.createdAt;
      const disputeEligibility = evaluateCustomerDisputeEligibility({
        isCustomer: true,
        customerCity: order.deliveryAddress?.ville ?? order.deliveryAddress?.commune ?? null,
        vendorCities: order.subOrders.map((so) => so.store.city ?? null),
        referenceDate: deliveredAt,
      });

      const formatted = this.formatOrderSummary(order);
      return {
        ...formatted,
        paymentReminderDisabled: reminderDisabledMap.get(order.id) ?? false,
        disputeEligibility,
        subOrders: formatted.subOrders.map(withoutCommission),
      };
    });
  }

  async getOrder(user: AuthenticatedUser, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        deliveryAddress: true,
        paymentTransactions: { orderBy: { createdAt: 'desc' }, take: 2 },
        subOrders: {
          include: {
            items: {
              include: {
                variant: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        title: true,
                        productType: true,
                        digitalFileName: true,
                        digitalFileSize: true,
                        images: { orderBy: { position: 'asc' }, take: 1 },
                      },
                    },
                  },
                },
              },
            },
            delivery: true,
            store: PUBLIC_STORE_SELECT,
          },
        },
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!order) throw new NotFoundException('Commande introuvable');

    const isCustomer = order.customerId === user.id;
    const isVendorOfSubOrder = order.subOrders.some((so) =>
      user.roles.some(
        (r) =>
          (r.role === RoleName.VENDOR_OWNER || r.role === RoleName.VENDOR_STAFF) &&
          r.scopeId === so.storeId,
      ),
    );
    const isAdmin = user.roles.some(
      (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
    );

    if (!isCustomer && !isVendorOfSubOrder && !isAdmin) {
      throw new ForbiddenException('Accès non autorisé à cette commande');
    }

    const deliveredAt =
      order.subOrders.find((so) => so.delivery?.deliveredAt)?.delivery?.deliveredAt ??
      order.statusHistory.find((h) => h.toStatus === 'DELIVERED')?.createdAt ??
      order.paymentTransactions.find((t) => t.status === 'SUCCESS')?.confirmedAt ??
      order.createdAt;
    const disputeEligibility = evaluateCustomerDisputeEligibility({
      isCustomer: isCustomer && !isVendorOfSubOrder,
      customerCity: order.deliveryAddress?.ville ?? order.deliveryAddress?.commune ?? null,
      vendorCities: order.subOrders.map((so) => so.store.city ?? null),
      referenceDate: deliveredAt,
    });

    const formatted = this.formatOrderSummary(order);
    const reminderDisabledMap =
      isAdmin || isCustomer ? await this.getPaymentReminderDisabledMap([order.id]) : new Map<string, boolean>();
    const paymentReminderDisabled = reminderDisabledMap.get(order.id) ?? false;

    if (isAdmin) return { ...formatted, paymentReminderDisabled, disputeEligibility };

    if (isCustomer) {
      return {
        ...formatted,
        paymentReminderDisabled,
        disputeEligibility,
        subOrders: formatted.subOrders.map(withoutCommission),
      };
    }

    const myStoreIds = new Set(
      user.roles
        .filter((r) => (r.role === RoleName.VENDOR_OWNER || r.role === RoleName.VENDOR_STAFF) && r.scopeId)
        .map((r) => r.scopeId),
    );
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      currency: order.currency,
      createdAt: order.createdAt,
      subOrders: formatted.subOrders.filter((so: any) => myStoreIds.has(so.storeId)),
    };
  }

  async payOrder(
    user: AuthenticatedUser,
    orderId: string,
    dto: { methodCode: PaymentMethodCode; phoneNumber?: string },
  ) {
    const result = await this.payments.initiatePayment(user, {
      orderId,
      methodCode: dto.methodCode,
      phoneNumber: dto.phoneNumber,
    });

    const refreshed = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        paymentTransactions: { where: { status: 'SUCCESS' }, orderBy: { createdAt: 'desc' }, take: 1 },
        subOrders: {
          include: {
            items: {
              include: {
                variant: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        title: true,
                        productType: true,
                        digitalFileName: true,
                        digitalFileSize: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    return {
      ...result,
      digitalDownloads: refreshed ? this.buildDigitalDownloadsForOrder(refreshed) : [],
    };
  }

  async releaseEscrow(user: AuthenticatedUser, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { subOrders: { include: { store: true } } },
    });
    if (!order) throw new NotFoundException('Commande introuvable');
    if (order.customerId !== user.id) {
      throw new ForbiddenException("Cette commande ne vous appartient pas");
    }

    const openDispute = await this.prisma.dispute.findFirst({
      where: {
        orderId,
        status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
      },
    });
    if (openDispute) {
      throw new BadRequestException('Un litige est ouvert sur cette commande : libération impossible.');
    }

    const now = new Date();
    const releasableSubOrderIds = order.subOrders
      .filter((so) => !so.store.payoutBlocked)
      .map((so) => so.id);

    await this.prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: orderId }, data: { status: 'DELIVERED' } });
      await tx.orderSubOrder.updateMany({ where: { orderId }, data: { status: 'DELIVERED' } });
      if (releasableSubOrderIds.length > 0) {
        await tx.walletTransaction.updateMany({
          where: {
            referenceType: 'ORDER_PAYOUT',
            referenceId: { in: releasableSubOrderIds },
            status: 'LOCKED',
          },
          data: { status: 'AVAILABLE', availableAt: now },
        });
      }
      await tx.orderStatusHistory.create({
        data: {
          orderId,
          fromStatus: order.status,
          toStatus: 'DELIVERED',
          changedByUserId: user.id,
          note: 'Réception confirmée par l’acheteur — fonds séquestre libérés au vendeur',
        },
      });
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'order.release_escrow',
      entityType: 'Order',
      entityId: orderId,
      afterState: { releasableSubOrderIds },
    });

    return { released: true, orderId };
  }

  async getOrderInvoice(user: AuthenticatedUser, orderId: string): Promise<OfficialInvoicePayload> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        customer: { select: { id: true, fullName: true, phone: true, email: true } },
        deliveryAddress: true,
        paymentTransactions: { orderBy: { createdAt: 'desc' }, take: 1 },
        subOrders: {
          include: {
            store: PUBLIC_STORE_SELECT,
            items: {
              include: {
                variant: {
                  include: {
                    product: {
                      select: {
                        id: true,
                        title: true,
                        productType: true,
                        digitalFileName: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!order) throw new NotFoundException('Commande introuvable');

    const isCustomer = order.customerId === user.id;
    const isAdmin = user.roles.some(
      (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
    );
    if (!isCustomer && !isAdmin) {
      throw new ForbiddenException('Seul l’acheteur ou un administrateur peut télécharger la facture complète');
    }

    const latestRate = await this.prisma.exchangeRate.findFirst({
      where: { fromCurrency: 'USD', toCurrency: 'CDF' },
      orderBy: { effectiveFrom: 'desc' },
    });
    const pricingSetting =
      (await this.prisma.platformSetting.findUnique({ where: { key: 'vendor_pricing' } })) ??
      (await this.prisma.platformSetting.findUnique({ where: { key: 'platform_pricing' } }));
    const configuredFeePct = Number(
      (pricingSetting?.value as { paymentTransactionFeePercent?: number } | null)
        ?.paymentTransactionFeePercent ?? 0,
    );

    const latestPayment = order.paymentTransactions[0];
    const itemsSubtotalUsd = Number(order.subtotal ?? 0);
    const deliveryFeeUsd = Number(order.shippingFee ?? 0);
    const baseTotal = itemsSubtotalUsd + deliveryFeeUsd;
    const txAmount = latestPayment
      ? Number(latestPayment.amount)
      : order.chargedTotal
      ? Number(order.chargedTotal)
      : undefined;
    const txFeeAmount =
      txAmount !== undefined && txAmount > baseTotal ? Number((txAmount - baseTotal).toFixed(2)) : undefined;

    const items = order.subOrders.flatMap((so) =>
      so.items.map((item) => {
        const attrs =
          item.variant.attributes && typeof item.variant.attributes === 'object'
            ? (item.variant.attributes as Record<string, unknown>)
            : null;
        const variantParts = [attrs?.color, attrs?.size, attrs?.capacity]
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
        return {
          title: item.variant.product.title,
          storeName: so.store.storeName,
          variantLabel: variantParts.length > 0 ? variantParts.join(' · ') : item.variant.sku,
          productType: item.variant.product.productType,
          quantity: item.quantity,
          unitPriceUsd: Number(item.unitPrice),
          totalPriceUsd: Number(item.totalPrice),
        };
      }),
    );

    const isPaid = this.isOrderPaid(order);
    const digitalDownloads = this.buildDigitalDownloadsForOrder(order).map((d) => ({
      title: d.title,
      fileName: d.fileName,
    }));

    return buildOfficialInvoicePayload({
      orderId: order.id,
      orderNumber: order.orderNumber,
      orderStatus: order.status,
      currency: order.currency,
      createdAt: order.createdAt,
      paidAt: order.paidAt ?? latestPayment?.confirmedAt ?? null,
      subtotalUsd: itemsSubtotalUsd,
      deliveryFeeUsd,
      transactionFeePercent:
        (order.paymentMethodCode || latestPayment?.methodCode) === 'CASH_ON_DELIVERY'
          ? 0
          : order.transactionFeePercent !== null && order.transactionFeePercent !== undefined
          ? Number(order.transactionFeePercent)
          : configuredFeePct,
      transactionFeeAmountUsd: txFeeAmount,
      chargedTotalUsd: txAmount,
      exchangeRateUsdToCdf: latestPayment?.exchangeRateApplied
        ? Number(latestPayment.exchangeRateApplied)
        : latestRate
        ? Number(latestRate.rate)
        : 2850,
      isPaid,
      paymentMethodCode: order.paymentMethodCode || latestPayment?.methodCode || null,
      providerReference: order.paymentRef || latestPayment?.providerReference || null,
      buyer: {
        id: order.customer.id,
        fullName: order.customer.fullName,
        phone: order.customer.phone,
        email: order.customer.email,
      },
      deliveryAddress: order.deliveryAddress
        ? {
            commune: order.deliveryAddress.commune,
            quartier: order.deliveryAddress.quartier,
            ville: order.deliveryAddress.ville,
            referencePoint: order.deliveryAddress.referencePoint,
          }
        : null,
      stores: order.subOrders.map((so) => ({
        storeId: so.storeId,
        storeName: so.store.storeName,
        subtotalUsd: Number(so.subtotal),
      })),
      items,
      digitalDownloads: digitalDownloads.length > 0 ? digitalDownloads : undefined,
    });
  }

  async updateSubOrderStatus(
    user: AuthenticatedUser,
    subOrderId: string,
    dto: UpdateSubOrderStatusDto,
  ) {
    if (dto.status === 'DELIVERED') {
      throw new BadRequestException(
        'Le statut "DELIVERED" ne peut être déclenché que par une preuve de livraison confirmée (module livraison)',
      );
    }

    const subOrder = await this.prisma.orderSubOrder.findUnique({
      where: { id: subOrderId },
      include: { store: true, order: true },
    });
    if (!subOrder) throw new NotFoundException('Sous-commande introuvable');
    const isStaff = user.roles.some(
      (r) => r.role === RoleName.VENDOR_STAFF && r.scopeId === subOrder.storeId,
    );
    if (subOrder.store.ownerId !== user.id && !isStaff) {
      throw new ForbiddenException("Vous n'êtes pas membre autorisé de cette boutique");
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const so = await tx.orderSubOrder.update({
        where: { id: subOrderId },
        data: { status: dto.status },
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId: subOrder.orderId,
          fromStatus: subOrder.order.status,
          toStatus: subOrder.order.status,
          changedByUserId: user.id,
          note: `Sous-commande ${subOrder.store.storeName} : ${dto.status}${dto.note ? ' — ' + dto.note : ''}`,
        },
      });

      return so;
    });

    await this.notifications.notifyUser({
      userId: subOrder.order.customerId,
      type: 'order.suborder_status',
      title: `Commande ${subOrder.order.orderNumber} · ${dto.status}`,
      body: `${subOrder.store.storeName} a mis à jour votre commande : ${dto.status}${dto.note ? ` — ${dto.note}` : ''}.`,
      data: { orderId: subOrder.orderId, orderNumber: subOrder.order.orderNumber, subOrderId },
    }).catch(() => {});

    return updated;
  }

  /**
   * Libère le stock des commandes PENDING_PAYMENT expirées sans aucune
   * transaction Mobile Money / Carte en cours (PENDING) ou réussie (SUCCESS).
   */
  async releaseExpiredPendingOrders(admin: AuthenticatedUser, maxAgeHours = 24) {
    const safeHours = Math.max(1, Math.min(720, Math.floor(Number(maxAgeHours) || 24)));
    const cutoff = new Date(Date.now() - safeHours * 60 * 60 * 1000);

    const staleOrders = await this.prisma.order.findMany({
      where: {
        status: 'PENDING_PAYMENT',
        createdAt: { lt: cutoff },
        paymentTransactions: { none: { status: { in: ['PENDING', 'SUCCESS'] } } },
      },
      include: {
        subOrders: {
          include: {
            items: {
              include: {
                variant: { include: { product: { select: { id: true, productType: true } } } },
              },
            },
          },
        },
      },
      take: 100,
    });

    const cancelledOrderNumbers: string[] = [];
    let restoredUnits = 0;

    for (const order of staleOrders) {
      const done = await this.prisma.$transaction(async (tx) => {
        const transitioned = await tx.order.updateMany({
          where: { id: order.id, status: 'PENDING_PAYMENT' },
          data: { status: 'CANCELLED' },
        });
        if (transitioned.count === 0) return false;

        for (const so of order.subOrders) {
          for (const item of so.items) {
            if (item.variant.product.productType !== 'PHYSICAL') continue;
            const updatedVariant = await tx.productVariant.update({
              where: { id: item.productVariantId },
              data: { stockQty: { increment: item.quantity } },
              select: { stockQty: true },
            });
            restoredUnits += item.quantity;
            await tx.productStockMovement.create({
              data: {
                productId: item.variant.productId,
                variantId: item.productVariantId,
                actorUserId: admin.id,
                movementType: 'ORDER_CANCELLED',
                quantityDelta: item.quantity,
                quantityBefore: updatedVariant.stockQty - item.quantity,
                quantityAfter: updatedVariant.stockQty,
                referenceId: order.id,
                note: `Stock libéré (commande expirée ${order.orderNumber})`,
              },
            });
          }
        }

        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: 'PENDING_PAYMENT',
            toStatus: 'CANCELLED',
            changedByUserId: admin.id,
            note: `Expiration après ${safeHours}h sans paiement en cours`,
          },
        });
        return true;
      });

      if (done) {
        cancelledOrderNumbers.push(order.orderNumber);
      }
    }

    if (cancelledOrderNumbers.length > 0) {
      await this.audit.log({
        actorUserId: admin.id,
        action: 'orders.reconcile_expired',
        entityType: 'Order',
        entityId: cancelledOrderNumbers[0],
        afterState: { count: cancelledOrderNumbers.length, restoredUnits, maxAgeHours: safeHours },
      });
    }

    return {
      cancelledCount: cancelledOrderNumbers.length,
      restoredUnits,
      maxAgeHours: safeHours,
      cancelledOrderNumbers,
    };
  }

  /**
   * Permet uniquement au client propriétaire de désactiver (ou réactiver)
   * les rappels hebdomadaires de paiement pour cette unique commande.
   */
  async setPaymentReminderPreference(
    user: AuthenticatedUser,
    orderId: string,
    disabled: boolean,
  ) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { id: true, orderNumber: true, customerId: true, status: true },
    });
    if (!order) throw new NotFoundException('Commande introuvable');
    if (order.customerId !== user.id) {
      throw new ForbiddenException('Vous ne pouvez modifier que les rappels de vos propres commandes.');
    }

    await this.audit.log({
      actorUserId: user.id,
      action: PAYMENT_REMINDER_AUDIT_ACTION,
      entityType: 'Order',
      entityId: order.id,
      afterState: {
        disabled: Boolean(disabled),
        orderNumber: order.orderNumber,
        updatedAt: new Date().toISOString(),
      },
    });

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentReminderDisabled: Boolean(disabled),
    };
  }

  /**
   * Envoie une notification de rappel aux clients ayant une commande impayée
   * depuis au moins 7 jours (puis chaque semaine), jusqu'au paiement ou à la
   * désactivation explicite du rappel pour cette unique commande.
   */
  async processPendingPaymentReminders(now = new Date()) {
    if (this.reminderSweepRunning) {
      return { checked: 0, sent: 0, skipped: true };
    }
    this.reminderSweepRunning = true;

    try {
      const cutoff = new Date(now.getTime() - PAYMENT_REMINDER_INTERVAL_MS);
      const pendingOrders = await this.prisma.order.findMany({
        where: {
          status: 'PENDING_PAYMENT',
          paidAt: null,
          createdAt: { lte: cutoff },
          paymentTransactions: { none: { status: 'SUCCESS' } },
        },
        select: {
          id: true,
          orderNumber: true,
          customerId: true,
          status: true,
          paidAt: true,
          total: true,
          chargedTotal: true,
          currency: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
        take: 200,
      });

      if (pendingOrders.length === 0) {
        return { checked: 0, sent: 0, skipped: false };
      }

      const orderIds = pendingOrders.map((o) => o.id);
      const customerIds = Array.from(new Set(pendingOrders.map((o) => o.customerId)));

      const [disabledMap, recentNotifications] = await Promise.all([
        this.getPaymentReminderDisabledMap(orderIds),
        this.prisma.notification.findMany({
          where: {
            userId: { in: customerIds },
            type: PAYMENT_REMINDER_NOTIFICATION_TYPE,
            createdAt: { gt: cutoff },
          },
          select: { data: true, createdAt: true },
        }),
      ]);

      const lastSentMap = extractLatestReminderDates(recentNotifications);
      let sent = 0;

      for (const order of pendingOrders) {
        const eligible = isOrderEligibleForPaymentReminder({
          status: order.status,
          paidAt: order.paidAt,
          hasSuccessfulPayment: false,
          createdAt: order.createdAt,
          reminderDisabled: disabledMap.get(order.id) ?? false,
          lastReminderSentAt: lastSentMap.get(order.id) ?? null,
          now,
        });
        if (!eligible) continue;

        // Double vérification ciblée en base contre les envois concurrents (multi-instances)
        const alreadySentRecently = await this.prisma.notification.findFirst({
          where: {
            userId: order.customerId,
            type: PAYMENT_REMINDER_NOTIFICATION_TYPE,
            createdAt: { gt: cutoff },
            data: { path: ['orderId'], equals: order.id },
          },
          select: { id: true },
        });
        if (alreadySentRecently) continue;

        const latestPref = await this.prisma.auditLog.findFirst({
          where: {
            entityType: 'Order',
            entityId: order.id,
            action: PAYMENT_REMINDER_AUDIT_ACTION,
          },
          orderBy: { createdAt: 'desc' },
          select: { afterState: true },
        });
        if ((latestPref?.afterState as { disabled?: unknown } | null)?.disabled === true) continue;

        const rawAmount = Number(order.chargedTotal ?? order.total ?? 0);
        const amountLabel =
          order.currency === 'CDF'
            ? `${Math.round(rawAmount).toLocaleString('fr-FR')} FC`
            : `$${rawAmount.toFixed(2)}`;
        const delayLabel = formatReminderDelayLabel(order.createdAt, now);

        await this.notifications.notifyUser({
          userId: order.customerId,
          type: PAYMENT_REMINDER_NOTIFICATION_TYPE,
          title: `Rappel de paiement · ${order.orderNumber}`,
          body: `Votre commande ${order.orderNumber} (${amountLabel}) est en attente de paiement depuis ${delayLabel}. Payez-la dans Mes commandes ou désactivez ce rappel uniquement pour cette commande.`,
          data: {
            orderId: order.id,
            orderNumber: order.orderNumber,
            route: '/orders',
          },
          skipAiRewrite: true,
          recipientRole: 'CLIENT',
        });
        sent += 1;
      }

      if (sent > 0) {
        this.logger.log(`Rappels de paiement hebdomadaires envoyés : ${sent}/${pendingOrders.length}`);
      }
      return { checked: pendingOrders.length, sent, skipped: false };
    } catch (err) {
      this.logger.warn(`Échec de l'envoi des rappels de paiement : ${String(err)}`);
      return { checked: 0, sent: 0, skipped: false };
    } finally {
      this.reminderSweepRunning = false;
    }
  }
}
