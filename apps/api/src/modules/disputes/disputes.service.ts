import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DisputeStatus, RoleName } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { evaluateCustomerDisputeEligibility } from '../../common/commerce-rules';
import { isSafeMediaReference } from '../../common/security-rules';
import { WalletsService } from '../wallets/wallets.service';
import { AssistantService } from '../assistant/assistant.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { UploadsService } from '../uploads/uploads.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { OpenDisputeDto } from './dto/open-dispute.dto';
import { AddDisputeMessageDto } from './dto/add-dispute-message.dto';
import { ResolveDisputeDto } from './dto/resolve-dispute.dto';

const SLA_HOURS = 48; // règle de gestion validée

@Injectable()
export class DisputesService {
  private readonly logger = new Logger(DisputesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly wallets: WalletsService,
    private readonly notifications: NotificationsGateway,
    private readonly assistant: AssistantService,
    private readonly uploads: UploadsService,
  ) {}

  private sanitizeIncomingEvidence(user: AuthenticatedUser, dto: OpenDisputeDto): string[] {
    const raw = [
      ...(Array.isArray(dto.evidenceUrls) ? dto.evidenceUrls : []),
      ...(Array.isArray(dto.evidenceImages) ? dto.evidenceImages : []),
    ];
    const clean: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (!isSafeMediaReference(trimmed, ['disputes', 'chat'])) {
        throw new BadRequestException('Preuve photo invalide ou format non autorisé (SVG/script bloqué)');
      }
      if (trimmed.startsWith('disputes/')) {
        this.uploads.assertOwnedKey(user, 'DISPUTE_EVIDENCE', trimmed);
      } else if (trimmed.startsWith('chat/')) {
        this.uploads.assertOwnedKey(user, 'CHAT_IMAGE', trimmed);
      }
      if (!clean.includes(trimmed)) {
        clean.push(trimmed);
      }
      if (clean.length >= 5) break;
    }
    return clean;
  }

  private async hydrateEvidence<T extends { evidenceUrls?: unknown }>(dispute: T): Promise<T & { evidenceUrls: string[]; evidenceImages: string[] }> {
    const entries = Array.isArray(dispute.evidenceUrls)
      ? dispute.evidenceUrls.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const resolved = await Promise.all(
      entries.map(async (entry) => {
        if (entry.startsWith('disputes/') || entry.startsWith('chat/')) {
          try {
            return await this.uploads.signedReadUrl(entry);
          } catch {
            return entry;
          }
        }
        return entry;
      }),
    );
    return {
      ...dispute,
      evidenceUrls: resolved,
      evidenceImages: resolved,
    };
  }

  /**
   * Le client OU le vendeur peuvent ouvrir un litige. Dès l'ouverture, les
   * fonds encore verrouillés (LOCKED) de cette commande sont gelés
   * immédiatement (HELD_FOR_DISPUTE) — voir WalletsService.holdFundsForDispute.
   */
  async openDispute(user: AuthenticatedUser, dto: OpenDisputeDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: {
        deliveryAddress: true,
        customer: { select: { addresses: { orderBy: { isDefault: 'desc' }, take: 1 } } },
        paymentTransactions: { where: { status: 'SUCCESS' }, orderBy: { createdAt: 'desc' }, take: 1 },
        statusHistory: { orderBy: { createdAt: 'desc' } },
        subOrders: {
          include: {
            delivery: true,
            store: {
              select: {
                id: true,
                city: true,
                owner: { select: { addresses: { orderBy: { isDefault: 'desc' }, take: 1 } } },
              },
            },
          },
        },
      },
    });
    if (!order) throw new NotFoundException('Commande introuvable');

    const isCustomer = order.customerId === user.id;
    const isVendor = order.subOrders.some((so) =>
      user.roles.some((r) => r.role === RoleName.VENDOR_OWNER && r.scopeId === so.storeId),
    );
    if (!isCustomer && !isVendor) {
      throw new ForbiddenException("Vous n'êtes pas partie prenante de cette commande");
    }

    if (!['DELIVERED', 'OUT_FOR_DELIVERY', 'SHIPPED', 'PROCESSING'].includes(order.status)) {
      throw new BadRequestException(
        'Un litige ne peut être ouvert que sur une commande en cours ou livrée',
      );
    }

    const deliveredEntry = order.statusHistory.find((h) => h.toStatus === 'DELIVERED');
    const deliveredAtFromDelivery = order.subOrders.find((so) => so.delivery?.deliveredAt)?.delivery?.deliveredAt;
    const referenceDate =
      deliveredAtFromDelivery ??
      deliveredEntry?.createdAt ??
      order.paymentTransactions[0]?.confirmedAt ??
      order.createdAt;
    const customerCity =
      order.deliveryAddress?.ville ??
      order.deliveryAddress?.commune ??
      order.customer?.addresses?.[0]?.ville ??
      null;
    const vendorCities = order.subOrders.map(
      (so) => so.store.city ?? so.store.owner?.addresses?.[0]?.ville ?? null,
    );
    const disputeEligibility = evaluateCustomerDisputeEligibility({
      isCustomer: isCustomer && !isVendor,
      customerCity,
      vendorCities,
      referenceDate,
    });
    if (!disputeEligibility.canOpenDispute) {
      throw new ForbiddenException(
        disputeEligibility.reasonIfBlocked ||
          'Le délai de 48h pour déclarer un litige dans la même ville est expiré.',
      );
    }

    const existingOpen = await this.prisma.dispute.findFirst({
      where: {
        orderId: dto.orderId,
        status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
      },
    });
    if (existingOpen) {
      throw new ConflictException('Un litige est déjà en cours sur cette commande');
    }

    const openedAt = new Date();
    const slaDeadline = new Date(openedAt.getTime() + SLA_HOURS * 60 * 60 * 1000);
    const isCritical = dto.severity === 'HIGH';
    const sanitizedEvidence = this.sanitizeIncomingEvidence(user, dto);

    const dispute = await this.prisma.$transaction(async (tx) => {
      const created = await tx.dispute.create({
        data: {
          orderId: dto.orderId,
          orderItemId: dto.orderItemId,
          raisedByUserId: user.id,
          reasonCategory: dto.reasonCategory,
          severity: dto.severity ?? 'MEDIUM',
          payoutFrozen: isCritical,
          description: dto.description,
          evidenceUrls: sanitizedEvidence,
          status: DisputeStatus.OPEN,
          openedAt,
          slaDeadline,
        },
      });

      await tx.order.update({ where: { id: dto.orderId }, data: { status: 'DISPUTED' } });

      if (isCritical && order.subOrders.length > 0) {
        const storeIds = order.subOrders.map((s) => s.storeId);
        await tx.vendorStore.updateMany({
          where: { id: { in: storeIds } },
          data: {
            payoutBlocked: true,
            payoutBlockReason: `Retraits bloqués automatiquement : litige pertinent sur la commande ${order.orderNumber}.`,
          },
        });
      }

      return created;
    });

    await this.wallets.holdFundsForDispute(dto.orderId);

    await this.audit.log({
      actorUserId: user.id,
      action: 'dispute.open',
      entityType: 'Dispute',
      entityId: dispute.id,
      afterState: {
        orderId: dto.orderId,
        reasonCategory: dto.reasonCategory,
        severity: dispute.severity,
        payoutFrozen: dispute.payoutFrozen,
        slaDeadline,
      },
    });

    for (const so of order.subOrders) {
      await this.notifications.notifyStoreOperators(
        so.storeId,
        {
          type: 'dispute.opened',
          title: `Litige ouvert · ${order.orderNumber}`,
          body: `Motif : ${dto.reasonCategory}. Consultez le dossier pour répondre rapidement.`,
          data: { disputeId: dispute.id, orderId: dto.orderId, storeId: so.storeId },
        },
        user.id,
      );
    }
    await this.notifications.notifyAdmins(
      {
        type: 'dispute.opened',
        title: `Nouveau litige · ${order.orderNumber}`,
        body: `Motif : ${dto.reasonCategory} (sévérité : ${dispute.severity}).`,
        data: { disputeId: dispute.id, orderId: dto.orderId },
      },
      user.id,
    );

    return this.hydrateEvidence(dispute);
  }

  async addMessage(user: AuthenticatedUser, disputeId: string, dto: AddDisputeMessageDto) {
    const dispute = await this.getDisputeForUser(user, disputeId);

    if (dispute.status.startsWith('RESOLVED')) {
      throw new BadRequestException('Ce litige est déjà résolu, la discussion est clôturée');
    }

    const msg = await this.prisma.disputeMessage.create({
      data: { disputeId, senderId: user.id, content: dto.content, attachmentUrl: dto.attachmentUrl },
    });

    const preview = String(dto.content || 'Nouvelle pièce jointe').slice(0, 120);
    if (dispute.order.customerId !== user.id) {
      await this.notifications.notifyUser({
        userId: dispute.order.customerId,
        type: 'dispute.message',
        title: `Réponse sur le litige · ${dispute.order.orderNumber}`,
        body: preview,
        data: { disputeId, orderId: dispute.orderId },
      }).catch(() => {});
    }
    for (const so of dispute.order.subOrders) {
      await this.notifications.notifyStoreOperators(
        so.storeId,
        {
          type: 'dispute.message',
          title: `Message litige · ${dispute.order.orderNumber}`,
          body: preview,
          data: { disputeId, orderId: dispute.orderId, storeId: so.storeId },
        },
        user.id,
      );
    }
    await this.notifications.notifyAdmins(
      {
        type: 'dispute.message',
        title: `Nouveau message litige · ${dispute.order.orderNumber}`,
        body: preview,
        data: { disputeId, orderId: dispute.orderId },
      },
      user.id,
    );

    return msg;
  }

  private async getDisputeForUser(user: AuthenticatedUser, disputeId: string) {
    const dispute = await this.prisma.dispute.findUnique({
      where: { id: disputeId },
      include: { order: { include: { subOrders: true } } },
    });
    if (!dispute) throw new NotFoundException('Litige introuvable');

    const isAdmin = user.roles.some(
      (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
    );
    const isCustomer = dispute.order.customerId === user.id;
    const isVendor = dispute.order.subOrders.some((so) =>
      user.roles.some((r) => r.role === RoleName.VENDOR_OWNER && r.scopeId === so.storeId),
    );

    if (!isAdmin && !isCustomer && !isVendor) {
      throw new ForbiddenException('Accès non autorisé à ce litige');
    }

    return dispute;
  }

  async getDispute(user: AuthenticatedUser, disputeId: string) {
    await this.getDisputeForUser(user, disputeId);
    const found = await this.prisma.dispute.findUnique({
      where: { id: disputeId },
      include: { messages: { orderBy: { sentAt: 'asc' } }, order: true },
    });
    if (!found) throw new NotFoundException('Litige introuvable');
    return this.hydrateEvidence(found);
  }

  /** File d'attente admin, triée par échéance — pour ne jamais dépasser le SLA de 48h */
  async listOpenDisputes() {
    const rows = await this.prisma.dispute.findMany({
      where: { status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] } },
      orderBy: { slaDeadline: 'asc' },
      include: {
        order: {
          select: {
            orderNumber: true,
            total: true,
            currency: true,
            subOrders: {
              include: { store: { select: { id: true, storeName: true, payoutBlocked: true } } },
            },
          },
        },
      },
    });
    return Promise.all(rows.map((row) => this.hydrateEvidence(row)));
  }

  async setStorePayoutFreeze(
    admin: AuthenticatedUser,
    disputeId: string,
    blocked: boolean,
    reason?: string,
  ) {
    const dispute = await this.prisma.dispute.findUnique({
      where: { id: disputeId },
      include: { order: { include: { subOrders: true } } },
    });
    if (!dispute) throw new NotFoundException('Litige introuvable');

    const storeIds = Array.from(new Set(dispute.order.subOrders.map((s) => s.storeId)));
    const blockReason =
      reason ||
      `Retraits vendeur bloqués suite au litige pertinent sur la commande ${dispute.order.orderNumber}.`;

    await this.prisma.$transaction(async (tx) => {
      await tx.dispute.update({
        where: { id: disputeId },
        data: { payoutFrozen: blocked },
      });

      if (storeIds.length > 0) {
        await tx.vendorStore.updateMany({
          where: { id: { in: storeIds } },
          data: {
            payoutBlocked: blocked,
            payoutBlockReason: blocked ? blockReason : null,
          },
        });
      }
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: blocked ? 'dispute.payout_freeze' : 'dispute.payout_unfreeze',
      entityType: 'Dispute',
      entityId: disputeId,
      afterState: { storeIds, payoutFrozen: blocked, reason: blockReason },
    });

    return { disputeId, storeIds, payoutBlocked: blocked, reason: blocked ? blockReason : null };
  }

  async resolveDispute(admin: AuthenticatedUser, disputeId: string, dto: ResolveDisputeDto) {
    const isSuperAdmin = admin.roles.some((r) => r.role === RoleName.SUPER_ADMIN);
    if (!isSuperAdmin) {
      throw new ForbiddenException(
        'Seul un SUPER_ADMIN peut trancher un litige, après consultation du vendeur',
      );
    }

    const dispute = await this.prisma.dispute.findUnique({
      where: { id: disputeId },
      include: {
        raisedBy: { select: { fullName: true, phone: true } },
        order: {
          include: {
            customer: { select: { fullName: true, phone: true } },
            subOrders: {
              include: {
                store: { include: { owner: { select: { fullName: true, phone: true } } } },
              },
            },
          },
        },
      },
    });
    if (!dispute) throw new NotFoundException('Litige introuvable');
    if (dispute.status.startsWith('RESOLVED')) {
      throw new BadRequestException('Ce litige a déjà été résolu');
    }

    if (dto.status === DisputeStatus.RESOLVED_PARTIAL && dto.amountRefunded === undefined) {
      throw new BadRequestException('amountRefunded est requis pour une résolution partielle');
    }

    let subOrder = dispute.order.subOrders[0];
    if (dispute.orderItemId) {
      const item = await this.prisma.orderItem.findUnique({ where: { id: dispute.orderItemId } });
      const targeted = item && dispute.order.subOrders.find((so) => so.id === item.subOrderId);
      if (targeted) subOrder = targeted;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.dispute.update({
        where: { id: disputeId },
        data: {
          status: dto.status,
          payoutFrozen: false,
          resolutionNote: dto.resolutionNote,
          resolvedByAdminId: admin.id,
          resolvedAt: new Date(),
        },
      });

      const newOrderStatus =
        dto.status === DisputeStatus.RESOLVED_RELEASE ? 'DELIVERED' : 'REFUNDED';
      await tx.order.update({ where: { id: dispute.orderId }, data: { status: newOrderStatus } });

      if (subOrder) {
        const remainingFrozen = await tx.dispute.count({
          where: {
            id: { not: disputeId },
            payoutFrozen: true,
            status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
            order: { subOrders: { some: { storeId: subOrder.storeId } } },
          },
        });
        if (remainingFrozen === 0) {
          await tx.vendorStore.update({
            where: { id: subOrder.storeId },
            data: { payoutBlocked: false, payoutBlockReason: null },
          });
        }
      }
    });

    if (dto.status === DisputeStatus.RESOLVED_RELEASE) {
      await this.wallets.releaseHeldFunds(dispute.orderId);
    }

    if (dto.status === DisputeStatus.RESOLVED_REFUND) {
      const vendorAmount = Number(subOrder.subtotal) - Number(subOrder.commissionAmount);
      await this.wallets.reverseOrderFunds(subOrder.id, vendorAmount, Number(subOrder.commissionAmount));
    }

    if (dto.status === DisputeStatus.RESOLVED_PARTIAL && dto.amountRefunded !== undefined) {
      await this.wallets.reverseOrderFunds(subOrder.id, dto.amountRefunded, 0);
    }

    await this.audit.log({
      actorUserId: admin.id,
      action: 'dispute.resolve',
      entityType: 'Dispute',
      entityId: disputeId,
      afterState: { status: dto.status, resolutionNote: dto.resolutionNote, amountRefunded: dto.amountRefunded },
    });

    const disputeFallback = `Bonjour, l’arbitrage de votre commande ${dispute.order.orderNumber} est terminé : ${dto.resolutionNote}`;
    const disputeMsg = await this.assistant.composeContextualMessage({
      scenario: 'DISPUTE_UPDATE',
      channel: 'inapp',
      recipientRole: 'CLIENT',
      facts: {
        orderNumber: dispute.order.orderNumber,
        decision: dto.status,
        resolutionNote: dto.resolutionNote,
      },
      requiredTokens: [dispute.order.orderNumber],
      fallbackText: disputeFallback,
    });

    await this.notifications.notifyUser({
      userId: dispute.raisedByUserId,
      type: 'dispute.resolved',
      title: `Décision rendue pour ${dispute.order.orderNumber}`,
      body: disputeMsg.text,
      data: { disputeId, status: dto.status },
    });

    const amountLabel =
      dto.status === DisputeStatus.RESOLVED_PARTIAL && dto.amountRefunded !== undefined
        ? `${Number(dto.amountRefunded).toFixed(2)} ${dispute.order.currency}`
        : dto.status === DisputeStatus.RESOLVED_REFUND && subOrder
          ? `${Number(subOrder.subtotal).toFixed(2)} ${dispute.order.currency}`
          : `0.00 ${dispute.order.currency}`;
    const decisionLabel =
      dto.status === DisputeStatus.RESOLVED_RELEASE
        ? 'Décision en faveur du vendeur; les fonds sont libérés'
        : dto.status === DisputeStatus.RESOLVED_PARTIAL
          ? 'Remboursement partiel décidé'
          : 'Remboursement total décidé';

    if (dispute.order.customer.phone) {
      try {
        const smsResult = await this.assistant.sendContextualSms({
          to: dispute.order.customer.phone,
          notificationKey: 'DISPUTE_RESOLVED_CLIENT',
          scenario: 'DISPUTE_UPDATE',
          recipientRole: 'CLIENT',
          recipientName: dispute.order.customer.fullName || undefined,
          facts: {
            orderNumber: dispute.order.orderNumber,
            decision: decisionLabel,
            amountLabel,
          },
          requiredTokens: [dispute.order.orderNumber, amountLabel],
          fallbackText: `Litige ${dispute.order.orderNumber} résolu : ${decisionLabel}. Montant remboursé : ${amountLabel}.`,
        });
        if (!smsResult.sent) {
          this.logger.warn(`SMS de résolution de litige client non accepté (${smsResult.status}).`);
        }
      } catch (err) {
        this.logger.warn(`SMS de résolution de litige client non envoyé (${String(err)}).`);
      }
    }

    if (subOrder?.store.owner.phone) {
      try {
        const smsResult = await this.assistant.sendContextualSms({
          to: subOrder.store.owner.phone,
          notificationKey: 'DISPUTE_RESOLVED_VENDOR',
          scenario: 'DISPUTE_UPDATE',
          recipientRole: 'VENDOR',
          recipientName: subOrder.store.owner.fullName || undefined,
          facts: {
            orderNumber: dispute.order.orderNumber,
            storeName: subOrder.store.storeName,
            decision: decisionLabel,
            amountLabel,
          },
          requiredTokens: [dispute.order.orderNumber, amountLabel],
          fallbackText: `Litige ${dispute.order.orderNumber} résolu : ${decisionLabel}. Ajustement : ${amountLabel}.`,
        });
        if (!smsResult.sent) {
          this.logger.warn(`SMS de résolution de litige vendeur non accepté (${smsResult.status}).`);
        }
      } catch (err) {
        this.logger.warn(`SMS de résolution de litige vendeur non envoyé (${String(err)}).`);
      }
    }

    return this.prisma.dispute.findUnique({ where: { id: disputeId } });
  }
}
