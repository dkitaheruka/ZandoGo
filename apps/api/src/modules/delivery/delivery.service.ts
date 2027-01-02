import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { KycStatus, RoleName } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { isSafeMediaReference } from '../../common/security-rules';
import { AssistantService } from '../assistant/assistant.service';
import { WalletsService } from '../wallets/wallets.service';
import { PaymentsService } from '../payments/payments.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { AfricasTalkingSmsService } from '../realtime/africastalking-sms.service';
import { TrackingGateway } from '../realtime/tracking.gateway';
import { UploadsService } from '../uploads/uploads.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { haversineDistanceKm } from '../../common/geo/haversine';
import {
  getStoreDeliveryConfigKey,
  parseStoreDeliveryConfig,
} from '../vendors/store-delivery-config.helper';
import { assertCanViewDelivery } from '../../common/access/delivery-access';
import { ApplyAgentDto } from './dto/apply-agent.dto';
import { CreateDeliveryDto } from './dto/create-delivery.dto';
import { UpdateDeliveryStatusDto } from './dto/update-delivery-status.dto';
import { CompleteDeliveryDto } from './dto/complete-delivery.dto';
import { PingDto } from './dto/ping.dto';

// Barème simple, à externaliser en configuration plus tard
const BASE_FEE_USD = 1;
const PER_KM_FEE_USD = 0.4;
const AGENT_LOCATION_MAX_AGE_MS = 5 * 60 * 1000;
const DELIVERY_OTP_TTL_MS = 6 * 60 * 60 * 1000;
const DELIVERY_OTP_MAX_ATTEMPTS = 5;

@Injectable()
export class DeliveryService {
  private readonly logger = new Logger(DeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly wallets: WalletsService,
    private readonly payments: PaymentsService,
    private readonly tracking: TrackingGateway,
    private readonly notifications: NotificationsGateway,
    private readonly assistant: AssistantService,
    private readonly uploads: UploadsService,
    private readonly sms: AfricasTalkingSmsService,
  ) {}

  async getDeliveryOptions() {
    const latestRate = await this.prisma.exchangeRate.findFirst({
      where: { fromCurrency: 'USD', toCurrency: 'CDF' },
      orderBy: { effectiveFrom: 'desc' },
    });
    const rate = latestRate ? Number(latestRate.rate) : 2850;
    return [
      {
        id: 'EXPRESS_MOTO',
        code: 'EXPRESS_MOTO',
        name: 'ZandoGo Express Moto (Goma & Nord-Kivu)',
        estimatedTime: '45 min – 2h en ville',
        description:
          'Coursier moto vérifié avec suivi GPS en direct, tarif négociable et remise par code OTP.',
        feeUsd: 3.5,
        feeCdf: Math.round(3.5 * rate),
      },
      {
        id: 'PARTNER_LOGISTICS',
        code: 'PARTNER_LOGISTICS',
        name: 'Colis Interurbain Sécurisé',
        estimatedTime: '24h – 48h (Kinshasa, Bukavu, Lubumbashi)',
        description:
          'Expédition nationale avec bordereau officiel et protection séquestre 48h à réception.',
        feeUsd: 8.0,
        feeCdf: Math.round(8.0 * rate),
      },
      {
        id: 'CLICK_AND_COLLECT',
        code: 'CLICK_AND_COLLECT',
        name: 'Retrait en Boutique (Click & Collect)',
        estimatedTime: 'Prêt sous 2h',
        description: 'Récupérez votre commande directement au comptoir du vendeur sans frais de transport.',
        feeUsd: 0,
        feeCdf: 0,
      },
    ];
  }

  // -------------------------------------------------------------------
  // Candidature et gestion du profil livreur
  // -------------------------------------------------------------------

  async applyAsAgent(user: AuthenticatedUser, dto: ApplyAgentDto) {
    const existing = await this.prisma.deliveryAgent.findUnique({ where: { userId: user.id } });
    if (existing) {
      throw new BadRequestException('Une candidature livreur existe déjà pour ce compte');
    }

    const agent = await this.prisma.deliveryAgent.create({
      data: {
        userId: user.id,
        affiliation: 'PLATFORM_POOL',
        vehicleType: dto.vehicleType,
        status: 'OFFLINE', // reste hors-ligne tant que non approuvé
      },
    });

    await this.audit.log({
      actorUserId: user.id,
      action: 'delivery_agent.apply',
      entityType: 'DeliveryAgent',
      entityId: agent.id,
    });

    await this.notifications.notifyAdmins(
      {
        type: 'delivery_agent.applied',
        title: `Nouvelle candidature livreur`,
        body: `Un utilisateur a postulé comme livreur (${dto.vehicleType}). Vérifiez son dossier KYC.`,
        data: { agentId: agent.id, userId: user.id },
      },
      user.id,
    );

    return agent;
  }

  /**
   * Un livreur ne peut être approuvé (et donc recevoir le rôle DELIVERY_AGENT)
   * qu'après validation de son KYC (permis de conduire / pièce d'identité).
   * Il manipule du cash pour le compte de tiers : ce contrôle n'est pas
   * négociable, contrairement à la boutique vendeur où le KYC peut arriver
   * après une inscription initiale.
   */
  async approveAgent(admin: AuthenticatedUser, agentId: string) {
    const agent = await this.prisma.deliveryAgent.findUnique({ where: { id: agentId } });
    if (!agent) throw new NotFoundException('Livreur introuvable');

    const kycApproved = await this.prisma.kycDocument.findFirst({
      where: { userId: agent.userId, type: 'DRIVER_LICENSE', status: KycStatus.APPROVED },
    });
    if (!kycApproved) {
      throw new BadRequestException("Le KYC (permis/pièce d'identité) n'est pas encore approuvé");
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const a = await tx.deliveryAgent.update({ where: { id: agentId }, data: { status: 'AVAILABLE' } });
      await tx.userRole.create({ data: { userId: agent.userId, role: RoleName.DELIVERY_AGENT } });
      return a;
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: 'delivery_agent.approve',
      entityType: 'DeliveryAgent',
      entityId: agentId,
    });

    await this.notifications.notifyUser({
      userId: agent.userId,
      type: 'delivery_agent.approved',
      title: `Compte livreur approuvé`,
      body: `Votre profil livreur ZandoGo est actif. Vous recevrez les alertes de nouvelles courses en temps réel.`,
      data: { agentId },
    }).catch(() => {});

    return updated;
  }

  async setAvailability(user: AuthenticatedUser, status: 'AVAILABLE' | 'OFFLINE') {
    const agent = await this.prisma.deliveryAgent.findUnique({ where: { userId: user.id } });
    if (!agent) throw new NotFoundException('Profil livreur introuvable');
    return this.prisma.deliveryAgent.update({ where: { id: agent.id }, data: { status } });
  }

  /** Profil du livreur connecté (utilisé par l'app pour savoir s'il a candidaté) */
  async getMyProfile(user: AuthenticatedUser) {
    const agent = await this.prisma.deliveryAgent.findUnique({ where: { userId: user.id } });
    if (!agent) throw new NotFoundException('Aucune candidature livreur pour ce compte');
    return agent;
  }

  /**
   * Position d'un livreur disponible, hors de toute course. Indispensable :
   * l'assignation automatique ne retient que les livreurs dont la position
   * est connue, or le ping rattaché à une course ne peut être envoyé qu'une
   * fois la course assignée. Sans cette route, un livreur disponible ne
   * serait jamais localisé, donc jamais choisi.
   */
  async updateMyLocation(user: AuthenticatedUser, dto: PingDto) {
    const agent = await this.prisma.deliveryAgent.findUnique({ where: { userId: user.id } });
    if (!agent) throw new NotFoundException('Profil livreur introuvable');
    return this.prisma.deliveryAgent.update({
      where: { id: agent.id },
      data: { currentLat: dto.lat, currentLng: dto.lng, lastPingAt: new Date() },
    });
  }

  /** Courses du livreur connecté, avec ce qu'il faut pour les exécuter (adresse, cash à encaisser) */
  async listMyDeliveries(user: AuthenticatedUser) {
    const agent = await this.prisma.deliveryAgent.findUnique({ where: { userId: user.id } });
    if (!agent) throw new NotFoundException('Profil livreur introuvable');

    const rows = await this.prisma.delivery.findMany({
      where: { agentId: agent.id },
      include: {
        proof: true,
        subOrder: {
          include: {
            store: { select: { id: true, storeName: true, ownerId: true } },
            order: {
              include: {
                customer: { select: { id: true, fullName: true, phone: true } },
                deliveryAddress: true,
                paymentTransactions: { select: { methodCode: true, status: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    const safeRows = rows.map((row) => this.omitDeliveryOtpFields(row));
    return Promise.all(
      safeRows.map(async (row) => {
        const pickupRouteUrl = this.buildDirectionsUrl(
          row.pickupLat,
          row.pickupLng,
          agent.currentLat,
          agent.currentLng,
        );
        const dropoffRouteUrl = this.buildDirectionsUrl(
          row.dropoffLat,
          row.dropoffLng,
          row.pickupLat,
          row.pickupLng,
        );
        const withRoutes = { ...row, pickupRouteUrl, dropoffRouteUrl };
        if (withRoutes.proof?.fileUrl && withRoutes.proof.fileUrl.startsWith('delivery-proofs/')) {
          try {
            const signed = await this.uploads.signedReadUrl(withRoutes.proof.fileUrl);
            return { ...withRoutes, proof: { ...withRoutes.proof, fileUrl: signed } };
          } catch {
            return withRoutes;
          }
        }
        return withRoutes;
      }),
    );
  }

  private buildDirectionsUrl(
    destLat: number,
    destLng: number,
    originLat?: number | null,
    originLng?: number | null,
  ): string | undefined {
    if (
      !Number.isFinite(destLat) ||
      !Number.isFinite(destLng) ||
      destLat < -90 ||
      destLat > 90 ||
      destLng < -180 ||
      destLng > 180
    ) {
      return undefined;
    }
    const params = new URLSearchParams({
      api: '1',
      destination: `${destLat},${destLng}`,
      travelmode: 'driving',
    });
    if (
      originLat != null &&
      originLng != null &&
      Number.isFinite(originLat) &&
      Number.isFinite(originLng) &&
      originLat >= -90 &&
      originLat <= 90 &&
      originLng >= -180 &&
      originLng <= 180
    ) {
      params.set('origin', `${originLat},${originLng}`);
    }
    return `https://www.google.com/maps/dir/?${params.toString()}`;
  }

  private isStoreOperator(user: AuthenticatedUser, storeId: string, ownerId: string): boolean {
    if (ownerId === user.id) return true;
    return user.roles.some(
      (role) =>
        (role.role === RoleName.VENDOR_OWNER || role.role === RoleName.VENDOR_STAFF) &&
        role.scopeId === storeId,
    );
  }

  /** File d'attente admin : livreurs sans le rôle DELIVERY_AGENT, donc jamais encore approuvés */
  async listPendingAgents() {
    return this.prisma.deliveryAgent.findMany({
      where: { user: { roles: { none: { role: RoleName.DELIVERY_AGENT } } } },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
            // id (pas la clé de stockage) : l'admin ouvre le document via GET /kyc/documents/:id/file-url
            kycDocuments: { where: { type: 'DRIVER_LICENSE' }, select: { id: true, status: true } },
          },
        },
      },
    });
  }

  // -------------------------------------------------------------------
  // Création et assignation d'une course
  // -------------------------------------------------------------------

  async createDelivery(user: AuthenticatedUser, dto: CreateDeliveryDto) {
    const subOrder = await this.prisma.orderSubOrder.findUnique({
      where: { id: dto.subOrderId },
      include: {
        store: true,
        order: {
          include: {
            deliveryAddress: true,
            subOrders: {
              orderBy: { id: 'asc' },
              include: {
                items: {
                  include: {
                    variant: { include: { product: { select: { productType: true } } } },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!subOrder) throw new NotFoundException('Sous-commande introuvable');
    const isStaff = user.roles.some(
      (r) => r.role === RoleName.VENDOR_STAFF && r.scopeId === subOrder.storeId,
    );
    if (subOrder.store.ownerId !== user.id && !isStaff) {
      throw new ForbiddenException("Vous n'êtes pas membre autorisé de cette boutique");
    }
    if (
      subOrder.order.deliveryAddress?.latitude == null ||
      subOrder.order.deliveryAddress?.longitude == null
    ) {
      throw new BadRequestException("L'adresse de livraison du client n'a pas de coordonnées GPS");
    }
    if (dto.mode === 'vendor_choose' && !subOrder.order.vendorMayChooseAgent) {
      throw new ForbiddenException(
        'Le client n’a pas autorisé la boutique à choisir le livreur.',
      );
    }

    const distanceKm = haversineDistanceKm(
      dto.pickupLat,
      dto.pickupLng,
      subOrder.order.deliveryAddress.latitude,
      subOrder.order.deliveryAddress.longitude,
    );
    const storeDeliverySetting = await this.prisma.platformSetting.findUnique({
      where: { key: getStoreDeliveryConfigKey(subOrder.storeId) },
    });
    const storeDeliveryConfig = parseStoreDeliveryConfig(storeDeliverySetting?.value);
    const hasFixedFee = storeDeliveryConfig.fixedFeeUsd !== null;
    const estimatedFee = hasFixedFee
      ? (storeDeliveryConfig.fixedFeeUsd as number)
      : BASE_FEE_USD + distanceKm * PER_KM_FEE_USD;
    const physicalSubOrders = subOrder.order.subOrders.filter((candidate) =>
      candidate.items.some((item) => item.variant.product.productType !== 'DIGITAL'),
    );
    const physicalSubOrderCount = physicalSubOrders.length;
    const evenShare =
      physicalSubOrderCount > 0
        ? Number((Number(subOrder.order.shippingFee) / physicalSubOrderCount).toFixed(2))
        : 0;
    const subOrderPosition = physicalSubOrders.findIndex((candidate) => candidate.id === subOrder.id);
    const basePaidFee =
      physicalSubOrderCount === 0
        ? 0
        : subOrderPosition === physicalSubOrderCount - 1
        ? Number((Number(subOrder.order.shippingFee) - evenShare * (physicalSubOrderCount - 1)).toFixed(2))
        : evenShare;

    const isSelfDelivery = dto.mode === 'vendor_self';
    const delivery = await this.prisma.delivery.create({
      data: {
        subOrderId: dto.subOrderId,
        pickupLat: dto.pickupLat,
        pickupLng: dto.pickupLng,
        dropoffLat: subOrder.order.deliveryAddress.latitude,
        dropoffLng: subOrder.order.deliveryAddress.longitude,
        distanceKm,
        estimatedFee,
        basePaidFee,
        ...(hasFixedFee && !storeDeliveryConfig.negotiableWithClient
          ? {
              negotiatedFeeUsd: storeDeliveryConfig.fixedFeeUsd,
              feeNegotiationStatus: 'AGREED',
            }
          : {}),
        deliveryOptionCode: isSelfDelivery ? 'VENDOR_SELF' : null,
        status: isSelfDelivery ? 'ASSIGNED' : 'AWAITING_ASSIGNMENT',
        assignedAt: isSelfDelivery ? new Date() : null,
      },
    });

    if (isSelfDelivery) {
      const otpCode = String(crypto.randomInt(100000, 1000000));
      const otpHash = await bcrypt.hash(otpCode, 10);
      const updated = await this.prisma.delivery.update({
        where: { id: delivery.id },
        data: {
          deliveryOtpHash: otpHash,
          deliveryOtpExpiresAt: new Date(Date.now() + DELIVERY_OTP_TTL_MS),
          deliveryOtpAttempts: 0,
        },
        include: {
          subOrder: {
            include: {
              order: {
                include: {
                  customer: { select: { fullName: true, phone: true } },
                  deliveryAddress: true,
                },
              },
              store: true,
            },
          },
        },
      });

      const orderNumber = updated.subOrder.order.orderNumber;
      const storeName = updated.subOrder.store.storeName;
      const dropoffRouteUrl = this.buildDirectionsUrl(
        updated.dropoffLat,
        updated.dropoffLng,
        updated.pickupLat,
        updated.pickupLng,
      );

      if (updated.subOrder.order.customer?.phone) {
        try {
          const result = await this.sms.sendCourierDeliveryOtp({
            phone: updated.subOrder.order.customer.phone,
            orderNumber,
            otpCode,
            driverName: storeName,
          });
          if (!result.sent) {
            this.logger.warn(`Code OTP auto-livraison non accepté (${result.status}).`);
          }
        } catch (err) {
          this.logger.warn(`Code OTP auto-livraison non envoyé (${String(err)}).`);
        }
      }

      await this.notifications
        .notifyUser({
          userId: updated.subOrder.order.customerId,
          type: 'delivery.assigned',
          title: `Livraison assurée par la boutique · ${orderNumber}`,
          body: `${storeName} assure directement la livraison de votre commande ${orderNumber}.`,
          data: { deliveryId: updated.id, orderId: updated.subOrder.orderId, orderNumber, deliveryMode: 'VENDOR_SELF' },
        })
        .catch(() => {});

      await this.notifications.notifyStoreOperators(updated.subOrder.storeId, {
        type: 'delivery.assigned',
        title: `Auto-livraison activée · ${orderNumber}`,
        body: `Vous livrez directement la commande ${orderNumber}. Ouvrez l’itinéraire client pour la remise.`,
        data: {
          deliveryId: updated.id,
          orderId: updated.subOrder.orderId,
          orderNumber,
          deliveryMode: 'VENDOR_SELF',
          dropoffRouteUrl,
        },
      });

      await this.audit.log({
        actorUserId: user.id,
        action: 'delivery.vendor_self_created',
        entityType: 'Delivery',
        entityId: updated.id,
        afterState: { subOrderId: dto.subOrderId, deliveryOptionCode: 'VENDOR_SELF' },
      });

      return { ...this.omitDeliveryOtpFields(updated), dropoffRouteUrl };
    }

    if (dto.mode === 'vendor_dedicated') {
      const targetAgentId = dto.dedicatedAgentId || storeDeliveryConfig.defaultAgentId;
      if (!targetAgentId) {
        throw new BadRequestException(
          'Aucun livreur par défaut n’est configuré pour cette boutique.',
        );
      }
      const dedicatedAgent = await this.prisma.deliveryAgent.findUnique({
        where: { id: targetAgentId },
      });
      const isStoreDedicated =
        dedicatedAgent?.affiliation === 'VENDOR_DEDICATED' &&
        dedicatedAgent.vendorStoreId === subOrder.storeId;
      const isConfiguredDefault =
        Boolean(storeDeliveryConfig.defaultAgentId) &&
        dedicatedAgent?.id === storeDeliveryConfig.defaultAgentId &&
        (dedicatedAgent.affiliation === 'PLATFORM_POOL' || isStoreDedicated);

      if (!dedicatedAgent || (!isStoreDedicated && !isConfiguredDefault)) {
        throw new BadRequestException('Ce livreur n’est pas autorisé pour cette boutique.');
      }
      if (dedicatedAgent.status !== 'AVAILABLE') {
        throw new BadRequestException(
          'Votre livreur par défaut n’est pas disponible pour le moment. Vous pouvez choisir un autre coursier ou livrer vous-même.',
        );
      }
      return this.assignAgent(delivery.id, dedicatedAgent.id);
    }

    if (dto.mode === 'vendor_choose') {
      await this.notifications.notifyAvailableDeliveryAgents({
        type: 'delivery.available',
        title: `Nouvelle course disponible · ${subOrder.order.orderNumber}`,
        body: `${subOrder.store.storeName} · Distance estimée : ${distanceKm} km.`,
        data: {
          deliveryId: delivery.id,
          orderId: subOrder.orderId,
          subOrderId: dto.subOrderId,
          pickupRouteUrl: this.buildDirectionsUrl(dto.pickupLat, dto.pickupLng),
        },
      });
      return delivery;
    }
    return this.autoAssignFromPool(delivery.id);
  }

  async listNearbyAgentsForVendor(user: AuthenticatedUser, deliveryId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { subOrder: { include: { store: true, order: true } } },
    });
    if (!delivery) throw new NotFoundException('Course introuvable');
    const isStoreMember =
      delivery.subOrder.store.ownerId === user.id ||
      user.roles.some(
        (role) => role.role === RoleName.VENDOR_STAFF && role.scopeId === delivery.subOrder.storeId,
      );
    if (!isStoreMember) throw new ForbiddenException('Accès non autorisé à cette course');
    if (!delivery.subOrder.order.vendorMayChooseAgent) {
      throw new ForbiddenException('Le client n’a pas autorisé le choix du livreur par la boutique.');
    }
    if (delivery.status !== 'AWAITING_ASSIGNMENT' || delivery.agentId) {
      throw new BadRequestException('Cette course a déjà été attribuée ou a commencé.');
    }

    const availableAgents = await this.prisma.deliveryAgent.findMany({
      where: {
        affiliation: 'PLATFORM_POOL',
        status: 'AVAILABLE',
        currentLat: { not: null },
        currentLng: { not: null },
        lastPingAt: { gte: new Date(Date.now() - AGENT_LOCATION_MAX_AGE_MS) },
      },
      include: { user: { select: { fullName: true } } },
    });

    return availableAgents
      .map((agent) => ({
        id: agent.id,
        fullName: agent.user.fullName,
        vehicleType: agent.vehicleType,
        distanceKm: Number(
          haversineDistanceKm(
            delivery.pickupLat,
            delivery.pickupLng,
            agent.currentLat!,
            agent.currentLng!,
          ).toFixed(1),
        ),
        lastSeenAt: agent.lastPingAt?.toISOString(),
      }))
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }

  async assignNearbyAgent(user: AuthenticatedUser, deliveryId: string, agentId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { subOrder: { include: { store: true, order: true } } },
    });
    if (!delivery) throw new NotFoundException('Course introuvable');
    const isStoreMember =
      delivery.subOrder.store.ownerId === user.id ||
      user.roles.some(
        (role) => role.role === RoleName.VENDOR_STAFF && role.scopeId === delivery.subOrder.storeId,
      );
    if (!isStoreMember) throw new ForbiddenException('Accès non autorisé à cette course');
    if (!delivery.subOrder.order.vendorMayChooseAgent) {
      throw new ForbiddenException('Le client n’a pas autorisé le choix du livreur par la boutique.');
    }

    const agent = await this.prisma.deliveryAgent.findFirst({
      where: {
        id: agentId,
        affiliation: 'PLATFORM_POOL',
        status: 'AVAILABLE',
        currentLat: { not: null },
        currentLng: { not: null },
        lastPingAt: { gte: new Date(Date.now() - AGENT_LOCATION_MAX_AGE_MS) },
      },
    });
    if (!agent) throw new BadRequestException('Ce livreur n’est plus disponible à proximité.');

    const assigned = await this.assignAgent(deliveryId, agentId);
    await this.audit.log({
      actorUserId: user.id,
      action: 'delivery.agent_assigned_by_vendor',
      entityType: 'Delivery',
      entityId: deliveryId,
      afterState: { agentId },
    });
    return assigned;
  }

  async assignNearestAgent(user: AuthenticatedUser, deliveryId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { subOrder: { include: { store: true } } },
    });
    if (!delivery) throw new NotFoundException('Course introuvable');
    const isStoreMember =
      delivery.subOrder.store.ownerId === user.id ||
      user.roles.some(
        (role) => role.role === RoleName.VENDOR_STAFF && role.scopeId === delivery.subOrder.storeId,
      );
    if (!isStoreMember) throw new ForbiddenException('Accès non autorisé à cette course');
    if (delivery.status !== 'AWAITING_ASSIGNMENT' || delivery.agentId) {
      return delivery;
    }

    return this.autoAssignFromPool(deliveryId);
  }

  /**
   * Algorithme d'assignation : parmi les livreurs du pool disponibles,
   * on choisit le plus proche du point de retrait. En production, prévoir
   * une fenêtre d'acceptation (ex: 60s) avec relance au suivant en cas de
   * non-réponse — simplifié ici en assignation directe pour ce squelette.
   */
  private async autoAssignFromPool(deliveryId: string) {
    const delivery = await this.prisma.delivery.findUnique({ where: { id: deliveryId } });
    if (!delivery) throw new NotFoundException('Course introuvable');

    const availableAgents = await this.prisma.deliveryAgent.findMany({
      where: {
        affiliation: 'PLATFORM_POOL',
        status: 'AVAILABLE',
        currentLat: { not: null },
        currentLng: { not: null },
        lastPingAt: { gte: new Date(Date.now() - AGENT_LOCATION_MAX_AGE_MS) },
      },
    });

    if (availableAgents.length === 0) {
      await this.notifications.notifyAdmins({
        type: 'delivery.unassigned',
        title: `Course en attente de livreur`,
        body: `Aucun livreur disponible actuellement pour la course ${deliveryId.slice(-8).toUpperCase()}.`,
        data: { deliveryId },
      });
      return delivery; // reste AWAITING_ASSIGNMENT ; à relancer périodiquement
    }

    const closest = availableAgents.reduce((best, agent) => {
      const d = haversineDistanceKm(delivery.pickupLat, delivery.pickupLng, agent.currentLat!, agent.currentLng!);
      return !best || d < best.distance ? { agent, distance: d } : best;
    }, null as null | { agent: (typeof availableAgents)[number]; distance: number });

    if (!closest) return delivery;

    return this.assignAgent(deliveryId, closest.agent.id);
  }

  private async assignAgent(deliveryId: string, agentId: string) {
    const otpCode = String(crypto.randomInt(100000, 1000000));
    const otpHash = await bcrypt.hash(otpCode, 10);
    const assigned = await this.prisma.$transaction(async (tx) => {
      const availableAgent = await tx.deliveryAgent.updateMany({
        where: { id: agentId, status: 'AVAILABLE' },
        data: { status: 'BUSY' },
      });
      if (availableAgent.count !== 1) {
        throw new BadRequestException('Ce livreur vient d’être attribué à une autre course.');
      }
      const updatedDelivery = await tx.delivery.updateMany({
        where: { id: deliveryId, agentId: null, status: 'AWAITING_ASSIGNMENT' },
        data: {
          agentId,
          status: 'ASSIGNED',
          assignedAt: new Date(),
          deliveryOtpHash: otpHash,
          deliveryOtpExpiresAt: new Date(Date.now() + DELIVERY_OTP_TTL_MS),
          deliveryOtpAttempts: 0,
        },
      });
      if (updatedDelivery.count !== 1) {
        throw new BadRequestException('Cette course a déjà été attribuée ou a commencé.');
      }
      return tx.delivery.findUniqueOrThrow({
        where: { id: deliveryId },
        include: {
          agent: { include: { user: { select: { fullName: true, phone: true } } } },
          subOrder: {
            include: {
              order: {
                include: {
                  customer: { select: { fullName: true, phone: true } },
                  deliveryAddress: true,
                },
              },
              store: { include: { owner: { select: { fullName: true, phone: true } } } },
            },
          },
        },
      });
    });

    const orderNumber = assigned.subOrder.order.orderNumber;
    const driverName = assigned.agent?.user.fullName || 'Votre livreur';
    const customer = assigned.subOrder.order.customer;
    if (customer?.phone) {
      try {
        const result = await this.sms.sendCourierDeliveryOtp({
          phone: customer.phone,
          orderNumber,
          otpCode,
          driverName,
        });
        if (!result.sent) {
          this.logger.warn(`Code OTP de livraison non accepté (${result.status}).`);
        }
      } catch (err) {
        this.logger.warn(`Code OTP de livraison non envoyé (${String(err)}).`);
      }
    }

    const storeOwner = assigned.subOrder.store.owner;
    if (storeOwner.phone) {
      await this.notifyDeliverySms({
        to: storeOwner.phone,
        notificationKey: 'DELIVERY_ASSIGNED_VENDOR',
        scenario: 'DELIVERY_ASSIGNED',
        recipientRole: 'VENDOR',
        recipientName: storeOwner.fullName || undefined,
        facts: { orderNumber, driverName },
        requiredTokens: [orderNumber],
        fallbackText: `Le livreur ${driverName} a été attribué à la commande ${orderNumber}.`,
      });
    }

    const pickupRouteUrl = this.buildDirectionsUrl(
      assigned.pickupLat,
      assigned.pickupLng,
      assigned.agent?.currentLat,
      assigned.agent?.currentLng,
    );
    const dropoffRouteUrl = this.buildDirectionsUrl(
      assigned.dropoffLat,
      assigned.dropoffLng,
      assigned.pickupLat,
      assigned.pickupLng,
    );
    const storeCity = assigned.subOrder.store.city;

    const agentUser = assigned.agent?.user;
    if (agentUser?.phone) {
      await this.notifyDeliverySms({
        to: agentUser.phone,
        notificationKey: 'DELIVERY_ASSIGNED_DELIVERY',
        scenario: 'DELIVERY_ASSIGNED',
        recipientRole: 'DELIVERY',
        recipientName: agentUser.fullName || undefined,
        facts: {
          orderNumber,
          storeName: assigned.subOrder.store.storeName,
          pickupRouteUrl: pickupRouteUrl || '',
          dropoffAddress: [
            assigned.subOrder.order.deliveryAddress?.referencePoint,
            assigned.subOrder.order.deliveryAddress?.quartier,
            assigned.subOrder.order.deliveryAddress?.commune,
            assigned.subOrder.order.deliveryAddress?.ville,
          ]
            .filter(Boolean)
            .join(', ') || 'Adresse de la commande',
        },
        requiredTokens: [orderNumber],
        fallbackText: pickupRouteUrl
          ? `Nouvelle course ${orderNumber}. Retrait chez ${assigned.subOrder.store.storeName}. Itinéraire vers la boutique : ${pickupRouteUrl}`
          : `Nouvelle course ${orderNumber} attribuée. Consultez ZandoGo pour le retrait et la destination.`,
      });
    }

    const assignedAgentUserId = assigned.agent?.userId;
    if (assignedAgentUserId) {
      await this.notifications.notifyUser({
        userId: assignedAgentUserId,
        type: 'delivery.assigned',
        title: `Nouvelle course attribuée · ${orderNumber}`,
        body: `Retrait chez ${assigned.subOrder.store.storeName}${storeCity ? ` (${storeCity})` : ''}. Itinéraire vers la boutique envoyé pour récupérer le colis.`,
        data: {
          deliveryId,
          orderId: assigned.subOrder.orderId,
          orderNumber,
          storeName: assigned.subOrder.store.storeName,
          pickupLat: assigned.pickupLat,
          pickupLng: assigned.pickupLng,
          pickupRouteUrl,
          dropoffRouteUrl,
        },
      }).catch(() => {});
    }
    await this.notifications.notifyUser({
      userId: assigned.subOrder.order.customerId,
      type: 'delivery.assigned',
      title: `Livreur attribué · ${orderNumber}`,
      body: `${driverName} prend en charge votre commande chez ${assigned.subOrder.store.storeName}.`,
      data: { deliveryId, orderId: assigned.subOrder.orderId, orderNumber },
    }).catch(() => {});
    await this.notifications.notifyStoreOperators(assigned.subOrder.storeId, {
      type: 'delivery.assigned',
      title: `Livreur attribué · ${orderNumber}`,
      body: `${driverName} a été attribué à la commande ${orderNumber}.`,
      data: { deliveryId, orderId: assigned.subOrder.orderId, orderNumber },
    });

    return { ...this.omitDeliveryOtpFields(assigned), pickupRouteUrl, dropoffRouteUrl };
  }

  private omitDeliveryOtpFields<
    T extends {
      deliveryOtpHash: string | null;
      deliveryOtpExpiresAt: Date | null;
      deliveryOtpAttempts: number;
    },
  >(delivery: T): Omit<T, 'deliveryOtpHash' | 'deliveryOtpExpiresAt' | 'deliveryOtpAttempts'> {
    const {
      deliveryOtpHash: _deliveryOtpHash,
      deliveryOtpExpiresAt: _deliveryOtpExpiresAt,
      deliveryOtpAttempts: _deliveryOtpAttempts,
      ...safeDelivery
    } = delivery;
    return safeDelivery;
  }

  private async notifyDeliverySms(
    params: Parameters<AssistantService['sendContextualSms']>[0],
  ) {
    const result = await this.assistant.sendContextualSms(params);
    if (!result.sent) {
      this.logger.warn(`SMS de livraison non accepté (${result.status}).`);
    }
  }

  // -------------------------------------------------------------------
  // Actions du livreur
  // -------------------------------------------------------------------

  private async assertAssignedAgent(user: AuthenticatedUser, deliveryId: string) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { agent: true, subOrder: { include: { store: true, order: true } } },
    });
    if (!delivery) throw new NotFoundException('Course introuvable');
    if (!delivery.agent || delivery.agent.userId !== user.id) {
      throw new ForbiddenException("Cette course ne vous est pas assignée");
    }
    return delivery;
  }

  private async assertAssignedAgentOrSelfDeliveryVendor(
    user: AuthenticatedUser,
    deliveryId: string,
  ) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: { agent: true, subOrder: { include: { store: true, order: true } } },
    });
    if (!delivery) throw new NotFoundException('Course introuvable');
    if (delivery.agent) {
      if (delivery.agent.userId !== user.id) {
        throw new ForbiddenException("Cette course ne vous est pas assignée");
      }
      return delivery;
    }
    if (
      delivery.deliveryOptionCode === 'VENDOR_SELF' &&
      this.isStoreOperator(user, delivery.subOrder.storeId, delivery.subOrder.store.ownerId)
    ) {
      return delivery;
    }
    throw new ForbiddenException("Cette course ne vous est pas assignée");
  }

  async negotiateDeliveryFee(
    user: AuthenticatedUser,
    deliveryId: string,
    dto: { action: 'ACCEPT' | 'COUNTER' | 'PROPOSE' | 'REJECT'; feeUsd: number; googleMapsUrl?: string },
  ) {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      include: {
        agent: { include: { user: { select: { fullName: true, phone: true } } } },
        subOrder: {
          include: {
            store: { include: { owner: { select: { fullName: true, phone: true } } } },
            order: { include: { customer: { select: { fullName: true, phone: true } } } },
          },
        },
      },
    });
    if (!delivery) throw new NotFoundException('Course introuvable');
    if (delivery.status !== 'ASSIGNED') {
      throw new BadRequestException('Le tarif ne peut être négocié qu’avant le retrait du colis.');
    }

    const isDriver = delivery.agent?.userId === user.id;
    const isCustomer = delivery.subOrder.order.customerId === user.id;
    if (!isDriver && !isCustomer) {
      throw new ForbiddenException("Vous n'êtes pas autorisé à négocier cette course");
    }

    const storeDeliverySetting = await this.prisma.platformSetting.findUnique({
      where: { key: getStoreDeliveryConfigKey(delivery.subOrder.storeId) },
    });
    const storeDeliveryConfig = parseStoreDeliveryConfig(storeDeliverySetting?.value);
    if (storeDeliveryConfig.fixedFeeUsd !== null && !storeDeliveryConfig.negotiableWithClient) {
      throw new BadRequestException(
        'La boutique a défini un tarif de livraison fixe non négociable.',
      );
    }

    if (dto.action === 'PROPOSE' && !isDriver) {
      throw new ForbiddenException('Seul le livreur attribué peut proposer un tarif.');
    }
    if (dto.action === 'REJECT' && !isCustomer) {
      throw new ForbiddenException('Seul le client peut refuser le tarif proposé.');
    }
    if (
      dto.action === 'REJECT' &&
      delivery.feeNegotiationStatus !== 'PENDING_CUSTOMER_APPROVAL'
    ) {
      throw new BadRequestException('Aucune proposition de supplément n’attend votre décision.');
    }
    if (
      dto.action === 'ACCEPT' &&
      ((!isCustomer && !isDriver) ||
        (isDriver && !['PENDING_DRIVER', 'COUNTERED'].includes(delivery.feeNegotiationStatus)) ||
        (isCustomer &&
          !['PENDING_DRIVER', 'COUNTERED', 'PENDING_CUSTOMER_APPROVAL'].includes(
            delivery.feeNegotiationStatus,
          )))
    ) {
      throw new BadRequestException('Aucune proposition de tarif n’attend votre décision.');
    }

    const paidOrder = delivery.subOrder.order.status !== 'PENDING_PAYMENT';
    if (
      paidOrder &&
      delivery.subOrder.order.paymentMethodCode === 'CASH_ON_DELIVERY' &&
      dto.action !== 'REJECT'
    ) {
      throw new BadRequestException('La négociation de supplément n’est pas disponible pour les commandes en espèces.');
    }
    const requestedFee = Number(dto.feeUsd);
    if (!Number.isFinite(requestedFee) || requestedFee < 0) {
      throw new BadRequestException('Le tarif proposé est invalide.');
    }
    const nextFee =
      dto.action === 'ACCEPT' || dto.action === 'REJECT'
        ? Number(delivery.negotiatedFeeUsd ?? 0)
        : requestedFee;
    if (paidOrder && nextFee < Number(delivery.basePaidFee)) {
      throw new BadRequestException('Un tarif inférieur nécessite un remboursement et ne peut pas être accepté ici.');
    }
    if (
      paidOrder &&
      dto.action === 'ACCEPT' &&
      isCustomer &&
      nextFee > Number(delivery.basePaidFee)
    ) {
      throw new BadRequestException('Le supplément doit être payé avant que le tarif soit accepté.');
    }

    const nextStatus =
      dto.action === 'REJECT'
        ? 'REJECTED'
        : dto.action === 'ACCEPT' &&
      !(paidOrder && isDriver && nextFee > Number(delivery.basePaidFee))
        ? 'AGREED'
        : dto.action === 'COUNTER' && isCustomer
        ? 'COUNTERED'
        : paidOrder
        ? 'PENDING_CUSTOMER_APPROVAL'
        : 'PENDING_DRIVER';

    let safeGoogleMapsUrl: string | undefined;
    if (dto.googleMapsUrl) {
      let sharedUrl: URL;
      try {
        sharedUrl = new URL(dto.googleMapsUrl.trim());
      } catch {
        throw new BadRequestException('Lien Google Maps invalide');
      }
      const allowedHosts = new Set(['google.com', 'www.google.com', 'maps.google.com', 'maps.app.goo.gl', 'goo.gl']);
      if (sharedUrl.protocol !== 'https:' || !allowedHosts.has(sharedUrl.hostname)) {
        throw new BadRequestException('Le lien doit provenir de Google Maps en HTTPS');
      }
      safeGoogleMapsUrl = sharedUrl.href;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.delivery.update({
        where: { id: deliveryId },
        data: {
          negotiatedFeeUsd: nextFee,
          feeNegotiationStatus: nextStatus,
          ...(dto.action === 'ACCEPT' && nextStatus === 'AGREED' ? { estimatedFee: nextFee } : {}),
          ...(safeGoogleMapsUrl ? { clientGoogleMapsUrl: safeGoogleMapsUrl } : {}),
        },
      });

      if (dto.action === 'ACCEPT' && delivery.subOrder.order.status === 'PENDING_PAYMENT') {
        const order = delivery.subOrder.order;
        const newTotal = Number((Number(order.total) - Number(order.shippingFee) + nextFee).toFixed(2));
        await tx.order.update({
          where: { id: order.id },
          data: { shippingFee: nextFee, total: newTotal },
        });
      }

      return row;
    });

    await this.audit.log({
      actorUserId: user.id,
      action: `delivery.fee_${dto.action.toLowerCase()}`,
      entityType: 'Delivery',
      entityId: deliveryId,
      afterState: { feeUsd: nextFee, feeNegotiationStatus: nextStatus },
    });

    if (nextStatus === 'PENDING_CUSTOMER_APPROVAL') {
      const customer = delivery.subOrder.order.customer;
      const orderNumber = delivery.subOrder.order.orderNumber;
      const amountLabel = `${nextFee.toFixed(2)} ${delivery.subOrder.order.currency}`;
      const fallbackText = `Le livreur propose ${amountLabel} pour ${orderNumber}. Consultez le suivi de la commande et approuvez ou refusez avant l’expédition.`;
      const message = await this.assistant.composeContextualMessage({
        scenario: 'DELIVERY_FEE_PROPOSED',
        channel: 'inapp',
        recipientRole: 'CLIENT',
        recipientName: customer.fullName || undefined,
        facts: { orderNumber, amountLabel, courierName: delivery.agent?.user.fullName },
        requiredTokens: [orderNumber, amountLabel],
        fallbackText,
      });
      await this.notifications
        .notifyUser({
          userId: delivery.subOrder.order.customerId,
          type: 'delivery.fee_proposed',
          title: `Tarif de livraison à approuver · ${orderNumber}`,
          body: message.text,
          data: { deliveryId, orderId: delivery.subOrder.orderId },
        })
        .catch((err) => this.logger.warn(`Notification du tarif proposé non enregistrée (${String(err)}).`));

      if (customer.phone) {
        const smsResult = await this.assistant.sendContextualSms({
          to: customer.phone,
          notificationKey: 'DELIVERY_FEE_PROPOSED_CLIENT',
          scenario: 'DELIVERY_FEE_PROPOSED',
          recipientRole: 'CLIENT',
          recipientName: customer.fullName || undefined,
          facts: { orderNumber, amountLabel },
          requiredTokens: [orderNumber, amountLabel],
          fallbackText: `Le livreur propose ${amountLabel} pour ${orderNumber}. Ouvrez le suivi de la commande pour approuver avant expédition.`,
        });
        if (!smsResult.sent) this.logger.warn(`SMS de proposition de tarif non accepté (${smsResult.status}).`);
      }

      const storeOwner = delivery.subOrder.store.owner;
      const vendorMessage = await this.assistant.composeContextualMessage({
        scenario: 'DELIVERY_FEE_PROPOSED',
        channel: 'inapp',
        recipientRole: 'VENDOR',
        recipientName: storeOwner.fullName || undefined,
        facts: { orderNumber, amountLabel, courierName: delivery.agent?.user.fullName },
        requiredTokens: [orderNumber, amountLabel],
        fallbackText: `Le livreur propose un tarif final de ${amountLabel} pour ${orderNumber}. Le client doit l’approuver et payer tout supplément avant l’expédition.`,
      });
      await this.notifications
        .notifyUser({
          userId: delivery.subOrder.store.ownerId,
          type: 'delivery.fee_proposed',
          title: `Tarif proposé · ${orderNumber}`,
          body: vendorMessage.text,
          data: { deliveryId, orderId: delivery.subOrder.orderId },
        })
        .catch((err) => this.logger.warn(`Notification du vendeur sur le tarif non enregistrée (${String(err)}).`));
      if (storeOwner.phone) {
        const vendorSms = await this.assistant.sendContextualSms({
          to: storeOwner.phone,
          notificationKey: 'DELIVERY_FEE_PROPOSED_VENDOR',
          scenario: 'DELIVERY_FEE_PROPOSED',
          recipientRole: 'VENDOR',
          recipientName: storeOwner.fullName || undefined,
          facts: { orderNumber, amountLabel },
          requiredTokens: [orderNumber, amountLabel],
          fallbackText: `Le livreur propose ${amountLabel} pour ${orderNumber}. Le client doit approuver avant expédition.`,
        });
        if (!vendorSms.sent) this.logger.warn(`SMS de proposition au vendeur non accepté (${vendorSms.status}).`);
      }
    }

    if (nextStatus === 'AGREED' && dto.action === 'ACCEPT') {
      const orderNumber = delivery.subOrder.order.orderNumber;
      const amountLabel = `${nextFee.toFixed(2)} ${delivery.subOrder.order.currency}`;
      const parties = [
        {
          userId: delivery.subOrder.store.ownerId,
          name: delivery.subOrder.store.owner.fullName,
          phone: delivery.subOrder.store.owner.phone,
          role: 'VENDOR' as const,
          notificationKey: 'DELIVERY_FEE_ACCEPTED_VENDOR' as const,
        },
        ...(delivery.agent?.user
          ? [{
              userId: delivery.agent.userId,
              name: delivery.agent.user.fullName,
              phone: delivery.agent.user.phone,
              role: 'DELIVERY' as const,
              notificationKey: 'DELIVERY_FEE_ACCEPTED_DELIVERY' as const,
            }]
          : []),
      ];
      for (const party of parties) {
        const fallbackText = `Le tarif de livraison de ${amountLabel} est convenu pour ${orderNumber}.`;
        const message = await this.assistant.composeContextualMessage({
          scenario: 'DELIVERY_FEE_APPROVED',
          channel: 'inapp',
          recipientRole: party.role,
          recipientName: party.name || undefined,
          facts: { orderNumber, amountLabel },
          requiredTokens: [orderNumber, amountLabel],
          fallbackText,
        });
        await this.notifications
          .notifyUser({
            userId: party.userId,
            type: 'delivery.fee_agreed',
            title: `Tarif convenu · ${orderNumber}`,
            body: message.text,
            data: { deliveryId, orderId: delivery.subOrder.orderId },
          })
          .catch((err) => this.logger.warn(`Notification du tarif convenu non enregistrée (${String(err)}).`));
        if (party.phone) {
          const smsResult = await this.assistant.sendContextualSms({
            to: party.phone,
            notificationKey: party.notificationKey,
            scenario: 'DELIVERY_FEE_APPROVED',
            recipientRole: party.role,
            recipientName: party.name || undefined,
            facts: { orderNumber, amountLabel },
            requiredTokens: [orderNumber, amountLabel],
            fallbackText,
          });
          if (!smsResult.sent) this.logger.warn(`SMS de tarif convenu non accepté (${smsResult.status}).`);
        }
      }
    }

    if (nextStatus === 'REJECTED' && delivery.agent?.user) {
      const agent = delivery.agent.user;
      const orderNumber = delivery.subOrder.order.orderNumber;
      const amountLabel = `${nextFee.toFixed(2)} ${delivery.subOrder.order.currency}`;
      const fallbackText = `Le client a refusé le supplément de ${amountLabel} pour ${orderNumber}. Proposez un autre tarif depuis votre espace livreur.`;
      const message = await this.assistant.composeContextualMessage({
        scenario: 'DELIVERY_FEE_REJECTED',
        channel: 'inapp',
        recipientRole: 'DELIVERY',
        recipientName: agent.fullName || undefined,
        facts: { orderNumber, amountLabel },
        requiredTokens: [orderNumber, amountLabel],
        fallbackText,
      });
      await this.notifications
        .notifyUser({
          userId: delivery.agent.userId,
          type: 'delivery.fee_rejected',
          title: `Tarif refusé · ${orderNumber}`,
          body: message.text,
          data: { deliveryId, orderId: delivery.subOrder.orderId },
        })
        .catch((err) => this.logger.warn(`Notification du refus de tarif non enregistrée (${String(err)}).`));
      if (agent.phone) {
        const smsResult = await this.assistant.sendContextualSms({
          to: agent.phone,
          notificationKey: 'DELIVERY_FEE_REJECTED_DELIVERY',
          scenario: 'DELIVERY_FEE_REJECTED',
          recipientRole: 'DELIVERY',
          recipientName: agent.fullName || undefined,
          facts: { orderNumber, amountLabel },
          requiredTokens: [orderNumber, amountLabel],
          fallbackText: `Le client refuse le supplément de ${amountLabel} pour ${orderNumber}. Proposez un autre tarif dans ZandoGo.`,
        });
        if (!smsResult.sent) this.logger.warn(`SMS de refus de tarif non accepté (${smsResult.status}).`);
      }
    }

    return this.omitDeliveryOtpFields(updated);
  }

  async updateStatus(user: AuthenticatedUser, deliveryId: string, dto: UpdateDeliveryStatusDto) {
    const delivery = await this.assertAssignedAgentOrSelfDeliveryVendor(user, deliveryId);
    const isSelfDelivery = !delivery.agentId && delivery.deliveryOptionCode === 'VENDOR_SELF';
    if (
      dto.status === 'PICKED_UP' &&
      delivery.feeNegotiationStatus !== 'NONE' &&
      delivery.feeNegotiationStatus !== 'AGREED'
    ) {
      throw new BadRequestException('Attendez l’approbation et le paiement du supplément par le client.');
    }

    const data: any = { status: dto.status };
    if (dto.status === 'PICKED_UP') data.pickedUpAt = new Date();

    const updated = await this.prisma.$transaction(async (tx) => {
      const d = await tx.delivery.update({ where: { id: deliveryId }, data });

      if (dto.status === 'PICKED_UP') {
        await tx.order.update({
          where: { id: delivery.subOrder.orderId },
          data: { status: 'OUT_FOR_DELIVERY' },
        });
        await tx.orderStatusHistory.create({
          data: {
            orderId: delivery.subOrder.orderId,
            fromStatus: 'PROCESSING',
            toStatus: 'OUT_FOR_DELIVERY',
            changedByUserId: user.id,
            note: isSelfDelivery
              ? 'Colis pris en charge par la boutique pour livraison'
              : 'Colis récupéré par le livreur',
          },
        });
      }

      if (dto.status === 'FAILED' && delivery.agentId) {
        await tx.deliveryAgent.update({ where: { id: delivery.agentId }, data: { status: 'AVAILABLE' } });
      }

      return d;
    });

    this.tracking.emitStatusChange(deliveryId, updated.status);

    const statusLabel: Record<string, string> = {
      PICKED_UP: isSelfDelivery
        ? 'Colis pris en charge par la boutique pour livraison'
        : 'Colis récupéré par le livreur',
      IN_TRANSIT: isSelfDelivery
        ? 'La boutique est en route avec votre colis'
        : 'Colis en cours d’acheminement',
      FAILED: 'Tentative de livraison échouée',
    };
    const label = statusLabel[updated.status] || updated.status;
    await this.notifications.notifyUser({
      userId: delivery.subOrder.order.customerId,
      type: `delivery.${updated.status.toLowerCase()}`,
      title: `Suivi livraison · ${delivery.subOrder.order.orderNumber}`,
      body: label,
      data: { deliveryId, orderId: delivery.subOrder.orderId, orderNumber: delivery.subOrder.order.orderNumber },
    }).catch(() => {});
    await this.notifications.notifyStoreOperators(delivery.subOrder.storeId, {
      type: `delivery.${updated.status.toLowerCase()}`,
      title: `Suivi livraison · ${delivery.subOrder.order.orderNumber}`,
      body: label,
      data: { deliveryId, orderId: delivery.subOrder.orderId, orderNumber: delivery.subOrder.order.orderNumber },
    });

    return this.omitDeliveryOtpFields(updated);
  }

  /** Ping périodique (toutes les 10-15s côté app livreur) — alimente le tracking live */
  async recordPing(user: AuthenticatedUser, deliveryId: string, dto: PingDto) {
    const delivery = await this.assertAssignedAgent(user, deliveryId);

    await this.prisma.$transaction([
      this.prisma.deliveryTrackingPing.create({
        data: { deliveryId, agentId: delivery.agentId!, lat: dto.lat, lng: dto.lng },
      }),
      this.prisma.deliveryAgent.update({
        where: { id: delivery.agentId! },
        data: { currentLat: dto.lat, currentLng: dto.lng, lastPingAt: new Date() },
      }),
    ]);

    const recordedAt = new Date();
    this.tracking.emitLocationUpdate(deliveryId, dto.lat, dto.lng, recordedAt);

    return { recorded: true };
  }

  /**
   * Permet au client (ou au vendeur/admin) de retrouver la course associée
   * à sa commande sans connaître l'id de la Delivery — seul l'id de commande
   * lui est connu depuis "Mes commandes".
   */
  async getDeliveryForOrder(user: AuthenticatedUser, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { subOrders: true },
    });
    if (!order) throw new NotFoundException('Commande introuvable');

    const isCustomer = order.customerId === user.id;
    const isVendor = order.subOrders.some(
      (so) =>
        user.roles.some(
          (r) =>
            (r.role === RoleName.VENDOR_OWNER || r.role === RoleName.VENDOR_STAFF) &&
            r.scopeId === so.storeId,
        ),
    );
    const isAdmin = user.roles.some(
      (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
    );
    if (!isCustomer && !isVendor && !isAdmin) {
      throw new ForbiddenException('Accès non autorisé à cette commande');
    }

    const seesEverything = isAdmin || isCustomer;
    const myStoreIds = new Set(
      user.roles
        .filter((r) => (r.role === RoleName.VENDOR_OWNER || r.role === RoleName.VENDOR_STAFF) && r.scopeId)
        .map((r) => r.scopeId),
    );
    const visibleSubOrders = seesEverything
      ? order.subOrders
      : order.subOrders.filter((so) => myStoreIds.has(so.storeId));

    const subOrderIds = visibleSubOrders.map((so) => so.id);
    const deliveries = await this.prisma.delivery.findMany({
      where: { subOrderId: { in: subOrderIds } },
      include: {
        agent: { include: { user: { select: { fullName: true, phone: true } } } },
        trackingPings: { orderBy: { recordedAt: 'asc' }, take: 500 },
        subOrder: {
          include: {
            store: { select: { storeName: true, city: true } },
            order: {
              include: {
                deliveryAddress: true,
                paymentTransactions: { select: { methodCode: true, status: true } },
              },
            },
          },
        },
      },
    });
    return deliveries.map((delivery) => this.omitDeliveryOtpFields(delivery));
  }

  async getTracking(user: AuthenticatedUser, deliveryId: string) {
    await assertCanViewDelivery(this.prisma, user, deliveryId);
    return this.prisma.deliveryTrackingPing.findMany({
      where: { deliveryId },
      orderBy: { recordedAt: 'asc' },
      take: 500,
    });
  }

  /**
   * Étape de clôture : preuve de livraison obligatoire, puis c'est ICI
   * (et seulement ici) que le crédit vendeur est déclenché — jamais au
   * moment du paiement. Boucle enfin le cycle commande → paiement →
   * livraison → argent décrit dans le document d'architecture.
   */
  async completeDelivery(user: AuthenticatedUser, deliveryId: string, dto: CompleteDeliveryDto) {
    const delivery = await this.assertAssignedAgentOrSelfDeliveryVendor(user, deliveryId);

    if (dto.proofType !== 'OTP_CODE' && !dto.fileUrl) {
      throw new BadRequestException('Un fichier de preuve (signature/photo) est requis');
    }
    if (dto.proofType === 'OTP_CODE' && !dto.otpValue) {
      throw new BadRequestException('Le code OTP est requis');
    }
    if (dto.proofType === 'OTP_CODE') {
      if (
        !delivery.deliveryOtpHash ||
        !delivery.deliveryOtpExpiresAt ||
        delivery.deliveryOtpExpiresAt <= new Date()
      ) {
        throw new BadRequestException('Le code de remise est absent ou expiré. Utilisez une autre preuve.');
      }
      if (delivery.deliveryOtpAttempts >= DELIVERY_OTP_MAX_ATTEMPTS) {
        throw new BadRequestException('Le nombre de tentatives de vérification du code est dépassé.');
      }
      const attempt = await this.prisma.delivery.updateMany({
        where: {
          id: deliveryId,
          deliveryOtpAttempts: { lt: DELIVERY_OTP_MAX_ATTEMPTS },
        },
        data: { deliveryOtpAttempts: { increment: 1 } },
      });
      if (attempt.count !== 1) {
        throw new BadRequestException('Le nombre de tentatives de vérification du code est dépassé.');
      }
      if (!(await bcrypt.compare(dto.otpValue!, delivery.deliveryOtpHash))) {
        throw new BadRequestException('Le code de remise est incorrect.');
      }
    }
    let cleanProofUrl: string | undefined;
    if (dto.proofType !== 'OTP_CODE' && dto.fileUrl) {
      const trimmed = dto.fileUrl.trim();
      if (!isSafeMediaReference(trimmed, ['delivery-proofs', 'chat'])) {
        throw new BadRequestException('Fichier preuve invalide ou format non autorisé');
      }
      if (trimmed.startsWith('delivery-proofs/')) {
        this.uploads.assertOwnedKey(user, 'DELIVERY_PROOF', trimmed);
      } else if (trimmed.startsWith('chat/')) {
        this.uploads.assertOwnedKey(user, 'CHAT_IMAGE', trimmed);
      }
      cleanProofUrl = trimmed;
    }

    const deliveredAt = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.deliveryProof.create({
        data: {
          deliveryId,
          type: dto.proofType,
          fileUrl: cleanProofUrl,
          otpValue: null,
          verifiedAt: deliveredAt,
        },
      });

      const updatedDelivery = await tx.delivery.update({
        where: { id: deliveryId },
        data: {
          status: 'DELIVERED',
          deliveredAt,
          finalFee: delivery.estimatedFee,
          deliveryOtpHash: null,
          deliveryOtpExpiresAt: null,
        },
      });

      await tx.orderSubOrder.update({
        where: { id: delivery.subOrderId },
        data: { status: 'DELIVERED' },
      });

      await tx.order.update({
        where: { id: delivery.subOrder.orderId },
        data: { status: 'DELIVERED' },
      });

      await tx.orderStatusHistory.create({
        data: {
          orderId: delivery.subOrder.orderId,
          fromStatus: 'OUT_FOR_DELIVERY',
          toStatus: 'DELIVERED',
          changedByUserId: user.id,
          note: `Livraison confirmée (preuve : ${dto.proofType})`,
        },
      });

      if (delivery.agentId) {
        await tx.deliveryAgent.update({ where: { id: delivery.agentId }, data: { status: 'AVAILABLE' } });
      }

      return updatedDelivery;
    });

    // Si la commande est payée en cash, c'est maintenant que l'encaissement
    // est officiellement enregistré (géolocalisé et horodaté).
    if (delivery.subOrder.order.status !== 'PAID') {
      const pendingCash = await this.prisma.paymentTransaction.findFirst({
        where: { orderId: delivery.subOrder.orderId, methodCode: 'CASH_ON_DELIVERY', status: 'PENDING' },
      });
      if (pendingCash) {
        await this.payments.confirmCashOnDelivery(delivery.subOrder.orderId, dto.lat, dto.lng);
      }
    }

    // Déblocage du cycle financier : crédit vendeur (LOCKED, 48h) + commission plateforme (AVAILABLE)
    await this.wallets.creditOrderFundsOnDelivery(delivery.subOrderId, deliveredAt);
    if (delivery.agentId) {
      await this.wallets.creditDeliveryAgentFunds(
        delivery.agentId,
        deliveryId,
        Number(delivery.negotiatedFeeUsd ?? delivery.estimatedFee),
      );
    }

    this.tracking.emitStatusChange(deliveryId, 'DELIVERED');

    const deliveredFallback = `Bonne nouvelle ! Votre commande ${delivery.subOrder.order.orderNumber} vient d’être remise. Merci pour votre confiance sur ZandoGo !`;
    const deliveredMsg = await this.assistant.composeContextualMessage({
      scenario: 'DELIVERY_COMPLETED',
      channel: 'inapp',
      recipientRole: 'CLIENT',
      facts: {
        orderNumber: delivery.subOrder.order.orderNumber,
        proofType: dto.proofType,
      },
      requiredTokens: [delivery.subOrder.order.orderNumber],
      fallbackText: deliveredFallback,
    });

    await this.notifications
      .notifyUser({
        userId: delivery.subOrder.order.customerId,
        type: 'delivery.completed',
        title: `Colis remis · ${delivery.subOrder.order.orderNumber}`,
        body: deliveredMsg.text,
        data: { deliveryId, orderId: delivery.subOrder.orderId },
      })
      .catch(() => {});

    try {
      const customer = await this.prisma.user.findUnique({
        where: { id: delivery.subOrder.order.customerId },
        select: { fullName: true, phone: true },
      });
      if (customer?.phone) {
        const orderNumber = delivery.subOrder.order.orderNumber;
        const fallbackText = `La commande ${orderNumber} vient d’être remise. Merci d’avoir choisi ZandoGo.`;
        const smsResult = await this.assistant.sendContextualSms({
          to: customer.phone,
          notificationKey: 'DELIVERY_COMPLETED_CLIENT',
          scenario: 'DELIVERY_COMPLETED',
          recipientRole: 'CLIENT',
          recipientName: customer.fullName || undefined,
          facts: { orderNumber, deliveryStatus: 'Remise au client' },
          requiredTokens: [orderNumber],
          fallbackText,
        });
        if (!smsResult.sent) {
          this.logger.warn(`SMS de livraison terminée non accepté (${smsResult.status}).`);
        }
      }
    } catch (err) {
      this.logger.warn(`SMS de livraison terminée non envoyé (${String(err)}).`);
    }

    await this.audit.log({
      actorUserId: user.id,
      action: 'delivery.complete',
      entityType: 'Delivery',
      entityId: deliveryId,
      afterState: { deliveredAt, proofType: dto.proofType },
    });

    return this.omitDeliveryOtpFields(result);
  }
}
