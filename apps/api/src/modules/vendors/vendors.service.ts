import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { RoleName, StoreStatus, Currency } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { AssistantService } from '../assistant/assistant.service';
import { FinanceService } from '../finance/finance.service';
import { MaishaPayService } from '../payments/maishapay.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { CreateStoreDto } from './dto/create-store.dto';
import { UpdateStoreDto } from './dto/update-store.dto';
import { ReviewStoreDto } from './dto/review-store.dto';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import {
  getStoreDeliveryConfigKey,
  parseExactFixedDeliveryFee,
  parseStoreDeliveryConfig,
  toPublicStoreDeliverySummary,
  type StoreDeliveryConfig,
} from './store-delivery-config.helper';

@Injectable()
export class VendorsService {
  private readonly logger = new Logger(VendorsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsGateway,
    private readonly finance: FinanceService,
    private readonly maishaPay: MaishaPayService,
    private readonly assistant: AssistantService,
  ) {}

  private getServiceFee(
    pricing: { servicePhysicalFeeUsd: number; serviceDigitalFeeUsd: number; servicePrestationFeeUsd: number },
    service: 'PHYSICAL' | 'DIGITAL' | 'SERVICE',
  ): number {
    if (service === 'DIGITAL') return Number(pricing.serviceDigitalFeeUsd ?? 0);
    if (service === 'SERVICE') return Number(pricing.servicePrestationFeeUsd ?? 0);
    return Number(pricing.servicePhysicalFeeUsd ?? 0);
  }

  private async getStoreServiceConfig(storeId: string): Promise<{
    enabledServices: ('PHYSICAL' | 'DIGITAL' | 'SERVICE')[];
    serviceFeesPaidUsd: Record<string, number>;
    isTransportAgency: boolean;
    transportDestinations: any[];
    immediateWithdrawalEnabled: boolean;
  }> {
    const [svcSetting, transportSetting, immediateSetting] = await Promise.all([
      this.prisma.platformSetting.findUnique({ where: { key: `store_services:${storeId}` } }),
      this.prisma.platformSetting.findUnique({ where: { key: `store_transport:${storeId}` } }),
      this.prisma.platformSetting.findUnique({ where: { key: `store_immediate_withdrawal:${storeId}` } }),
    ]);
    const raw = (svcSetting?.value as any) ?? null;
    const tRaw = (transportSetting?.value as any) ?? null;
    const iRaw = (immediateSetting?.value as any) ?? null;
    return {
      enabledServices:
        raw && Array.isArray(raw.enabledServices) ? raw.enabledServices : ['PHYSICAL'],
      serviceFeesPaidUsd: raw?.serviceFeesPaidUsd ?? {},
      isTransportAgency: Boolean(tRaw?.isTransportAgency),
      transportDestinations: Array.isArray(tRaw?.transportDestinations)
        ? tRaw.transportDestinations
        : [],
      immediateWithdrawalEnabled: Boolean(iRaw?.enabled),
    };
  }

  /**
   * Un vendeur achète une ou plusieurs boutiques en choisissant un ou plusieurs
   * services payants (Bien physique, Livre/Document, Service) configurés par l'admin.
   */
  async createStore(user: AuthenticatedUser, dto: CreateStoreDto) {
    const existingSlug = await this.prisma.vendorStore.findUnique({ where: { slug: dto.slug } });
    if (existingSlug) {
      throw new ConflictException('Ce slug de boutique est déjà utilisé');
    }

    const enabledServices: ('PHYSICAL' | 'DIGITAL' | 'SERVICE')[] =
      dto.enabledServices && dto.enabledServices.length > 0
        ? Array.from(new Set(dto.enabledServices))
        : ['PHYSICAL'];

    const pricing = await this.finance.getPlatformPricing();
    const serviceFeesPaidUsd: Record<string, number> = {};
    let modulesFeeUsd = 0;
    for (const svc of enabledServices) {
      const fee = this.getServiceFee(pricing, svc);
      serviceFeesPaidUsd[svc] = fee;
      modulesFeeUsd += fee;
    }

    const creationFeeUsd = Number((pricing.storeCreationFeeUsd + modulesFeeUsd).toFixed(2));
    let paymentRef: string | undefined;

    if (creationFeeUsd > 0) {
      const payment = await this.maishaPay.initiatePayment({
        orderId: `store-${dto.slug}-${Date.now()}`,
        amount: creationFeeUsd,
        currency: 'USD',
        methodCode: dto.paymentMethod ?? 'MOBILE_MONEY_MPESA',
        customerPhone: dto.customerPhone,
        description: `Achat boutique ZandoGo : ${dto.storeName} (${enabledServices.join(', ')})`,
      });
      paymentRef = payment.providerReference;
    }

    const store = await this.prisma.$transaction(async (tx) => {
      const created = await tx.vendorStore.create({
        data: {
          ownerId: user.id,
          storeName: dto.storeName,
          slug: dto.slug,
          description: dto.description,
          city: dto.city?.trim() || null,
          province: dto.province?.trim() || null,
          country: dto.country?.trim() || null,
          fulfillmentMode: dto.fulfillmentMode ?? 'SELF_SHIP',
          commissionRate: pricing.defaultCommissionPercent,
          status: StoreStatus.PENDING,
        },
      });

      await tx.userRole.create({
        data: { userId: user.id, role: RoleName.VENDOR_OWNER, scopeId: created.id },
      });

      await tx.platformSetting.upsert({
        where: { key: `store_services:${created.id}` },
        update: { value: { enabledServices, serviceFeesPaidUsd } as any, updatedBy: user.id },
        create: {
          key: `store_services:${created.id}`,
          value: { enabledServices, serviceFeesPaidUsd } as any,
          updatedBy: user.id,
        },
      });

      if (dto.isTransportAgency || (dto.transportDestinations && dto.transportDestinations.length > 0)) {
        await tx.platformSetting.upsert({
          where: { key: `store_transport:${created.id}` },
          update: {
            value: {
              isTransportAgency: Boolean(dto.isTransportAgency),
              transportDestinations: dto.transportDestinations ?? [],
            } as any,
            updatedBy: user.id,
          },
          create: {
            key: `store_transport:${created.id}`,
            value: {
              isTransportAgency: Boolean(dto.isTransportAgency),
              transportDestinations: dto.transportDestinations ?? [],
            } as any,
            updatedBy: user.id,
          },
        });
      }

      return created;
    });

    if (dto.customerPhone) {
      const smsFallback = paymentRef
        ? `Demande boutique "${store.storeName}" reçue. Paiement lancé, réf ${paymentRef}; activation en attente de validation.`
        : `Demande boutique "${store.storeName}" reçue; activation en attente de validation.`;
      const smsResult = await this.assistant.sendContextualSms({
        to: dto.customerPhone,
        notificationKey: 'STORE_REQUEST_CREATED_VENDOR',
        scenario: 'STORE_CREATED_OR_SERVICE',
        recipientRole: 'VENDOR',
        recipientName: user.fullName,
        facts: {
          storeName: store.storeName,
          amountUsd: `${creationFeeUsd}$`,
          paymentStatus: paymentRef ? 'Paiement lancé, confirmation en attente' : 'Aucun frais de création',
          storeStatus: 'En attente de validation',
          modules: enabledServices.join(', '),
        },
        requiredTokens: [
          store.storeName,
          ...(paymentRef ? [paymentRef] : []),
          'en attente de validation',
        ],
        fallbackText: smsFallback,
      });
      if (smsResult.sent) {
        this.logger.log(`SMS de création boutique accepté par le fournisseur (${smsResult.status}).`);
      } else {
        this.logger.warn(`SMS de création boutique non accepté (${smsResult.status}).`);
      }
    }

    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.create',
      entityType: 'VendorStore',
      entityId: store.id,
      afterState: {
        storeName: store.storeName,
        slug: store.slug,
        status: store.status,
        enabledServices,
        isTransportAgency: Boolean(dto.isTransportAgency),
        transportDestinations: dto.transportDestinations ?? [],
        feePaidUsd: creationFeeUsd,
        paymentRef,
      },
    });

    await this.notifications.notifyAdmins(
      {
        type: 'vendor_store.created',
        title: `Nouvelle boutique à valider · ${store.storeName}`,
        body: `Modules : ${enabledServices.join(', ')}${creationFeeUsd > 0 ? ` · Frais : $${String(creationFeeUsd)}` : ''}.`,
        data: { storeId: store.id, ownerId: user.id },
      },
      user.id,
    );

    return {
      ...store,
      enabledServices,
      serviceFeesPaidUsd,
      isTransportAgency: Boolean(dto.isTransportAgency),
      transportDestinations: dto.transportDestinations ?? [],
      immediateWithdrawalEnabled: false,
      creationFeeUsd,
      paymentRef,
    };
  }

  async getMyStores(user: AuthenticatedUser) {
    const staffScopeIds = user.roles
      .filter((r) => (r.role === RoleName.VENDOR_STAFF || r.role === RoleName.VENDOR_OWNER) && r.scopeId)
      .map((r) => r.scopeId as string);

    const stores = await this.prisma.vendorStore.findMany({
      where: {
        OR: [
          { ownerId: user.id },
          ...(staffScopeIds.length > 0 ? [{ id: { in: staffScopeIds } }] : []),
        ],
      },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(
      stores.map(async (s) => {
        const svc = await this.getStoreServiceConfig(s.id);
        return {
          ...s,
          ...svc,
          userStoreRole: s.ownerId === user.id ? 'OWNER' : 'STAFF',
        };
      }),
    );
  }

  private async assertStoreAccess(user: AuthenticatedUser, storeId: string, requireOwner = false) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');
    const isAdmin = user.roles.some(
      (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
    );
    const isOwner = store.ownerId === user.id;
    const isStaff = user.roles.some(
      (r) =>
        (r.role === RoleName.VENDOR_STAFF || r.role === RoleName.VENDOR_OWNER) &&
        r.scopeId === storeId,
    );
    if (requireOwner) {
      if (!isOwner && !isAdmin) {
        throw new ForbiddenException('Action réservée au propriétaire de la boutique');
      }
    } else if (!isOwner && !isStaff && !isAdmin) {
      throw new ForbiddenException("Vous n'avez pas accès à cette boutique");
    }
    return store;
  }

  /** Liste complète des boutiques pour la console admin (avec config services, solde USD et nombre de commandes) */
  async listAllStoresForAdmin() {
    const stores = await this.prisma.vendorStore.findMany({
      include: {
        owner: { select: { id: true, fullName: true, email: true, phone: true } },
        _count: { select: { subOrders: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const wallets = await this.prisma.wallet.findMany({
      where: { ownerType: 'VENDOR', currency: Currency.USD },
      select: { ownerId: true, balance: true },
    });
    const balanceByStore = new Map(wallets.map((w) => [w.ownerId, Number(w.balance)]));

    return Promise.all(
      stores.map(async (s) => {
        const svc = await this.getStoreServiceConfig(s.id);
        return {
          ...s,
          ...svc,
          commissionRate: Number(s.commissionRate ?? 5),
          balanceUsd: balanceByStore.get(s.id) ?? 0,
          totalOrders: s._count.subOrders,
        };
      }),
    );
  }

  /** File d'attente admin : boutiques à valider, les plus anciennes d'abord */
  async listPendingStores() {
    return this.prisma.vendorStore.findMany({
      where: { status: StoreStatus.PENDING },
      include: { owner: { select: { id: true, fullName: true, email: true, phone: true } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  async listPublicStores() {
    const stores = await this.prisma.vendorStore.findMany({
      where: { status: StoreStatus.ACTIVE },
      select: {
        id: true,
        storeName: true,
        slug: true,
        description: true,
        city: true,
        province: true,
        country: true,
        logoUrl: true,
        isCertified: true,
        _count: { select: { products: { where: { status: 'ACTIVE' } } } },
      },
      orderBy: [{ isCertified: 'desc' }, { storeName: 'asc' }],
      take: 100,
    });
    if (!stores.length) return [];

    const settings = await this.prisma.platformSetting.findMany({
      where: { key: { in: stores.map((store) => `store_transport:${store.id}`) } },
      select: { key: true, value: true },
    });
    const transportByStoreId = new Map(
      settings.map((setting) => [setting.key.slice('store_transport:'.length), setting.value as any]),
    );

    return stores.map((store) => {
      const transport = transportByStoreId.get(store.id);
      const { _count, ...publicStore } = store;
      return {
        ...publicStore,
        productCount: store._count.products,
        isTransportAgency: Boolean(transport?.isTransportAgency),
        transportDestinations: Array.isArray(transport?.transportDestinations)
          ? transport.transportDestinations
          : [],
      };
    });
  }

  async getStoreById(storeId: string, requester?: AuthenticatedUser) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) {
      throw new NotFoundException('Boutique introuvable');
    }

    const isOwner = requester?.id === store.ownerId;
    const isStaff = requester?.roles.some(
      (r) => r.role === RoleName.VENDOR_STAFF && r.scopeId === storeId,
    );
    const isAdmin = requester?.roles.some(
      (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
    );

    if (store.status !== StoreStatus.ACTIVE && !isOwner && !isStaff && !isAdmin) {
      throw new NotFoundException('Boutique introuvable');
    }

    const [svc, deliverySetting] = await Promise.all([
      this.getStoreServiceConfig(storeId),
      this.prisma.platformSetting.findUnique({ where: { key: getStoreDeliveryConfigKey(storeId) } }),
    ]);
    const parsedDeliveryConfig = parseStoreDeliveryConfig(deliverySetting?.value);
    if (!isOwner && !isStaff && !isAdmin) {
      const { commissionRate: _hiddenRate, payoutBlockReason: _hiddenReason, ...publicStore } =
        store;
      return {
        ...publicStore,
        ...svc,
        deliveryConfig: toPublicStoreDeliverySummary(parsedDeliveryConfig),
      };
    }

    return {
      ...store,
      ...svc,
      deliveryConfig: parsedDeliveryConfig,
      userStoreRole: isOwner ? 'OWNER' : isStaff ? 'STAFF' : undefined,
    };
  }

  async activateStoreService(
    user: AuthenticatedUser,
    storeId: string,
    payload: {
      service: 'PHYSICAL' | 'DIGITAL' | 'SERVICE';
      paymentMethod?: string;
      customerPhone?: string;
    },
  ) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');
    if (store.ownerId !== user.id) {
      throw new ForbiddenException("Vous n'êtes pas propriétaire de cette boutique");
    }

    const validServices = ['PHYSICAL', 'DIGITAL', 'SERVICE'];
    if (!validServices.includes(payload.service)) {
      throw new BadRequestException('Module de service invalide');
    }

    const current = await this.getStoreServiceConfig(storeId);
    if (current.enabledServices.includes(payload.service)) {
      return {
        store: { ...store, ...current },
        activatedService: payload.service,
        feeUsd: 0,
      };
    }

    const pricing = await this.finance.getPlatformPricing();
    const feeUsd = this.getServiceFee(pricing, payload.service);
    const payment = await this.maishaPay.initiatePayment({
      orderId: `svc-${storeId}-${payload.service}-${Date.now()}`,
      amount: feeUsd,
      currency: 'USD',
      methodCode: payload.paymentMethod ?? 'MOBILE_MONEY_MPESA',
      customerPhone: payload.customerPhone,
      description: `Activation module ${payload.service} sur ${store.storeName}`,
    });

    const nextEnabled = [...current.enabledServices, payload.service];
    const nextFees = { ...current.serviceFeesPaidUsd, [payload.service]: feeUsd };

    await this.prisma.platformSetting.upsert({
      where: { key: `store_services:${storeId}` },
      update: { value: { enabledServices: nextEnabled, serviceFeesPaidUsd: nextFees } as any, updatedBy: user.id },
      create: {
        key: `store_services:${storeId}`,
        value: { enabledServices: nextEnabled, serviceFeesPaidUsd: nextFees } as any,
        updatedBy: user.id,
      },
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.activate_service',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { service: payload.service, feeUsd, paymentRef: payment.providerReference },
    });

    return {
      store: { ...store, enabledServices: nextEnabled, serviceFeesPaidUsd: nextFees },
      activatedService: payload.service,
      feeUsd,
      paymentRef: payment.providerReference,
    };
  }

  async updateStore(user: AuthenticatedUser, storeId: string, dto: UpdateStoreDto) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) {
      throw new NotFoundException('Boutique introuvable');
    }
    if (store.ownerId !== user.id) {
      throw new ForbiddenException("Vous n'êtes pas propriétaire de cette boutique");
    }

    const { isTransportAgency, transportDestinations, ...storeColumns } = dto;
    const updated = await this.prisma.vendorStore.update({
      where: { id: storeId },
      data: storeColumns,
    });

    if (isTransportAgency !== undefined || transportDestinations !== undefined) {
      const currentCfg = await this.getStoreServiceConfig(storeId);
      await this.prisma.platformSetting.upsert({
        where: { key: `store_transport:${storeId}` },
        update: {
          value: {
            isTransportAgency: isTransportAgency ?? currentCfg.isTransportAgency,
            transportDestinations: transportDestinations ?? currentCfg.transportDestinations,
          } as any,
          updatedBy: user.id,
        },
        create: {
          key: `store_transport:${storeId}`,
          value: {
            isTransportAgency: Boolean(isTransportAgency),
            transportDestinations: transportDestinations ?? [],
          } as any,
          updatedBy: user.id,
        },
      });
    }

    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.update',
      entityType: 'VendorStore',
      entityId: storeId,
      beforeState: store,
      afterState: updated,
    });

    const finalCfg = await this.getStoreServiceConfig(storeId);
    return { ...updated, ...finalCfg };
  }

  async subscribeMonthlyAd(user: AuthenticatedUser, storeId: string, plan: string) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');
    if (store.ownerId !== user.id) {
      throw new ForbiddenException("Vous n'êtes pas propriétaire de cette boutique");
    }

    const pricing = await this.finance.getPlatformPricing();
    const normalizedPlan = plan === 'ESSENTIAL_29' ? 'ESSENTIAL_29' : 'PRO_CAROUSEL_59';
    const feeUsd =
      normalizedPlan === 'ESSENTIAL_29'
        ? pricing.adEssentialMonthlyFeeUsd
        : pricing.adProCarouselMonthlyFeeUsd;

    const payment = await this.maishaPay.initiatePayment({
      orderId: `ad-${storeId}-${Date.now()}`,
      amount: feeUsd,
      currency: 'USD',
      methodCode: 'MOBILE_MONEY_MPESA',
      description: `Publicité mensuelle ZandoGo (${normalizedPlan})`,
    });

    const until = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const updated = await this.prisma.vendorStore.update({
      where: { id: storeId },
      data: {
        hasMonthlyAd: true,
        monthlyAdPlan: normalizedPlan,
        monthlyAdUntil: until,
      },
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.subscribe_ad',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { plan: normalizedPlan, feeUsd, paymentRef: payment.providerReference },
    });

    return { store: updated, paymentRef: payment.providerReference, feeUsd, plan: normalizedPlan };
  }

  async subscribeCertification(user: AuthenticatedUser, storeId: string, billing: string) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');
    if (store.ownerId !== user.id) {
      throw new ForbiddenException("Vous n'êtes pas propriétaire de cette boutique");
    }

    const pricing = await this.finance.getPlatformPricing();
    const isQuarterly = billing === 'QUARTERLY';
    const feeUsd = isQuarterly
      ? pricing.certificationQuarterlyFeeUsd
      : pricing.certificationMonthlyFeeUsd;
    const days = isQuarterly ? 90 : 30;

    const payment = await this.maishaPay.initiatePayment({
      orderId: `cert-${storeId}-${Date.now()}`,
      amount: feeUsd,
      currency: 'USD',
      methodCode: 'MOBILE_MONEY_MPESA',
      description: `Certification Vendeur ZandoGo (${isQuarterly ? 'Trimestrielle' : 'Mensuelle'})`,
    });

    const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const updated = await this.prisma.vendorStore.update({
      where: { id: storeId },
      data: {
        isCertified: true,
        certifiedUntil: until,
      },
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.subscribe_certification',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { billing, feeUsd, paymentRef: payment.providerReference },
    });

    return { store: updated, paymentRef: payment.providerReference, feeUsd };
  }

  async setPayoutBlock(
    admin: AuthenticatedUser,
    storeId: string,
    blocked: boolean,
    reason?: string,
  ) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');

    const updated = await this.prisma.vendorStore.update({
      where: { id: storeId },
      data: {
        payoutBlocked: blocked,
        payoutBlockReason: blocked
          ? reason || 'Retraits bloqués suite à un litige client pertinent en cours d’examen.'
          : null,
      },
    });

    const blockFallback =
      updated.payoutBlockReason ??
      `Bonne nouvelle : les retraits Mobile Money / banque pour « ${store.storeName} » sont de nouveau disponibles.`;
    const blockBody = await this.assistant.composeContextualMessage({
      scenario: 'VENDOR_PAYOUT_STATUS',
      channel: 'inapp',
      recipientRole: 'VENDOR',
      facts: {
        storeName: store.storeName,
        payoutBlocked: blocked,
        reason: updated.payoutBlockReason ?? 'Mesure levée',
      },
      requiredTokens: [store.storeName],
      fallbackText: blockFallback,
    });

    await this.notifications.notifyUser({
      userId: store.ownerId,
      type: blocked ? 'vendor_store.payout_blocked' : 'vendor_store.payout_unblocked',
      title: blocked
        ? 'Retraits temporairement suspendus sur votre boutique'
        : 'Retraits réactivés sur votre boutique',
      body: blockBody.text,
      data: { storeId, payoutBlocked: blocked },
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: blocked ? 'vendor_store.payout_block' : 'vendor_store.payout_unblock',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { payoutBlocked: blocked, payoutBlockReason: updated.payoutBlockReason },
    });

    return updated;
  }

  async setImmediateWithdrawal(admin: AuthenticatedUser, storeId: string, enabled: boolean) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');

    await this.prisma.platformSetting.upsert({
      where: { key: `store_immediate_withdrawal:${storeId}` },
      update: { value: { enabled } as any, updatedBy: admin.id },
      create: {
        key: `store_immediate_withdrawal:${storeId}`,
        value: { enabled } as any,
        updatedBy: admin.id,
      },
    });

    const immediateFallback = enabled
      ? `Bonne nouvelle ! Le Super Admin autorise désormais les retraits immédiats sur votre boutique « ${store.storeName} ».`
      : `Bonjour, le délai standard de 48h à compter du paiement s’applique désormais à « ${store.storeName} ».`;
    const immediateBody = await this.assistant.composeContextualMessage({
      scenario: 'VENDOR_PAYOUT_STATUS',
      channel: 'inapp',
      recipientRole: 'VENDOR',
      facts: {
        storeName: store.storeName,
        immediateWithdrawalEnabled: enabled,
      },
      requiredTokens: [store.storeName],
      fallbackText: immediateFallback,
    });

    await this.notifications.notifyUser({
      userId: store.ownerId,
      type: 'vendor_store.immediate_withdrawal',
      title: enabled
        ? 'Retrait immédiat activé sur votre boutique'
        : 'Rétention standard 48h rétablie',
      body: immediateBody.text,
      data: { storeId, immediateWithdrawalEnabled: enabled },
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: 'vendor_store.immediate_withdrawal',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { immediateWithdrawalEnabled: enabled },
    });

    const cfg = await this.getStoreServiceConfig(storeId);
    return { ...store, ...cfg };
  }

  async reviewStore(admin: AuthenticatedUser, storeId: string, dto: ReviewStoreDto) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) {
      throw new NotFoundException('Boutique introuvable');
    }

    if (dto.status === StoreStatus.ACTIVE) {
      const kycApproved = await this.prisma.kycDocument.findFirst({
        where: { userId: store.ownerId, type: 'VENDOR_LICENSE', status: 'APPROVED' },
      });
      if (!kycApproved) {
        throw new BadRequestException(
          "Impossible d'activer la boutique : le KYC vendeur n'est pas encore approuvé",
        );
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const store2 = await tx.vendorStore.update({
        where: { id: storeId },
        data: {
          status: dto.status,
          commissionRate: dto.commissionRate ?? undefined,
        },
      });

      if (dto.status === StoreStatus.ACTIVE) {
        for (const currency of [Currency.USD, Currency.CDF]) {
          await tx.wallet.upsert({
            where: {
              ownerType_ownerId_currency: {
                ownerType: 'VENDOR',
                ownerId: storeId,
                currency,
              },
            },
            update: {},
            create: { ownerType: 'VENDOR', ownerId: storeId, currency, balance: 0 },
          });
        }
      }

      return store2;
    });

    const reviewFallback =
      dto.status === StoreStatus.ACTIVE
        ? `Félicitations ! Votre boutique « ${store.storeName} » est désormais active sur ZandoGo.`
        : dto.note ?? `Mise à jour de votre boutique « ${store.storeName} » : statut ${dto.status}.`;
    const reviewBody = await this.assistant.composeContextualMessage({
      scenario: 'STORE_CREATED_OR_SERVICE',
      channel: 'inapp',
      recipientRole: 'VENDOR',
      facts: {
        storeName: store.storeName,
        status: dto.status,
        note: dto.note,
      },
      requiredTokens: [store.storeName],
      fallbackText: reviewFallback,
    });

    await this.notifications.notifyUser({
      userId: store.ownerId,
      type: 'vendor_store.status_change',
      title:
        dto.status === StoreStatus.ACTIVE
          ? 'Votre boutique est prête sur ZandoGo !'
          : 'Mise à jour de votre boutique',
      body: reviewBody.text,
      data: { storeId, status: dto.status },
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: 'vendor_store.review',
      entityType: 'VendorStore',
      entityId: storeId,
      beforeState: { status: store.status, commissionRate: store.commissionRate },
      afterState: { status: updated.status, commissionRate: updated.commissionRate, note: dto.note },
    });

    return updated;
  }

  async listStoreOrders(user: AuthenticatedUser, storeId: string) {
    await this.assertStoreAccess(user, storeId, false);
    const subOrders = await this.prisma.orderSubOrder.findMany({
      where: { storeId },
      include: {
        order: {
          include: {
            customer: { select: { fullName: true, email: true } },
            deliveryAddress: true,
            paymentTransactions: { where: { status: 'SUCCESS' }, orderBy: { confirmedAt: 'desc' }, take: 1 },
          },
        },
        items: {
          include: {
            variant: { include: { product: { select: { title: true, productType: true } } } },
          },
        },
        delivery: {
          select: {
            id: true,
            status: true,
            agentId: true,
            deliveryOptionCode: true,
            pickupLat: true,
            pickupLng: true,
            dropoffLat: true,
            dropoffLng: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return subOrders.map((so) => {
      const ord = so.order;
      const paidTx = ord.paymentTransactions[0];
      const isPaid =
        Boolean(paidTx) ||
        ['PAID', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(ord.status);
      const paidAt = ord.paidAt ?? paidTx?.confirmedAt ?? null;
      const escrowReleaseAt = paidAt
        ? new Date(new Date(paidAt).getTime() + 48 * 3600 * 1000).toISOString()
        : undefined;
      const hasDigitalItems = so.items.some((it) => it.variant.product.productType === 'DIGITAL');
      const allDigital =
        so.items.length > 0 && so.items.every((it) => it.variant.product.productType === 'DIGITAL');

      return {
        id: so.id,
        orderId: ord.id,
        orderNumber: ord.orderNumber,
        orderStatus: ord.status,
        status: so.status,
        buyerName: ord.customer?.fullName || ord.customer?.email || 'Client ZandoGo',
        destinationCity:
          ord.deliveryAddress?.ville || ord.deliveryAddress?.commune || 'Livraison Numérique / Goma',
        isPaid,
        paidAt: paidAt ? new Date(paidAt).toISOString() : undefined,
        escrowStatus: so.status === 'DELIVERED' ? 'RELEASED_TO_VENDOR' : isPaid ? 'HELD' : undefined,
        escrowReleaseAt,
        total: Number(so.subtotal),
        currency: ord.currency,
        createdAt: so.createdAt.toISOString(),
        deliveryOption: {
          code: ord.deliveryOptionCode,
          name:
            ord.deliveryOptionCode === 'PARTNER_LOGISTICS'
              ? 'Transporteur Partenaire Interurbain'
              : ord.deliveryOptionCode === 'CLICK_AND_COLLECT'
              ? 'Retrait direct en boutique'
              : allDigital
              ? 'Téléchargement numérique instantané'
              : 'Coursier Express Moto',
        },
        vendorMayChooseAgent: ord.vendorMayChooseAgent,
        delivery: so.delivery,
        hasDigitalItems,
        autoFulfilled: allDigital && isPaid,
        items: so.items.map((it) => ({
          id: it.id,
          quantity: it.quantity,
          productTitle: it.variant.product.title,
          unitPrice: Number(it.unitPrice),
          productType: it.variant.product.productType,
        })),
      };
    });
  }

  async updateStoreOrderStatus(
    user: AuthenticatedUser,
    storeId: string,
    subOrderId: string,
    status: 'PROCESSING' | 'SHIPPED',
  ) {
    await this.assertStoreAccess(user, storeId, false);
    const subOrder = await this.prisma.orderSubOrder.findUnique({
      where: { id: subOrderId },
      include: { store: true, order: true },
    });
    if (!subOrder || subOrder.storeId !== storeId) {
      throw new NotFoundException('Sous-commande introuvable dans cette boutique');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const so = await tx.orderSubOrder.update({
        where: { id: subOrderId },
        data: { status },
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId: subOrder.orderId,
          fromStatus: subOrder.order.status,
          toStatus: status === 'SHIPPED' ? 'SHIPPED' : 'PROCESSING',
          changedByUserId: user.id,
          note: `Boutique ${subOrder.store.storeName} : ${status}`,
        },
      });

      if (subOrder.order.status === 'PAID' || subOrder.order.status === 'PROCESSING') {
        await tx.order.update({
          where: { id: subOrder.orderId },
          data: { status: status === 'SHIPPED' ? 'SHIPPED' : 'PROCESSING' },
        });
      }

      return so;
    });

    await this.notifications.notifyUser({
      userId: subOrder.order.customerId,
      type: 'order.suborder_status',
      title: `Commande ${subOrder.order.orderNumber} · ${status}`,
      body: `${subOrder.store.storeName} a mis votre commande au statut : ${status === 'SHIPPED' ? 'Expédiée' : 'En préparation'}.`,
      data: { orderId: subOrder.orderId, orderNumber: subOrder.order.orderNumber, subOrderId },
    }).catch(() => {});

    return updated;
  }

  async updateProductStock(
    user: AuthenticatedUser,
    storeId: string,
    productId: string,
    stockQty: number,
  ) {
    await this.assertStoreAccess(user, storeId, false);
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: { variants: true },
    });
    if (!product || product.storeId !== storeId) {
      throw new NotFoundException('Produit introuvable dans cette boutique');
    }

    const cleanStock = Math.max(0, Math.round(stockQty));
    await this.prisma.$transaction(async (tx) => {
      for (const variant of product.variants) {
        const current = await tx.productVariant.findUniqueOrThrow({
          where: { id: variant.id },
          select: { stockQty: true },
        });
        const updated = await tx.productVariant.update({
          where: { id: variant.id },
          data: { stockQty: cleanStock },
          select: { stockQty: true },
        });
        if (updated.stockQty !== current.stockQty) {
          await tx.productStockMovement.create({
            data: {
              productId,
              variantId: variant.id,
              actorUserId: user.id,
              movementType: 'MANUAL_ADJUSTMENT',
              quantityDelta: updated.stockQty - current.stockQty,
              quantityBefore: current.stockQty,
              quantityAfter: updated.stockQty,
              note: 'Ajustement manuel du stock par la boutique',
            },
          });
        }
      }
      await tx.product.update({
        where: { id: productId },
        data: {
          status:
            cleanStock <= 0 && product.productType === 'PHYSICAL'
              ? 'OUT_OF_STOCK'
              : product.status === 'OUT_OF_STOCK' && cleanStock > 0
              ? 'ACTIVE'
              : product.status,
        },
      });
    });

    return { productId, stockQty: cleanStock };
  }

  async getProductStockHistory(
    user: AuthenticatedUser,
    storeId: string,
    productId: string,
    page = 1,
  ) {
    if (!Number.isInteger(page) || page < 1) {
      throw new BadRequestException('La page d’historique doit être un entier positif.');
    }
    await this.assertStoreAccess(user, storeId, false);
    const product = await this.prisma.product.findFirst({
      where: { id: productId, storeId },
      include: { variants: { select: { id: true, sku: true, attributes: true } } },
    });
    if (!product) throw new NotFoundException('Produit introuvable dans cette boutique');

    const variantIds = product.variants.map((variant) => variant.id);
    const rows = variantIds.length
      ? await this.prisma.productStockMovement.findMany({
          where: { productId, variantId: { in: variantIds } },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * 50,
          take: 51,
        })
      : [];
    const variants = new Map(product.variants.map((variant) => [variant.id, variant]));
    return {
      productId,
      productTitle: product.title,
      page,
      hasMore: rows.length > 50,
      movements: rows.slice(0, 50).map((movement) => ({
        ...movement,
        variant: variants.get(movement.variantId),
      })),
    };
  }

  async listStoreStaff(user: AuthenticatedUser, storeId: string) {
    await this.assertStoreAccess(user, storeId, true);
    const roles = await this.prisma.userRole.findMany({
      where: { role: RoleName.VENDOR_STAFF, scopeId: storeId },
      include: {
        user: { select: { id: true, fullName: true, email: true, phone: true, status: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    return roles.map((r) => ({
      roleId: r.id,
      userId: r.userId,
      role: r.role,
      fullName: r.user.fullName,
      email: r.user.email,
      phone: r.user.phone,
      status: r.user.status,
      createdAt: r.createdAt,
    }));
  }

  async addStoreStaff(user: AuthenticatedUser, storeId: string, identifier: string) {
    const store = await this.assertStoreAccess(user, storeId, true);
    const clean = identifier.trim();
    if (!clean) throw new BadRequestException('Email ou numéro de téléphone requis');

    const member = await this.prisma.user.findFirst({
      where: clean.includes('@')
        ? { email: { equals: clean.toLowerCase(), mode: 'insensitive' } }
        : { phone: clean },
      select: { id: true, fullName: true, email: true, phone: true, status: true },
    });

    if (!member) {
      throw new NotFoundException(
        "Aucun compte ZandoGo trouvé avec cet e-mail ou ce numéro. Demandez à votre collaborateur de créer un compte d'abord.",
      );
    }
    if (member.id === store.ownerId) {
      throw new BadRequestException('Le propriétaire dispose déjà de tous les droits sur la boutique');
    }

    const existing = await this.prisma.userRole.findFirst({
      where: { userId: member.id, role: RoleName.VENDOR_STAFF, scopeId: storeId },
    });
    if (existing) {
      throw new ConflictException('Ce collaborateur fait déjà partie de votre équipe');
    }

    const created = await this.prisma.userRole.create({
      data: { userId: member.id, role: RoleName.VENDOR_STAFF, scopeId: storeId },
    });

    await this.notifications
      .notifyUser({
        userId: member.id,
        type: 'vendor_store.staff_added',
        title: `Accès collaborateur accordé · ${store.storeName}`,
        body: `Vous avez été ajouté(e) comme gestionnaire de la boutique « ${store.storeName} » (produits, stocks et expéditions).`,
        data: { storeId },
      })
      .catch(() => {});

    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.add_staff',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { memberUserId: member.id, email: member.email },
    });

    return {
      roleId: created.id,
      userId: member.id,
      role: created.role,
      fullName: member.fullName,
      email: member.email,
      phone: member.phone,
      status: member.status,
      createdAt: created.createdAt,
    };
  }

  async removeStoreStaff(user: AuthenticatedUser, storeId: string, memberUserId: string) {
    await this.assertStoreAccess(user, storeId, true);
    await this.prisma.userRole.deleteMany({
      where: { userId: memberUserId, role: RoleName.VENDOR_STAFF, scopeId: storeId },
    });
    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.remove_staff',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { memberUserId },
    });
    return { removed: true, memberUserId };
  }

  async listAvailableDeliveryAgents(user: AuthenticatedUser, storeId: string) {
    await this.assertStoreAccess(user, storeId, false);
    const agents = await this.prisma.deliveryAgent.findMany({
      where: {
        OR: [
          { affiliation: 'PLATFORM_POOL' },
          { affiliation: 'VENDOR_DEDICATED', vendorStoreId: storeId },
        ],
      },
      select: {
        id: true,
        userId: true,
        affiliation: true,
        vendorStoreId: true,
        vehicleType: true,
        status: true,
        lastPingAt: true,
        user: { select: { fullName: true } },
      },
      orderBy: [{ affiliation: 'desc' }, { status: 'asc' }],
      take: 100,
    });

    return agents.map((agent) => ({
      id: agent.id,
      userId: agent.userId,
      fullName: agent.user?.fullName || 'Livreur ZandoGo',
      vehicleType: agent.vehicleType || 'MOTO',
      affiliation: agent.affiliation,
      isOwnAgent: agent.affiliation === 'VENDOR_DEDICATED' && agent.vendorStoreId === storeId,
      status: agent.status,
      lastPingAt: agent.lastPingAt?.toISOString() ?? null,
    }));
  }

  async getStoreDeliveryConfig(user: AuthenticatedUser, storeId: string): Promise<StoreDeliveryConfig> {
    await this.assertStoreAccess(user, storeId, false);
    const setting = await this.prisma.platformSetting.findUnique({
      where: { key: getStoreDeliveryConfigKey(storeId) },
    });
    const config = parseStoreDeliveryConfig(setting?.value);
    if (config.defaultAgentId) {
      const agent = await this.prisma.deliveryAgent.findUnique({
        where: { id: config.defaultAgentId },
        select: { id: true, user: { select: { fullName: true } } },
      });
      if (agent) {
        return { ...config, defaultAgentName: agent.user?.fullName || config.defaultAgentName };
      }
    }
    return config;
  }

  async updateStoreDeliveryConfig(
    user: AuthenticatedUser,
    storeId: string,
    dto: {
      defaultAgentId?: string | null;
      fixedFeeUsd?: number | string | null;
      negotiableWithClient?: boolean;
    },
  ): Promise<StoreDeliveryConfig> {
    await this.assertStoreAccess(user, storeId, true);

    const existingSetting = await this.prisma.platformSetting.findUnique({
      where: { key: getStoreDeliveryConfigKey(storeId) },
    });
    const current = parseStoreDeliveryConfig(existingSetting?.value);

    let nextAgentId = current.defaultAgentId;
    let nextAgentName = current.defaultAgentName;

    if (dto.defaultAgentId !== undefined) {
      const cleanedId = typeof dto.defaultAgentId === 'string' ? dto.defaultAgentId.trim() : '';
      if (!cleanedId) {
        nextAgentId = null;
        nextAgentName = null;
      } else {
        const agent = await this.prisma.deliveryAgent.findUnique({
          where: { id: cleanedId },
          select: {
            id: true,
            affiliation: true,
            vendorStoreId: true,
            user: { select: { fullName: true } },
          },
        });
        if (!agent) {
          throw new BadRequestException('Le livreur sélectionné est introuvable.');
        }
        const allowed =
          agent.affiliation === 'PLATFORM_POOL' ||
          (agent.affiliation === 'VENDOR_DEDICATED' && agent.vendorStoreId === storeId);
        if (!allowed) {
          throw new BadRequestException('Ce livreur est exclusivement rattaché à une autre boutique.');
        }
        nextAgentId = agent.id;
        nextAgentName = agent.user?.fullName || 'Livreur ZandoGo';
      }
    }

    const nextFixedFeeUsd =
      dto.fixedFeeUsd !== undefined
        ? parseExactFixedDeliveryFee(dto.fixedFeeUsd)
        : current.fixedFeeUsd;

    const nextNegotiable =
      typeof dto.negotiableWithClient === 'boolean'
        ? dto.negotiableWithClient
        : nextFixedFeeUsd === null
        ? true
        : current.negotiableWithClient;

    const nextConfig: StoreDeliveryConfig = {
      defaultAgentId: nextAgentId,
      defaultAgentName: nextAgentName,
      fixedFeeUsd: nextFixedFeeUsd,
      negotiableWithClient: nextNegotiable,
      updatedAt: new Date().toISOString(),
    };

    const key = getStoreDeliveryConfigKey(storeId);
    await this.prisma.platformSetting.upsert({
      where: { key },
      update: { value: nextConfig as any, updatedBy: user.id },
      create: { key, value: nextConfig as any, updatedBy: user.id },
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'vendor_store.delivery_config_updated',
      entityType: 'VendorStore',
      entityId: storeId,
      beforeState: current as any,
      afterState: nextConfig as any,
    });

    return nextConfig;
  }
}
