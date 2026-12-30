import { BadGatewayException, BadRequestException, ForbiddenException, forwardRef, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Currency, PayoutStatus, RoleName } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { resolveVendorSettlementEligibility } from '../../common/commerce-rules';
import { getPrimaryAppUrl } from '../../common/security-rules';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { AssistantService } from '../assistant/assistant.service';
import { FinanceService } from '../finance/finance.service';
import { MaishaPayService } from '../payments/maishapay.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { RequestPayoutDto } from './dto/request-payout.dto';

const RETENTION_HOURS = 48; // règle de gestion par défaut : 48h à compter du paiement (désactivable par Super Admin)

@Injectable()
export class WalletsService {
  private readonly logger = new Logger(WalletsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly finance: FinanceService,
    private readonly assistant: AssistantService,
    private readonly notifications: NotificationsGateway,
    @Inject(forwardRef(() => MaishaPayService))
    private readonly maishaPay: MaishaPayService,
  ) {}

  private async writeLedgerEntry(
    tx: any,
    walletId: string,
    type: 'CREDIT' | 'DEBIT',
    amount: number,
    referenceType: string,
    referenceId: string,
    status: 'LOCKED' | 'AVAILABLE' | 'HELD_FOR_DISPUTE',
    availableAt: Date | null,
  ) {
    const delta = type === 'CREDIT' ? amount : -amount;
    let updatedWallet: { currency: Currency; balance: unknown } | null;
    if (type === 'DEBIT' && referenceType === 'WITHDRAWAL') {
      const updated = await tx.wallet.updateMany({
        where: { id: walletId, balance: { gte: amount } },
        data: { balance: { decrement: amount } },
      });
      if (updated.count === 0) {
        throw new BadRequestException('Solde insuffisant pour effectuer ce retrait');
      }
      updatedWallet = await tx.wallet.findUnique({ where: { id: walletId } });
    } else {
      updatedWallet = await tx.wallet.update({
        where: { id: walletId },
        data: { balance: { increment: delta } },
      });
    }
    if (!updatedWallet) throw new NotFoundException('Wallet introuvable');

    const balanceAfter = Number(updatedWallet.balance);

    return tx.walletTransaction.create({
      data: {
        walletId,
        type,
        amount,
        currency: updatedWallet.currency,
        referenceType,
        referenceId,
        status,
        availableAt,
        balanceAfter,
      },
    });
  }

  /**
   * Appelé immédiatement à la confirmation du paiement client (Mobile Money / Carte) :
   * le délai de rétention de 48 heures commence dès `paidAt`, sauf si le Super Admin
   * autorise un retrait immédiat.
   */
  async creditOrderFundsOnPayment(orderId: string, paidAt: Date) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { subOrders: true },
    });
    if (!order) throw new NotFoundException('Commande introuvable');

    for (const subOrder of order.subOrders) {
      await this.creditSubOrderIdempotent(subOrder.id, paidAt);
    }
  }

  /**
   * Idempotent : appelé soit à la confirmation du paiement (`paidAt`), soit à la
   * livraison (`deliveredAt` pour les commandes cash à la livraison).
   * Évite tout double crédit si les fonds ont déjà été comptabilisés au paiement.
   */
  async creditOrderFundsOnDelivery(subOrderId: string, deliveredAt: Date) {
    return this.creditSubOrderIdempotent(subOrderId, deliveredAt);
  }

  async creditDeliveryAgentFunds(agentId: string, deliveryId: string, amount: number) {
    if (!Number.isFinite(amount) || amount <= 0) return null;

    const result = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.walletTransaction.findFirst({
        where: { referenceType: 'DELIVERY_FEE', referenceId: deliveryId },
      });
      if (existing) return { transaction: existing, created: false };

      const wallet = await tx.wallet.upsert({
        where: {
          ownerType_ownerId_currency: {
            ownerType: 'DELIVERY_AGENT',
            ownerId: agentId,
            currency: Currency.USD,
          },
        },
        update: {},
        create: {
          ownerType: 'DELIVERY_AGENT',
          ownerId: agentId,
          currency: Currency.USD,
          balance: 0,
        },
      });

      return {
        transaction: await this.writeLedgerEntry(
          tx,
          wallet.id,
          'CREDIT',
          Number(amount.toFixed(2)),
          'DELIVERY_FEE',
          deliveryId,
          'AVAILABLE',
          null,
        ),
        created: true,
      };
    });

    if (result.created) {
      try {
        const [agent, delivery] = await Promise.all([
          this.prisma.deliveryAgent.findUnique({
            where: { id: agentId },
            include: { user: { select: { fullName: true, phone: true } } },
          }),
          this.prisma.delivery.findUnique({
            where: { id: deliveryId },
            include: { subOrder: { include: { order: { select: { orderNumber: true } } } } },
          }),
        ]);
        if (agent?.user.phone && delivery) {
          const amountLabel = `${Number(amount.toFixed(2)).toFixed(2)} ${result.transaction.currency}`;
          const orderNumber = delivery.subOrder.order.orderNumber;
          await this.notifyTransactionSms(
            {
              to: agent.user.phone,
              notificationKey: 'DELIVERY_FEE_CREDITED_DELIVERY',
              scenario: 'DELIVERY_FEE_CREDITED',
              recipientRole: 'DELIVERY',
              recipientName: agent.user.fullName || undefined,
              facts: { orderNumber, amountLabel, walletStatus: 'Disponible' },
              requiredTokens: [orderNumber, amountLabel],
              fallbackText: `Frais de livraison de ${amountLabel} pour la commande ${orderNumber} ajoutés à votre portefeuille. Le montant est disponible.`,
            },
            'crédit livreur',
          );
        }
      } catch (err) {
        this.logger.warn(`Notification du crédit livreur non envoyée (${String(err)}).`);
      }
    }

    return result.transaction;
  }

  private async creditSubOrderIdempotent(subOrderId: string, anchorDate: Date) {
    const existing = await this.prisma.walletTransaction.findFirst({
      where: { referenceType: 'ORDER_PAYOUT', referenceId: subOrderId },
    });
    if (existing) {
      return existing;
    }

    const subOrder = await this.prisma.orderSubOrder.findUnique({
      where: { id: subOrderId },
      include: {
        order: true,
        store: { include: { owner: { select: { fullName: true, phone: true } } } },
      },
    });
    if (!subOrder) throw new NotFoundException('Sous-commande introuvable');

    const [pricing, storeImmediateSetting, openDispute] = await Promise.all([
      this.finance.getPlatformPricing(),
      this.prisma.platformSetting.findUnique({
        where: { key: `store_immediate_withdrawal:${subOrder.storeId}` },
      }),
      this.prisma.dispute.findFirst({
        where: {
          orderId: subOrder.orderId,
          status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
        },
      }),
    ]);

    const settlement = resolveVendorSettlementEligibility({
      storePayoutBlocked: Boolean(subOrder.store.payoutBlocked),
      hasOpenDispute: Boolean(openDispute),
      globalImmediateWithdrawal: Boolean(pricing.allowImmediateVendorWithdrawal),
      storeImmediateWithdrawal: (storeImmediateSetting?.value as { enabled?: boolean } | null)?.enabled,
    });

    const vendorAmount = Math.max(0, Number(subOrder.subtotal) - Number(subOrder.commissionAmount));
    const availableAt = settlement.canReleaseImmediately
      ? anchorDate
      : new Date(anchorDate.getTime() + RETENTION_HOURS * 60 * 60 * 1000);

    const result = await this.prisma.$transaction(async (tx) => {
      const again = await tx.walletTransaction.findFirst({
        where: { referenceType: 'ORDER_PAYOUT', referenceId: subOrderId },
      });
      if (again) return { transaction: again, created: false };

      const vendorWallet = await tx.wallet.upsert({
        where: {
          ownerType_ownerId_currency: {
            ownerType: 'VENDOR',
            ownerId: subOrder.storeId,
            currency: subOrder.order.currency,
          },
        },
        update: {},
        create: {
          ownerType: 'VENDOR',
          ownerId: subOrder.storeId,
          currency: subOrder.order.currency,
          balance: 0,
        },
      });

      const platformWallet = await tx.wallet.upsert({
        where: {
          ownerType_ownerId_currency: {
            ownerType: 'PLATFORM',
            ownerId: 'platform',
            currency: subOrder.order.currency,
          },
        },
        update: {},
        create: {
          ownerType: 'PLATFORM',
          ownerId: 'platform',
          currency: subOrder.order.currency,
          balance: 0,
        },
      });

      const vendorTransaction = await this.writeLedgerEntry(
        tx,
        vendorWallet.id,
        'CREDIT',
        vendorAmount,
        'ORDER_PAYOUT',
        subOrderId,
        settlement.initialTxStatus,
        availableAt,
      );

      await this.writeLedgerEntry(
        tx,
        platformWallet.id,
        'CREDIT',
        Number(subOrder.commissionAmount),
        'COMMISSION',
        subOrderId,
        'AVAILABLE',
        null,
      );

      return { transaction: vendorTransaction, created: true };
    });

    if (result.created && vendorAmount > 0 && subOrder.store.owner.phone) {
      const amountLabel = `${vendorAmount.toFixed(2)} ${subOrder.order.currency}`;
      const settlementLabel =
        settlement.initialTxStatus === 'AVAILABLE'
          ? 'disponible immédiatement'
          : settlement.initialTxStatus === 'HELD_FOR_DISPUTE'
            ? 'retenu pendant l’examen du litige'
            : 'protégé pendant 48 heures';
      await this.notifyTransactionSms(
        {
          to: subOrder.store.owner.phone,
          notificationKey: 'VENDOR_ORDER_CREDITED_VENDOR',
          scenario: 'VENDOR_ORDER_CREDITED',
          recipientRole: 'VENDOR',
          recipientName: subOrder.store.owner.fullName || undefined,
          facts: {
            orderNumber: subOrder.order.orderNumber,
            storeName: subOrder.store.storeName,
            amountLabel,
            settlementStatus: settlementLabel,
          },
          requiredTokens: [subOrder.order.orderNumber, amountLabel],
          fallbackText: `Votre vente de ${amountLabel} pour la commande ${subOrder.order.orderNumber} est créditée et ${settlementLabel}.`,
        },
        'crédit vendeur',
      );
    }

    return result.transaction;
  }

  private async notifyTransactionSms(
    params: Parameters<AssistantService['sendContextualSms']>[0],
    eventLabel: string,
  ) {
    try {
      const result = await this.assistant.sendContextualSms(params);
      if (!result.sent) {
        this.logger.warn(`SMS ${eventLabel} non accepté (${result.status}).`);
      }
    } catch (err) {
      this.logger.warn(`SMS ${eventLabel} non envoyé (${String(err)}).`);
    }
  }

  private async getPayoutRecipient(ownerType: 'VENDOR' | 'DELIVERY_AGENT', ownerId: string) {
    if (ownerType === 'VENDOR') {
      const store = await this.prisma.vendorStore.findUnique({
        where: { id: ownerId },
        include: { owner: { select: { fullName: true, phone: true } } },
      });
      if (!store) return null;
      return {
        role: 'VENDOR' as const,
        phone: store.owner.phone,
        name: store.owner.fullName,
        label: store.storeName,
      };
    }

    const agent = await this.prisma.deliveryAgent.findUnique({
      where: { id: ownerId },
      include: { user: { select: { fullName: true, phone: true } } },
    });
    if (!agent) return null;
    return {
      role: 'DELIVERY' as const,
      phone: agent.user.phone,
      name: agent.user.fullName,
      label: 'livreur',
    };
  }

  private async notifyPayoutSms(
    ownerType: 'VENDOR' | 'DELIVERY_AGENT',
    ownerId: string,
    payoutId: string,
    amount: number,
    currency: string,
    status: 'REQUESTED' | 'APPROVED' | 'PAID' | 'REJECTED',
  ) {
    try {
      const recipient = await this.getPayoutRecipient(ownerType, ownerId);
      if (!recipient) return;
      const isRequest = status === 'REQUESTED';
      const notificationKey =
        recipient.role === 'VENDOR'
          ? isRequest
            ? 'PAYOUT_REQUESTED_VENDOR'
            : 'PAYOUT_STATUS_VENDOR'
          : isRequest
            ? 'PAYOUT_REQUESTED_DELIVERY'
            : 'PAYOUT_STATUS_DELIVERY';
      const amountLabel = `${Number(amount).toFixed(2)} ${currency}`;
      const payoutReference = payoutId.slice(-8).toUpperCase();
      const statusText: Record<typeof status, string> = {
        REQUESTED: 'reçu et en cours de traitement',
        APPROVED: 'approuvé et en cours de traitement',
        PAID: 'payé',
        REJECTED: 'rejeté; le montant a été recrédité sur votre portefeuille',
      };
      const inAppBody = isRequest
        ? `Demande de retrait de ${amountLabel} (réf ${payoutReference}) reçue et en cours de traitement.`
        : `Retrait de ${amountLabel} (réf ${payoutReference}) : ${statusText[status]}.`;
      if (ownerType === 'VENDOR') {
        await this.notifications.notifyStoreOperators(ownerId, {
          type: `payout.${status.toLowerCase()}`,
          title: `Retrait ${recipient.label} · ${amountLabel}`,
          body: inAppBody,
          data: { payoutId, status, ownerType, ownerId },
        });
      } else {
        const agentRow = await this.prisma.deliveryAgent.findUnique({
          where: { id: ownerId },
          select: { userId: true },
        });
        if (agentRow?.userId) {
          await this.notifications.notifyUser({
            userId: agentRow.userId,
            type: `payout.${status.toLowerCase()}`,
            title: `Retrait livreur · ${amountLabel}`,
            body: inAppBody,
            data: { payoutId, status, ownerType, ownerId },
          }).catch(() => {});
        }
      }
      if (isRequest) {
        await this.notifications.notifyAdmins({
          type: 'payout.requested',
          title: `Nouvelle demande de retrait · ${amountLabel}`,
          body: `${recipient.label} demande un retrait de ${amountLabel} (réf ${payoutReference}).`,
          data: { payoutId, status, ownerType, ownerId },
        });
      }
      if (!recipient.phone) return;
      await this.notifyTransactionSms(
        {
          to: recipient.phone,
          notificationKey,
          scenario: isRequest ? 'PAYOUT_REQUESTED' : 'PAYOUT_STATUS',
          recipientRole: recipient.role,
          recipientName: recipient.name || undefined,
          facts: {
            recipientType: recipient.label,
            amountLabel,
            payoutReference,
            payoutStatus: statusText[status],
          },
          requiredTokens: [amountLabel, payoutReference],
          fallbackText: isRequest
            ? `Votre demande de retrait de ${amountLabel} (réf ${payoutReference}) est reçue et en cours de traitement.`
            : `Retrait de ${amountLabel} (réf ${payoutReference}) : ${statusText[status]}.`,
        },
        `statut retrait ${status.toLowerCase()}`,
      );
    } catch (err) {
      this.logger.warn(`Notification du retrait ${payoutId} non envoyée (${String(err)}).`);
    }
  }

  /**
   * À invoquer par un job planifié (cron/BullMQ) toutes les heures : libère
   * automatiquement les fonds dont le délai de rétention est écoulé, sauf
   * si un litige est ouvert sur la commande correspondante.
   */
  async releaseMaturedFunds() {
    const now = new Date();
    const candidates = await this.prisma.walletTransaction.findMany({
      where: { status: 'LOCKED', availableAt: { lte: now } },
    });

    let released = 0;
    for (const tx of candidates) {
      if (tx.referenceType !== 'ORDER_PAYOUT' || !tx.referenceId) continue;

      const openDispute = await this.prisma.dispute.findFirst({
        where: {
          orderId: (
            await this.prisma.orderSubOrder.findUnique({ where: { id: tx.referenceId } })
          )?.orderId,
          status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
        },
      });

      if (openDispute) {
        await this.prisma.walletTransaction.update({
          where: { id: tx.id },
          data: { status: 'HELD_FOR_DISPUTE' },
        });
        continue;
      }

      await this.prisma.walletTransaction.update({
        where: { id: tx.id },
        data: { status: 'AVAILABLE' },
      });
      released += 1;
    }

    return { released };
  }

  /**
   * Appelé à l'ouverture d'un litige : gèle immédiatement les fonds encore
   * LOCKED liés à cette commande, sans attendre le prochain passage du job
   * de libération automatique (défense en profondeur contre une fenêtre de
   * course entre l'ouverture du litige et le cron de rétention).
   */
  async holdFundsForDispute(orderId: string) {
    const subOrders = await this.prisma.orderSubOrder.findMany({ where: { orderId } });
    const subOrderIds = subOrders.map((s) => s.id);

    await this.prisma.walletTransaction.updateMany({
      where: { referenceType: 'ORDER_PAYOUT', referenceId: { in: subOrderIds }, status: 'LOCKED' },
      data: { status: 'HELD_FOR_DISPUTE' },
    });
  }

  /** Litige tranché en faveur du vendeur : les fonds gelés sont libérés immédiatement */
  async releaseHeldFunds(orderId: string) {
    const subOrders = await this.prisma.orderSubOrder.findMany({ where: { orderId } });
    const subOrderIds = subOrders.map((s) => s.id);

    await this.prisma.walletTransaction.updateMany({
      where: { referenceType: 'ORDER_PAYOUT', referenceId: { in: subOrderIds }, status: 'HELD_FOR_DISPUTE' },
      data: { status: 'AVAILABLE' },
    });
  }

  /**
   * Litige tranché en faveur du client (remboursement total ou partiel) :
   * on n'efface JAMAIS l'écriture de crédit d'origine (append-only) — on
   * enregistre une écriture de débit compensatoire, ce qui garde une trace
   * complète et auditable des deux mouvements.
   */
  async reverseOrderFunds(subOrderId: string, vendorAmountToReverse: number, commissionToReverse: number) {
    const subOrder = await this.prisma.orderSubOrder.findUnique({
      where: { id: subOrderId },
      include: { order: true },
    });
    if (!subOrder) throw new NotFoundException('Sous-commande introuvable');

    return this.prisma.$transaction(async (tx) => {
      if (vendorAmountToReverse > 0) {
        const vendorWallet = await tx.wallet.findUnique({
          where: {
            ownerType_ownerId_currency: {
              ownerType: 'VENDOR',
              ownerId: subOrder.storeId,
              currency: subOrder.order.currency,
            },
          },
        });
        if (vendorWallet) {
          await this.writeLedgerEntry(
            tx,
            vendorWallet.id,
            'DEBIT',
            vendorAmountToReverse,
            'REFUND',
            subOrderId,
            'AVAILABLE',
            null,
          );
        }
      }

      if (commissionToReverse > 0) {
        const platformWallet = await tx.wallet.findUnique({
          where: {
            ownerType_ownerId_currency: {
              ownerType: 'PLATFORM',
              ownerId: 'platform',
              currency: subOrder.order.currency,
            },
          },
        });
        if (platformWallet) {
          await this.writeLedgerEntry(
            tx,
            platformWallet.id,
            'DEBIT',
            commissionToReverse,
            'REFUND',
            subOrderId,
            'AVAILABLE',
            null,
          );
        }
      }

      // Les écritures HELD_FOR_DISPUTE liées ne représentent plus une somme
      // à libérer puisqu'elle vient d'être annulée par le débit ci-dessus.
      await tx.walletTransaction.updateMany({
        where: { referenceType: 'ORDER_PAYOUT', referenceId: subOrderId, status: 'HELD_FOR_DISPUTE' },
        data: { status: 'AVAILABLE' }, // soldée par l'écriture de débit compensatoire
      });
    });
  }

  async getMyWallets(user: AuthenticatedUser, storeId?: string) {
    if (storeId) {
      const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
      if (!store) throw new NotFoundException('Boutique introuvable');
      const isAdmin = user.roles.some(
        (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
      );
      const isStaff = user.roles.some(
        (r) => r.role === RoleName.VENDOR_STAFF && r.scopeId === storeId,
      );
      if (store.ownerId !== user.id && !isStaff && !isAdmin) {
        throw new ForbiddenException("Vous n'avez pas accès au portefeuille de cette boutique");
      }

      const wallet = await this.prisma.wallet.upsert({
        where: {
          ownerType_ownerId_currency: { ownerType: 'VENDOR', ownerId: storeId, currency: Currency.USD },
        },
        update: {},
        create: { ownerType: 'VENDOR', ownerId: storeId, currency: Currency.USD, balance: 0 },
      });

      const [txs, payouts, pricing, immediateSetting, disputes] = await Promise.all([
        this.prisma.walletTransaction.findMany({ where: { walletId: wallet.id } }),
        this.prisma.payoutRequest.findMany({
          where: { walletId: wallet.id },
          orderBy: { createdAt: 'desc' },
          take: 25,
        }),
        this.finance.getPlatformPricing(),
        this.prisma.platformSetting.findUnique({
          where: { key: `store_immediate_withdrawal:${storeId}` },
        }),
        this.prisma.dispute.findMany({
          where: {
            status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
            order: { subOrders: { some: { storeId } } },
          },
          include: { order: { select: { orderNumber: true } } },
        }),
      ]);

      const now = Date.now();
      let availableCredits = 0;
      let availableDebits = 0;
      let lockedEscrowUsd = 0;
      let totalEarnedUsd = 0;

      for (const tx of txs) {
        const amt = Number(tx.amount);
        if (tx.type === 'CREDIT') {
          if (tx.referenceType === 'ORDER_PAYOUT') totalEarnedUsd += amt;
          const matured = tx.availableAt && new Date(tx.availableAt).getTime() <= now;
          if (tx.status === 'AVAILABLE' || (tx.status === 'LOCKED' && matured)) {
            availableCredits += amt;
          } else {
            lockedEscrowUsd += amt;
          }
        } else {
          availableDebits += amt;
        }
      }

      const storeImmediateWithdrawal = (immediateSetting?.value as { enabled?: boolean } | null)?.enabled;
      const immediateWithdrawalAuthorized =
        typeof storeImmediateWithdrawal === 'boolean'
          ? storeImmediateWithdrawal
          : Boolean(pricing.allowImmediateVendorWithdrawal);

      return {
        storeId,
        walletId: wallet.id,
        availableBalanceUsd: Math.max(0, Number((availableCredits - availableDebits).toFixed(2))),
        lockedEscrowUsd: Math.max(0, Number(lockedEscrowUsd.toFixed(2))),
        totalEarnedUsd: Number(totalEarnedUsd.toFixed(2)),
        payoutBlocked: store.payoutBlocked,
        payoutBlockReason: store.payoutBlockReason,
        immediateWithdrawalAuthorized,
        blockingDisputes: disputes
          .filter((d) => d.payoutFrozen || store.payoutBlocked)
          .map((d) => ({
            id: d.id,
            orderNumber: d.order.orderNumber,
            reason: d.reasonCategory,
          })),
        payouts: payouts.map((p) => ({
          id: p.id,
          amountUsd: Number(p.amount),
          method: p.method,
          destination: p.destination || undefined,
          status: p.status,
          createdAt: p.createdAt.toISOString(),
        })),
      };
    }

    const stores = await this.prisma.vendorStore.findMany({ where: { ownerId: user.id } });
    const storeIds = stores.map((s) => s.id);
    const agent = await this.prisma.deliveryAgent.findUnique({ where: { userId: user.id } });
    return this.prisma.wallet.findMany({
      where: {
        OR: [
          { ownerType: 'VENDOR', ownerId: { in: storeIds } },
          ...(agent ? [{ ownerType: 'DELIVERY_AGENT' as const, ownerId: agent.id }] : []),
        ],
      },
    });
  }

  async getWalletLedger(user: AuthenticatedUser, walletId: string) {
    const wallet = await this.assertOwnership(user, walletId);
    return this.prisma.walletTransaction.findMany({
      where: { walletId: wallet.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }

  async getMyDeliveryAgentWallet(user: AuthenticatedUser, page = 1) {
    if (!Number.isInteger(page) || page < 1) {
      throw new BadRequestException('La page d’historique doit être un entier positif.');
    }
    const agent = await this.prisma.deliveryAgent.findUnique({ where: { userId: user.id } });
    if (!agent) throw new NotFoundException('Profil livreur introuvable');

    const wallet = await this.prisma.wallet.upsert({
      where: {
        ownerType_ownerId_currency: {
          ownerType: 'DELIVERY_AGENT',
          ownerId: agent.id,
          currency: Currency.USD,
        },
      },
      update: {},
      create: {
        ownerType: 'DELIVERY_AGENT',
        ownerId: agent.id,
        currency: Currency.USD,
        balance: 0,
      },
    });
    const [credits, debits, transactions] = await Promise.all([
      this.prisma.walletTransaction.aggregate({
        where: { walletId: wallet.id, type: 'CREDIT', status: 'AVAILABLE' },
        _sum: { amount: true },
      }),
      this.prisma.walletTransaction.aggregate({
        where: { walletId: wallet.id, type: 'DEBIT', status: 'AVAILABLE' },
        _sum: { amount: true },
      }),
      this.prisma.walletTransaction.findMany({
        where: { walletId: wallet.id },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * 50,
        take: 51,
      }),
    ]);

    return {
      walletId: wallet.id,
      currency: wallet.currency,
      page,
      availableBalance: Number(
        (Number(credits._sum.amount ?? 0) - Number(debits._sum.amount ?? 0)).toFixed(2),
      ),
      hasMore: transactions.length > 50,
      transactions: transactions.slice(0, 50),
    };
  }

  private async assertOwnership(user: AuthenticatedUser, walletId: string) {
    const wallet = await this.prisma.wallet.findUnique({ where: { id: walletId } });
    if (!wallet) throw new NotFoundException('Wallet introuvable');
    if (wallet.ownerType === 'VENDOR') {
      const store = await this.prisma.vendorStore.findUnique({ where: { id: wallet.ownerId } });
      const isStaff = user.roles.some(
        (role) => role.role === RoleName.VENDOR_STAFF && role.scopeId === wallet.ownerId,
      );
      if (!store || (store.ownerId !== user.id && !isStaff)) {
        throw new ForbiddenException("Ce wallet ne vous appartient pas");
      }
    } else if (wallet.ownerType === 'DELIVERY_AGENT') {
      const agent = await this.prisma.deliveryAgent.findUnique({ where: { id: wallet.ownerId } });
      if (!agent || agent.userId !== user.id) {
        throw new ForbiddenException("Ce wallet ne vous appartient pas");
      }
    } else if (!user.roles.some((role) => role.role === RoleName.ADMIN || role.role === RoleName.SUPER_ADMIN)) {
      throw new ForbiddenException("Ce wallet ne vous appartient pas");
    }
    return wallet;
  }

  /**
   * Action manuelle Super Admin : libère immédiatement tous les fonds LOCKED d'une boutique
   * (hors commandes ayant un litige ouvert) afin que le vendeur puisse retirer sur-le-champ.
   */
  async unlockStoreFundsImmediately(admin: AuthenticatedUser, storeId: string) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');
    if (store.payoutBlocked) {
      throw new ForbiddenException('Impossible de libérer les fonds : la boutique est bloquée pour litige.');
    }

    const wallets = await this.prisma.wallet.findMany({
      where: { ownerType: 'VENDOR', ownerId: storeId },
    });
    const walletIds = wallets.map((w) => w.id);
    if (walletIds.length === 0) return { storeId, unlockedCount: 0, unlockedAmountUsd: 0 };

    const lockedTxs = await this.prisma.walletTransaction.findMany({
      where: { walletId: { in: walletIds }, status: 'LOCKED', type: 'CREDIT' },
    });

    let unlockedCount = 0;
    let unlockedAmount = 0;
    for (const tx of lockedTxs) {
      if (tx.referenceType === 'ORDER_PAYOUT' && tx.referenceId) {
        const sub = await this.prisma.orderSubOrder.findUnique({ where: { id: tx.referenceId } });
        if (sub) {
          const openDispute = await this.prisma.dispute.findFirst({
            where: {
              orderId: sub.orderId,
              status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
            },
          });
          if (openDispute) continue;
        }
      }
      await this.prisma.walletTransaction.update({
        where: { id: tx.id },
        data: { status: 'AVAILABLE', availableAt: new Date() },
      });
      unlockedCount += 1;
      unlockedAmount += Number(tx.amount);
    }

    await this.audit.log({
      actorUserId: admin.id,
      action: 'wallet.admin_unlock_funds',
      entityType: 'VendorStore',
      entityId: storeId,
      afterState: { unlockedCount, unlockedAmount },
    });

    return { storeId, unlockedCount, unlockedAmount: Number(unlockedAmount.toFixed(2)) };
  }

  /**
   * Le retrait porte sur le solde AVAILABLE (ou sur les fonds LOCKED si le Super Admin a
   * activé le retrait immédiat globalement ou pour cette boutique, sans litige ouvert).
   */
  async requestPayout(user: AuthenticatedUser, dto: RequestPayoutDto) {
    const requestedAmount = Number(dto.amount ?? dto.amountUsd ?? 0);
    if (!requestedAmount || requestedAmount < 0.01) {
      throw new BadRequestException('Un montant valide supérieur à 0 est requis');
    }

    let targetWalletId = dto.walletId;
    if (!targetWalletId && dto.storeId) {
      const storeWallet = await this.prisma.wallet.upsert({
        where: {
          ownerType_ownerId_currency: { ownerType: 'VENDOR', ownerId: dto.storeId, currency: Currency.USD },
        },
        update: {},
        create: { ownerType: 'VENDOR', ownerId: dto.storeId, currency: Currency.USD, balance: 0 },
      });
      targetWalletId = storeWallet.id;
    }
    if (!targetWalletId) {
      throw new BadRequestException('Identifiant de portefeuille ou de boutique requis');
    }

    const wallet = await this.assertOwnership(user, targetWalletId);
    if (wallet.ownerType === 'PLATFORM') {
      throw new ForbiddenException('Les retraits sont réservés aux portefeuilles vendeur et livreur.');
    }
    const payoutAmount = requestedAmount;
    const payoutDestination = dto.destination?.trim() || dto.phoneNumber?.trim() || undefined;
    const payoutOperator = dto.operator?.trim() || dto.method;
    const isMobileMoneyPayout = /AIRTEL|ORANGE|MPESA|M-PESA|VODACOM|MTN|AFRICELL/i.test(
      payoutOperator,
    );
    const b2cPhone = isMobileMoneyPayout
      ? dto.phoneNumber?.trim() || payoutDestination || dto.method.match(/\+?\d[\d\s-]{7,14}/)?.[0]
      : undefined;
    if (isMobileMoneyPayout && !b2cPhone) {
      throw new BadRequestException('Le numéro du bénéficiaire Mobile Money est requis.');
    }
    const pricing = await this.finance.getPlatformPricing();
    let immediateAuthorized = Boolean(pricing.allowImmediateVendorWithdrawal);

    if (wallet.ownerType === 'VENDOR') {
      const store = await this.prisma.vendorStore.findUnique({ where: { id: wallet.ownerId } });
      if (store?.payoutBlocked) {
        throw new ForbiddenException(
          store.payoutBlockReason ||
            'Retraits bloqués par l’administration suite à un litige pertinent en cours.',
        );
      }

      const blockingDispute = await this.prisma.dispute.findFirst({
        where: {
          payoutFrozen: true,
          status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
          order: { subOrders: { some: { storeId: wallet.ownerId } } },
        },
        include: { order: { select: { orderNumber: true } } },
      });

      if (blockingDispute) {
        throw new ForbiddenException(
          `Retraits bloqués en raison du litige pertinent sur la commande ${blockingDispute.order.orderNumber}.`,
        );
      }

      const storeImmediateSetting = await this.prisma.platformSetting.findUnique({
        where: { key: `store_immediate_withdrawal:${wallet.ownerId}` },
      });
      const storeImmediateWithdrawal = (
        storeImmediateSetting?.value as { enabled?: boolean } | null
      )?.enabled;
      if (typeof storeImmediateWithdrawal === 'boolean') {
        immediateAuthorized = storeImmediateWithdrawal;
      }
    }

    const payout = await this.prisma.$transaction(async (tx) => {
      // Serialize withdrawals for this wallet before reading available ledger totals.
      await tx.$queryRaw`SELECT "id" FROM "wallets" WHERE "id" = ${wallet.id} FOR UPDATE`;

      // Si le retrait immédiat est activé par le Super Admin, on libère les crédits en attente (hors litige)
      if (immediateAuthorized && wallet.ownerType === 'VENDOR') {
        await tx.walletTransaction.updateMany({
          where: { walletId: wallet.id, status: 'LOCKED', type: 'CREDIT' },
          data: { status: 'AVAILABLE', availableAt: new Date() },
        });
      } else {
        // Libérer les fonds dont le délai de 48h (calculé depuis le paiement) est écoulé
        await tx.walletTransaction.updateMany({
          where: {
            walletId: wallet.id,
            status: 'LOCKED',
            type: 'CREDIT',
            availableAt: { lte: new Date() },
          },
          data: { status: 'AVAILABLE' },
        });
      }

      const [creditsAgg, debitsAgg] = await Promise.all([
        tx.walletTransaction.aggregate({
          where: { walletId: wallet.id, status: 'AVAILABLE', type: 'CREDIT' },
          _sum: { amount: true },
        }),
        tx.walletTransaction.aggregate({
          where: { walletId: wallet.id, status: 'AVAILABLE', type: 'DEBIT' },
          _sum: { amount: true },
        }),
      ]);

      const balance = Number(creditsAgg._sum.amount ?? 0) - Number(debitsAgg._sum.amount ?? 0);
      if (payoutAmount > balance) {
        throw new BadRequestException(
          `Solde disponible insuffisant (disponible : ${balance.toFixed(2)} ${wallet.currency})`,
        );
      }

      const createdPayout = await tx.payoutRequest.create({
        data: {
          walletId: wallet.id,
          amount: payoutAmount,
          method: dto.method,
          destination: payoutDestination,
          status: immediateAuthorized ? 'APPROVED' : 'REQUESTED',
        },
      });

      await this.writeLedgerEntry(
        tx,
        wallet.id,
        'DEBIT',
        payoutAmount,
        'WITHDRAWAL',
        createdPayout.id,
        'AVAILABLE',
        null,
      );

      return createdPayout;
    });

    const appUrl = getPrimaryAppUrl(this.config.get<string>('APP_URL'));
    let paymentRef: string | undefined;

    if (b2cPhone) {
      try {
        const b2c = await this.maishaPay.initiateB2cTransfer({
          amount: payoutAmount,
          currency: wallet.currency as 'USD' | 'CDF',
          recipientPhone: b2cPhone,
          operator: dto.operator || dto.method,
          reference: payout.id,
          description: `Retrait marchand ZandoGo (${wallet.currency})`,
          callbackUrl: `${appUrl}/api/payments/callbacks/gateway`,
        });
        paymentRef = b2c.raw.simulated || b2c.raw.error ? undefined : b2c.transactionId;
        if (['FAILED', 'CANCELLED', 'EXPIRED'].includes(b2c.paymentStatus)) {
          throw new BadGatewayException(
            `MaishaPay a refusé le transfert (${b2c.paymentStatus}). Le solde sera recrédité.`,
          );
        }
        if (!b2c.raw.simulated) {
          await this.prisma.payoutRequest.update({
            where: { id: payout.id },
            data: {
              status: b2c.paymentStatus === 'SUCCESS' ? 'PAID' : 'APPROVED',
              processedAt: new Date(),
            },
          });
        }
      } catch (err) {
        await this.prisma.$transaction(async (tx) => {
          await tx.payoutRequest.update({
            where: { id: payout.id },
            data: { status: 'REJECTED', processedAt: new Date() },
          });
          await this.writeLedgerEntry(
            tx,
            wallet.id,
            'CREDIT',
            payoutAmount,
            'REFUND',
            payout.id,
            'AVAILABLE',
            null,
          );
        });
        await this.notifyPayoutSms(
          wallet.ownerType,
          wallet.ownerId,
          payout.id,
          payoutAmount,
          wallet.currency,
          'REJECTED',
        );
        throw err;
      }
    }

    const finalPayout = await this.prisma.payoutRequest.findUnique({ where: { id: payout.id } });
    if (finalPayout) {
      await this.notifyPayoutSms(
        wallet.ownerType,
        wallet.ownerId,
        payout.id,
        payoutAmount,
        wallet.currency,
        finalPayout.status,
      );
    }

    await this.audit.log({
      actorUserId: user.id,
      action: 'payout_request.create',
      entityType: 'PayoutRequest',
      entityId: payout.id,
      afterState: {
        amount: payoutAmount,
        method: dto.method,
        destination: payoutDestination,
        paymentRef,
        immediateAuthorized,
      },
    });

    return { ...payout, amountUsd: Number(payout.amount), paymentRef, immediateAuthorized };
  }

  async listAllPayoutsForAdmin() {
    const payouts = await this.prisma.payoutRequest.findMany({
      include: { wallet: true },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });

    const vendorStoreIds = payouts
      .filter((p) => p.wallet.ownerType === 'VENDOR')
      .map((p) => p.wallet.ownerId);
    const stores = await this.prisma.vendorStore.findMany({
      where: { id: { in: vendorStoreIds } },
      include: { owner: { select: { fullName: true, email: true, phone: true } } },
    });
    const storeMap = new Map(stores.map((s) => [s.id, s]));

    return payouts.map((p) => {
      const store = p.wallet.ownerType === 'VENDOR' ? storeMap.get(p.wallet.ownerId) : undefined;
      return {
        id: p.id,
        walletId: p.walletId,
        storeId: store?.id,
        storeName: store?.storeName || p.wallet.ownerType,
        ownerName: store?.owner?.fullName || 'Marchand / Livreur',
        ownerEmail: store?.owner?.email || store?.owner?.phone || '',
        amount: Number(p.amount),
        currency: p.wallet.currency,
        method: p.method,
        destination: p.destination || undefined,
        status: p.status,
        processedBy: p.processedBy || undefined,
        processedAt: p.processedAt ? p.processedAt.toISOString() : undefined,
        createdAt: p.createdAt.toISOString(),
      };
    });
  }

  async updatePayoutStatusByAdmin(
    admin: AuthenticatedUser,
    payoutId: string,
    status: 'APPROVED' | 'PAID' | 'REJECTED',
  ) {
    const existing = await this.prisma.payoutRequest.findUnique({
      where: { id: payoutId },
      include: { wallet: true },
    });
    if (!existing) throw new NotFoundException('Demande de retrait introuvable');
    if (existing.status === 'REJECTED' || existing.status === 'PAID') {
      throw new BadRequestException(`Cette demande est déjà finalisée (${existing.status})`);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.payoutRequest.update({
        where: { id: payoutId },
        data: {
          status: status as PayoutStatus,
          processedBy: admin.id,
          processedAt: new Date(),
        },
      });

      if (status === 'REJECTED') {
        await this.writeLedgerEntry(
          tx,
          existing.walletId,
          'CREDIT',
          Number(existing.amount),
          'REFUND',
          payoutId,
          'AVAILABLE',
          null,
        );
      }

      return row;
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: `payout_request.${status.toLowerCase()}`,
      entityType: 'PayoutRequest',
      entityId: payoutId,
      beforeState: { status: existing.status },
      afterState: { status: updated.status },
    });

    if (existing.wallet.ownerType !== 'PLATFORM') {
      await this.notifyPayoutSms(
        existing.wallet.ownerType,
        existing.wallet.ownerId,
        payoutId,
        Number(existing.amount),
        existing.wallet.currency,
        updated.status,
      );
    }

    return {
      id: updated.id,
      status: updated.status,
      processedAt: updated.processedAt,
    };
  }
}
