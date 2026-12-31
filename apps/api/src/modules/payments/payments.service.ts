import {
  BadRequestException,
  BadGatewayException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/audit/audit.service';
import { AssistantService } from '../assistant/assistant.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { FinanceService } from '../finance/finance.service';
import { NotificationsGateway } from '../realtime/notifications.gateway';
import { WalletsService } from '../wallets/wallets.service';
import {
  MaishaPayMobileOperator,
  MaishaPayService,
  type MaishaPayNormalizedResult,
} from './maishapay.service';
import { StripeService } from './stripe.service';
import { InitiatePaymentDto } from './dto/initiate-payment.dto';
import { getPrimaryAppUrl, shouldConfirmGatewayPayment } from '../../common/security-rules';

const OPERATOR_LABELS: Record<string, string> = {
  MOBILE_MONEY_MPESA: 'M-Pesa Vodacom',
  MOBILE_MONEY_AIRTEL: 'Airtel Money',
  MOBILE_MONEY_ORANGE: 'Orange Money',
  MOBILE_MONEY_MTN: 'MTN MoMo',
  CARD_STRIPE: 'Carte Visa / Mastercard',
  CASH_ON_DELIVERY: 'Espèces à la livraison',
};

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly maishapay: MaishaPayService,
    private readonly stripe: StripeService,
    private readonly config: ConfigService,
    private readonly finance: FinanceService,
    private readonly assistant: AssistantService,
    private readonly notifications: NotificationsGateway,
    @Inject(forwardRef(() => WalletsService))
    private readonly wallets: WalletsService,
  ) {}

  async initiatePayment(user: AuthenticatedUser, dto: InitiatePaymentDto) {
    const order = await this.prisma.order.findUnique({
      where: { id: dto.orderId },
      include: { customer: { select: { fullName: true, phone: true } } },
    });
    if (!order) throw new NotFoundException('Commande introuvable');
    if (order.customerId !== user.id) {
      throw new ForbiddenException("Cette commande ne vous appartient pas");
    }
    const deliveryFeeAdjustment = dto.deliveryId
      ? await this.prisma.delivery.findUnique({
          where: { id: dto.deliveryId },
          include: { subOrder: { include: { order: true } } },
        })
      : null;
    if (dto.deliveryId && !deliveryFeeAdjustment) {
      throw new NotFoundException('Course introuvable');
    }

    if (deliveryFeeAdjustment) {
      if (deliveryFeeAdjustment.subOrder.orderId !== order.id) {
        throw new BadRequestException('La course ne correspond pas à cette commande.');
      }
      if (!deliveryFeeAdjustment.agentId || deliveryFeeAdjustment.status !== 'ASSIGNED') {
        throw new BadRequestException('La course doit être attribuée avant de payer un supplément.');
      }
      if (deliveryFeeAdjustment.feeNegotiationStatus !== 'PENDING_CUSTOMER_APPROVAL') {
        throw new BadRequestException('Aucun supplément de livraison n’attend votre approbation.');
      }
      if (order.status === 'PENDING_PAYMENT' || order.status === 'CANCELLED' || order.status === 'REFUNDED') {
        throw new BadRequestException('La commande ne permet pas le paiement d’un supplément.');
      }
      if (order.paymentMethodCode === 'CASH_ON_DELIVERY') {
        throw new BadRequestException('Les suppléments ne sont pas disponibles pour les commandes en espèces à la livraison.');
      }
      if (dto.methodCode === 'CASH_ON_DELIVERY') {
        throw new BadRequestException('Un supplément doit être payé avant l’expédition.');
      }
      if (
        dto.methodCode !== 'CARD_STRIPE' &&
        !dto.phoneNumber?.trim()
      ) {
        throw new BadRequestException('Le numéro de téléphone Mobile Money est requis.');
      }
      const supplement = Number(deliveryFeeAdjustment.negotiatedFeeUsd ?? 0) -
        Number(deliveryFeeAdjustment.basePaidFee);
      if (!Number.isFinite(supplement) || supplement <= 0) {
        throw new BadRequestException('Le supplément doit être supérieur aux frais déjà payés.');
      }
    } else if (order.status !== 'PENDING_PAYMENT') {
      throw new BadRequestException('Cette commande a déjà été payée ou annulée');
    }

    const baseTotal = deliveryFeeAdjustment
      ? Number(deliveryFeeAdjustment.negotiatedFeeUsd) - Number(deliveryFeeAdjustment.basePaidFee)
      : Number(order.total);
    const isCash = dto.methodCode === 'CASH_ON_DELIVERY';
    const pricing = await this.finance.getPlatformPricing();
    // Par défaut 0 % (MaishaPay applique déjà ses propres frais ~3,5 %).
    // Si l’admin configure un taux > 0 % dans Tarifs & Commissions, il est ajouté ici pour le bénéfice ZandoGo.
    const transactionFeePercent = isCash
      ? 0
      : Math.max(0, Number(pricing.paymentTransactionFeePercent ?? 0));
    const transactionFeeAmount = isCash || transactionFeePercent <= 0
      ? 0
      : Number((baseTotal * (transactionFeePercent / 100)).toFixed(2));
    const chargedTotal = Number((baseTotal + transactionFeeAmount).toFixed(2));

    const paymentTransactionData = {
      orderId: order.id,
      methodCode: dto.methodCode,
      amount: chargedTotal,
      baseAmount: baseTotal,
      currency: order.currency,
      status: 'INITIATED' as const,
      purpose: deliveryFeeAdjustment ? ('DELIVERY_FEE_ADJUSTMENT' as const) : ('ORDER' as const),
      ...(deliveryFeeAdjustment ? { deliveryId: deliveryFeeAdjustment.id } : {}),
    };
    const transaction = deliveryFeeAdjustment
      ? await this.prisma.$transaction(async (tx) => {
          const claimed = await tx.delivery.updateMany({
            where: {
              id: deliveryFeeAdjustment.id,
              status: 'ASSIGNED',
              feeNegotiationStatus: 'PENDING_CUSTOMER_APPROVAL',
              negotiatedFeeUsd: deliveryFeeAdjustment.negotiatedFeeUsd,
            },
            data: { feeNegotiationStatus: 'PAYMENT_PENDING' },
          });
          if (claimed.count !== 1) {
            throw new BadRequestException('Le supplément a déjà été traité ou modifié.');
          }
          return tx.paymentTransaction.create({ data: paymentTransactionData });
        })
      : await this.prisma.paymentTransaction.create({ data: paymentTransactionData });

    // --- Paiement à la livraison : pas de flux financier immédiat ---
    if (isCash) {
      await this.prisma.$transaction([
        this.prisma.paymentTransaction.update({
          where: { id: transaction.id },
          data: { status: 'PENDING', providerReference: `COD-${order.orderNumber}` },
        }),
        this.prisma.order.update({
          where: { id: order.id },
          data: {
            status: 'PROCESSING',
            paymentMethodCode: 'CASH_ON_DELIVERY',
            paymentRef: `COD-${order.orderNumber}`,
            transactionFeePercent: 0,
            chargedTotal: baseTotal,
          },
        }),
        this.prisma.orderSubOrder.updateMany({
          where: { orderId: order.id },
          data: { status: 'PROCESSING' },
        }),
        this.prisma.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: 'PENDING_PAYMENT',
            toStatus: 'PROCESSING',
            changedByUserId: user.id,
            note: 'Commande confirmée en paiement à la livraison',
          },
        }),
      ]);

      const amountLabel = `${baseTotal.toFixed(2)} ${order.currency}`;
      const cashFallback = `Merci pour votre commande ${order.orderNumber} (${amountLabel}) ! Le règlement se fera en espèces à la livraison.`;
      const cashMsg = await this.assistant.composeContextualMessage({
        scenario: 'ORDER_CASH_CONFIRMED',
        channel: 'inapp',
        recipientRole: 'CLIENT',
        facts: {
          orderNumber: order.orderNumber,
          amountLabel,
          paymentMethod: 'Espèces à la livraison',
        },
        requiredTokens: [order.orderNumber, amountLabel],
        fallbackText: cashFallback,
      });
      await this.notifications
        .notifyUser({
          userId: user.id,
          type: 'order.cash_confirmed',
          title: `Commande ${order.orderNumber} enregistrée`,
          body: cashMsg.text,
          data: { orderId: order.id, orderNumber: order.orderNumber },
        })
        .catch(() => {});

      const codSubOrders = await this.prisma.orderSubOrder
        .findMany({ where: { orderId: order.id }, select: { storeId: true, store: { select: { storeName: true } } } })
        .catch(() => []);
      for (const so of codSubOrders) {
        await this.notifications.notifyStoreOperators(
          so.storeId,
          {
            type: 'order.cash_confirmed',
            title: `Commande à préparer (Cash) · ${order.orderNumber}`,
            body: `${so.store.storeName} : paiement à la livraison (${amountLabel}).`,
            data: { orderId: order.id, orderNumber: order.orderNumber, storeId: so.storeId },
          },
          user.id,
        );
      }
      await this.notifications.notifyAdmins(
        {
          type: 'order.cash_confirmed',
          title: `Commande Cash confirmée · ${order.orderNumber}`,
          body: `Montant : ${amountLabel}.`,
          data: { orderId: order.id, orderNumber: order.orderNumber },
        },
        user.id,
      );

      if (order.customer?.phone) {
        const smsFallback = `Commande ${order.orderNumber} (${amountLabel}) confirmée. Paiement en espèces à la livraison.`;
        const smsResult = await this.assistant.sendContextualSms({
          to: order.customer.phone,
          notificationKey: 'ORDER_CASH_CONFIRMED_CLIENT',
          scenario: 'ORDER_CASH_CONFIRMED',
          recipientRole: 'CLIENT',
          recipientName: order.customer.fullName || undefined,
          facts: {
            orderNumber: order.orderNumber,
            amountLabel,
            paymentMethod: 'Espèces à la livraison',
          },
          requiredTokens: [order.orderNumber, amountLabel],
          fallbackText: smsFallback,
        });
        if (smsResult.sent) {
          this.logger.log(`SMS de confirmation paiement à la livraison accepté (${smsResult.status}).`);
        } else {
          this.logger.warn(`SMS de confirmation paiement à la livraison non accepté (${smsResult.status}).`);
        }
      }

      try {
        const cashSubOrders = await this.prisma.orderSubOrder.findMany({
          where: { orderId: order.id },
          include: { store: { include: { owner: { select: { fullName: true, phone: true } } } } },
        });
        for (const subOrder of cashSubOrders) {
          if (!subOrder.store.owner.phone) continue;
          const vendorAmountLabel = `${Number(subOrder.subtotal).toFixed(2)} ${order.currency}`;
          const vendorFallback = `Nouvelle commande ${order.orderNumber} (${vendorAmountLabel}) à préparer. Le client paiera en espèces à la livraison.`;
          const vendorSms = await this.assistant.sendContextualSms({
            to: subOrder.store.owner.phone,
            notificationKey: 'ORDER_CASH_CONFIRMED_VENDOR',
            scenario: 'ORDER_CASH_CONFIRMED',
            recipientRole: 'VENDOR',
            recipientName: subOrder.store.owner.fullName || undefined,
            facts: {
              orderNumber: order.orderNumber,
              amountLabel: vendorAmountLabel,
              storeName: subOrder.store.storeName,
              paymentMethod: 'Espèces à la livraison',
            },
            requiredTokens: [order.orderNumber, vendorAmountLabel],
            fallbackText: vendorFallback,
          });
          if (!vendorSms.sent) {
            this.logger.warn(`SMS commande espèces vendeur non accepté (${vendorSms.status}).`);
          }
        }
      } catch (err) {
        this.logger.warn(`SMS vendeur commande espèces non envoyé (${String(err)}).`);
      }

      return {
        method: 'cash_on_delivery',
        operator: 'CASH_ON_DELIVERY',
        operatorLabel: OPERATOR_LABELS.CASH_ON_DELIVERY,
        baseTotal,
        transactionFeePercent: 0,
        transactionFeeAmount: 0,
        chargedTotal: baseTotal,
        message: 'Commande confirmée, paiement à la livraison',
      };
    }

    const appUrl = getPrimaryAppUrl(this.config.get<string>('APP_URL'));
    const operatorLabel = OPERATOR_LABELS[dto.methodCode] || 'Mobile Money';

    // --- Mobile Money RDC (M-Pesa Vodacom, Airtel Money, Orange Money, MTN MoMo) via MaishaPay ---
    if (
      dto.methodCode === 'MOBILE_MONEY_ORANGE' ||
      dto.methodCode === 'MOBILE_MONEY_AIRTEL' ||
      dto.methodCode === 'MOBILE_MONEY_MPESA' ||
      dto.methodCode === 'MOBILE_MONEY_MTN'
    ) {
      if (!dto.phoneNumber) {
        throw new BadRequestException('Le numéro de téléphone Mobile Money est requis');
      }

      const provider: MaishaPayMobileOperator =
        dto.methodCode === 'MOBILE_MONEY_AIRTEL'
          ? 'AIRTEL'
          : dto.methodCode === 'MOBILE_MONEY_ORANGE'
          ? 'ORANGE'
          : dto.methodCode === 'MOBILE_MONEY_MTN'
          ? 'MTN'
          : 'MPESA';

      let mpRes: MaishaPayNormalizedResult;
      try {
        this.logger.log(
          `MaishaPay C2B init order=${order.orderNumber} provider=${provider} currency=${order.currency} baseTotal=${baseTotal} feePercent=${transactionFeePercent} feeAmount=${transactionFeeAmount} chargedTotal=${chargedTotal}`,
        );
        mpRes = await this.maishapay.initiateMobileMoneyPayment({
          transactionReference: transaction.id,
          amount: chargedTotal,
          currency: order.currency as 'USD' | 'CDF',
          provider,
          customerPhone: dto.phoneNumber,
          customerName: user.email || 'Client ZandoGo',
          customerEmail: user.email || 'client@zandogo.cd',
          description: `Commande ZandoGo ${order.orderNumber} (Total ${chargedTotal} ${order.currency})`,
          callbackUrl: `${appUrl}/api/payments/callbacks/gateway`,
          metadata: {
            orderId: order.id,
            orderNumber: order.orderNumber,
            operator: dto.methodCode,
            baseTotal,
            transactionFeePercent,
            transactionFeeAmount,
            chargedTotal,
          },
        });
      } catch (error) {
        if (error instanceof BadGatewayException) {
          await this.prisma.$transaction([
            this.prisma.paymentTransaction.update({
              where: { id: transaction.id },
              data: {
                status: 'FAILED',
                rawProviderPayload: { error: error.message },
              },
            }),
            ...(deliveryFeeAdjustment
              ? [
                  this.prisma.delivery.updateMany({
                    where: {
                      id: deliveryFeeAdjustment.id,
                      feeNegotiationStatus: 'PAYMENT_PENDING',
                    },
                    data: { feeNegotiationStatus: 'PENDING_CUSTOMER_APPROVAL' },
                  }),
                ]
              : []),
          ]);
        }
        throw error;
      }

      await this.prisma.paymentTransaction.update({
        where: { id: transaction.id },
        data: {
          status: 'PENDING',
          providerReference: mpRes.transactionId,
          rawProviderPayload: mpRes.raw as any,
        },
      });

      const isSandboxLocal = !this.maishapay.isProduction && !this.maishapay.isLiveConfigured;
      if (isSandboxLocal) {
        await this.markPaymentSuccess(transaction.id, { sandboxAutoConfirm: true, raw: mpRes.raw });
      }

      return {
        method: dto.methodCode,
        operator: dto.methodCode,
        paymentOperator: dto.methodCode,
        operatorLabel,
        status: isSandboxLocal ? 'SUCCESS' : 'PENDING',
        transactionId: transaction.id,
        paymentRef: mpRes.transactionId,
        paymentStatus: isSandboxLocal ? 'SUCCESS' : mpRes.paymentStatus,
        ussdCode: mpRes.ussdCode,
        expiresAt: mpRes.expiresAt,
        paymentUrl: isSandboxLocal ? undefined : mpRes.paymentPageUrl,
        smsRecipient: dto.phoneNumber,
        baseTotal,
        transactionFeePercent,
        transactionFeeAmount,
        chargedTotal,
      };
    }

    // --- Carte bancaire Visa / Mastercard (Stripe en priorité si configuré, sinon MaishaPay 3DS) ---
    if (dto.methodCode === 'CARD_STRIPE') {
      if (this.stripe.isConfigured()) {
        let intent: Awaited<ReturnType<StripeService['createPaymentIntent']>>;
        try {
          intent = await this.stripe.createPaymentIntent({
            amount: chargedTotal,
            currency: (order.currency || 'USD').toLowerCase(),
            orderId: order.id,
            orderNumber: order.orderNumber,
            transactionId: transaction.id,
            customerEmail: user.email || undefined,
          });
        } catch (error) {
          if (deliveryFeeAdjustment) {
            await this.prisma.$transaction([
              this.prisma.paymentTransaction.update({
                where: { id: transaction.id },
                data: {
                  status: 'FAILED',
                  rawProviderPayload: { error: error instanceof Error ? error.message : String(error) },
                },
              }),
              this.prisma.delivery.updateMany({
                where: {
                  id: deliveryFeeAdjustment.id,
                  feeNegotiationStatus: 'PAYMENT_PENDING',
                },
                data: { feeNegotiationStatus: 'PENDING_CUSTOMER_APPROVAL' },
              }),
            ]);
          }
          throw error;
        }

        await this.prisma.paymentTransaction.update({
          where: { id: transaction.id },
          data: { status: 'PENDING', providerReference: intent.id },
        });

        return {
          method: 'CARD_STRIPE',
          operator: 'CARD_STRIPE',
          operatorLabel,
          transactionId: transaction.id,
          paymentRef: intent.id,
          clientSecret: intent.client_secret,
          baseTotal,
          transactionFeePercent,
          transactionFeeAmount,
          chargedTotal,
        };
      }

      const cardRes = await this.maishapay.initiateCardPayment({
        transactionReference: transaction.id,
        amount: chargedTotal,
        currency: order.currency as 'USD' | 'CDF',
        customerName: user.email || 'Client ZandoGo',
        customerEmail: user.email || 'client@zandogo.cd',
        customerPhone: dto.phoneNumber,
        customerCity: 'Goma',
        cardProvider: 'VISA',
        callbackUrl: `${appUrl}/api/payments/callbacks/card`,
      });

      await this.prisma.paymentTransaction.update({
        where: { id: transaction.id },
        data: {
          status: 'PENDING',
          providerReference: cardRes.transactionId,
          rawProviderPayload: cardRes.raw as any,
        },
      });

      const isSandboxLocal = !this.maishapay.isProduction && !this.maishapay.isLiveConfigured;
      if (isSandboxLocal) {
        await this.markPaymentSuccess(transaction.id, { sandboxAutoConfirm: true, raw: cardRes.raw });
      }

      return {
        method: 'CARD_STRIPE',
        operator: 'CARD_STRIPE',
        paymentOperator: 'CARD_STRIPE',
        operatorLabel,
        status: isSandboxLocal ? 'SUCCESS' : 'PENDING',
        transactionId: transaction.id,
        paymentRef: cardRes.transactionId,
        paymentStatus: isSandboxLocal ? 'SUCCESS' : cardRes.paymentStatus,
        paymentUrl: isSandboxLocal ? undefined : cardRes.paymentPageUrl,
        smsRecipient: dto.phoneNumber,
        baseTotal,
        transactionFeePercent,
        transactionFeeAmount,
        chargedTotal,
      };
    }

    throw new BadRequestException('Moyen de paiement non pris en charge');
  }

  /**
   * Webhook C2B / B2C unifié (vérification HMAC-SHA256 + contre-vérification serveur).
   */
  async handleGatewayWebhook(
    rawBody: Buffer | string | undefined,
    signatureHeader: string | undefined,
    payload: Record<string, any>,
  ) {
    const bodyToVerify = rawBody ?? JSON.stringify(payload ?? {});
    const validSig = this.maishapay.verifyWebhookSignature(bodyToVerify, signatureHeader);
    if (!validSig) {
      this.logger.warn('Signature webhook invalide détectée');
      throw new UnauthorizedException('Signature invalide');
    }

    const eventType = String(payload?.type || '').toLowerCase();
    const data = (payload?.data as Record<string, any>) || payload;
    const providerTxId = String(
      data?.transaction_id || data?.transactionId || data?.operatorRefId || '',
    );
    const merchantRef = String(
      data?.reference || data?.transactionRefId || data?.originatingTransactionId || '',
    );

    // --- Événements B2C (décaissement vendeurs / livreurs) ---
    if (eventType.startsWith('b2c.transfer.')) {
      if (merchantRef) {
        const terminalEventType =
          /success|succeeded|completed|paid|failed|failure|rejected|cancelled|canceled|expired/.test(
            eventType,
          );
        const eventStatus = String(
          terminalEventType
            ? eventType
            : data?.payment_status || data?.transactionStatus || data?.status || eventType,
        ).toLowerCase();
        const isPaid = /success|succeeded|completed|paid/.test(eventStatus);
        const isFailed = /failed|failure|rejected|cancelled|canceled|expired/.test(eventStatus);
        if (!isPaid && !isFailed) {
          return { received: true };
        }

        const existingPayout = await this.prisma.payoutRequest.findUnique({
          where: { id: merchantRef },
          include: { wallet: true },
        });
        if (existingPayout && existingPayout.status !== 'PAID' && existingPayout.status !== 'REJECTED') {
          await this.prisma.$transaction(async (tx) => {
            const update = await tx.payoutRequest.updateMany({
              where: {
                id: existingPayout.id,
                status: { notIn: ['PAID', 'REJECTED'] },
              },
              data: { status: isPaid ? 'PAID' : 'REJECTED', processedAt: new Date() },
            });
            if (update.count > 0 && !isPaid) {
              const amount = Number(existingPayout.amount);
              const nextBalance = Number(existingPayout.wallet.balance) + amount;
              await tx.wallet.update({
                where: { id: existingPayout.walletId },
                data: { balance: nextBalance },
              });
              await tx.walletTransaction.create({
                data: {
                  walletId: existingPayout.walletId,
                  type: 'CREDIT',
                  amount,
                  currency: existingPayout.wallet.currency,
                  referenceType: 'REFUND',
                  referenceId: existingPayout.id,
                  status: 'AVAILABLE',
                  balanceAfter: nextBalance,
                },
              });
            }
          });
        }
      }
      return { received: true };
    }

    // --- Événements C2B (collecte commandes) ---
    const transaction = await this.prisma.paymentTransaction.findFirst({
      where: {
        OR: [
          ...(merchantRef ? [{ id: merchantRef }] : []),
          ...(providerTxId ? [{ providerReference: providerTxId }] : []),
        ],
      },
    });

    if (!transaction) {
      this.logger.warn(`Webhook paiement : transaction introuvable (ref=${merchantRef}, tx=${providerTxId})`);
      return { received: true };
    }

    const rawStatus = String(data?.payment_status || payload?.status || '').toUpperCase();
    const isSuccessEvent = eventType === 'transaction.success' || rawStatus === 'SUCCESS';
    const isFailEvent =
      eventType === 'transaction.failed' ||
      eventType === 'transaction.cancelled' ||
      rawStatus === 'FAILED' ||
      rawStatus === 'CANCELLED' ||
      rawStatus === 'EXPIRED';

    if (isSuccessEvent) {
      // Contre-vérification fail-closed auprès de /transaction/rest/v2/check
      const checkId = providerTxId || transaction.providerReference || transaction.id;
      const check = await this.maishapay.checkTransactionStatus(checkId, !providerTxId);
      const confirmed = shouldConfirmGatewayPayment({
        isProduction: this.maishapay.isProduction,
        hasLiveCredentials: this.maishapay.isLiveConfigured,
        signatureVerified: validSig,
        liveCheckVerified: check.verified,
        livePaymentStatus: check.paymentStatus,
        declaredSuccess: isSuccessEvent,
      });
      if (confirmed) {
        await this.markPaymentSuccess(transaction.id, { webhook: payload, check: check.raw });
      } else {
        this.logger.warn(
          `Confirmation webhook différée (fail-closed) pour transaction=${transaction.id}`,
        );
      }
    } else if (isFailEvent) {
      await this.markPaymentFailed(transaction.id, payload);
    }

    return { received: true };
  }

  /**
   * Callback GET après redirection carte 3DS (?status=200&description=APPROVED&transactionRefId=...&operatorRefId=...)
   * Ne fait jamais confiance aux seuls paramètres d'URL en production ou avec clés live actives.
   */
  async handleCardRedirectCallback(query: {
    status?: string;
    description?: string;
    transactionRefId?: string;
    operatorRefId?: string;
  }) {
    const refId = query.transactionRefId;
    const opId = query.operatorRefId;
    if (!refId && !opId) {
      throw new BadRequestException('Référence de transaction manquante');
    }

    const transaction = await this.prisma.paymentTransaction.findFirst({
      where: {
        OR: [
          ...(refId ? [{ id: refId }] : []),
          ...(opId ? [{ providerReference: opId }] : []),
        ],
      },
    });
    if (!transaction) {
      throw new NotFoundException('Transaction introuvable');
    }

    const statusCode = Number(query.status || 0);
    const desc = String(query.description || '').toUpperCase();

    if (statusCode === 200 && desc === 'APPROVED') {
      const check = await this.maishapay.checkTransactionStatus(opId || transaction.id, !opId);
      const confirmed = shouldConfirmGatewayPayment({
        isProduction: this.maishapay.isProduction,
        hasLiveCredentials: this.maishapay.isLiveConfigured,
        signatureVerified: true, // redirection navigateur validée exclusivement par /check côté serveur
        liveCheckVerified: check.verified,
        livePaymentStatus: check.paymentStatus,
        declaredSuccess: true,
      });

      if (confirmed) {
        await this.markPaymentSuccess(transaction.id, { callbackQuery: query, check: check.raw });
        return {
          status: 'SUCCESS',
          paymentStatus: 'SUCCESS',
          orderId: transaction.orderId,
          paymentRef: opId || transaction.providerReference,
          operator: transaction.methodCode,
          operatorLabel: OPERATOR_LABELS[transaction.methodCode] || 'Carte Visa / Mastercard',
        };
      }

      return {
        status: 'PENDING',
        paymentStatus: 'PENDING',
        orderId: transaction.orderId,
        paymentRef: opId || transaction.providerReference,
        operator: transaction.methodCode,
        operatorLabel: OPERATOR_LABELS[transaction.methodCode] || 'Carte Visa / Mastercard',
      };
    }

    if (transaction.status === 'PENDING' || transaction.status === 'INITIATED') {
      const check = await this.maishapay.checkTransactionStatus(opId || transaction.id, !opId);
      if (
        !this.maishapay.isLiveConfigured ||
        (check.verified &&
          (check.paymentStatus === 'FAILED' ||
            check.paymentStatus === 'CANCELLED' ||
            check.paymentStatus === 'EXPIRED'))
      ) {
        await this.markPaymentFailed(transaction.id, { callbackQuery: query, check: check.raw });
      }
    }

    return {
      status: desc === 'CANCELED' ? 'CANCELLED' : 'FAILED',
      paymentStatus: desc === 'CANCELED' ? 'CANCELLED' : 'FAILED',
      orderId: transaction.orderId,
      paymentRef: opId || transaction.providerReference,
      operator: transaction.methodCode,
      operatorLabel: OPERATOR_LABELS[transaction.methodCode] || 'Carte Visa / Mastercard',
    };
  }

  /**
   * Vérification de statut authentifiée (pollable par l'utilisateur ou l'admin).
   */
  async checkPaymentStatus(user: AuthenticatedUser, idOrOrderId: string) {
    const transaction = await this.prisma.paymentTransaction.findFirst({
      where: {
        OR: [{ id: idOrOrderId }, { orderId: idOrOrderId }, { providerReference: idOrOrderId }],
      },
      include: { order: true },
      orderBy: { createdAt: 'desc' },
    });
    if (!transaction) throw new NotFoundException('Transaction introuvable');
    if (transaction.order.customerId !== user.id) {
      throw new ForbiddenException("Cette transaction ne vous appartient pas");
    }

    if (transaction.status === 'PENDING' || transaction.status === 'INITIATED') {
      if (
        transaction.methodCode === 'CARD_STRIPE' &&
        transaction.providerReference?.startsWith('pi_') &&
        this.stripe.isConfigured()
      ) {
        const intent = await this.stripe.retrievePaymentIntent(transaction.providerReference);
        if (intent?.status === 'succeeded') {
          await this.markPaymentSuccess(transaction.id, intent);
        } else if (intent?.status === 'canceled') {
          await this.markPaymentFailed(transaction.id, intent);
        }
      } else {
        const checkId = transaction.providerReference || transaction.id;
        const liveCheck = await this.maishapay.checkTransactionStatus(
          checkId,
          !transaction.providerReference,
        );
        if (liveCheck.verified && liveCheck.paymentStatus === 'SUCCESS') {
          await this.markPaymentSuccess(transaction.id, liveCheck.raw);
        } else if (
          liveCheck.verified &&
          (liveCheck.paymentStatus === 'FAILED' ||
            liveCheck.paymentStatus === 'CANCELLED' ||
            liveCheck.paymentStatus === 'EXPIRED')
        ) {
          await this.markPaymentFailed(transaction.id, liveCheck.raw);
        }
      }
    }

    const updated = await this.prisma.paymentTransaction.findUnique({ where: { id: transaction.id } });
    return {
      transactionId: transaction.id,
      orderId: transaction.orderId,
      status: updated?.status || transaction.status,
      paymentStatus: updated?.status || transaction.status,
      operator: transaction.methodCode,
      operatorLabel: OPERATOR_LABELS[transaction.methodCode] || 'Mobile Money',
      paymentRef: transaction.providerReference,
      confirmedAt: updated?.confirmedAt,
    };
  }

  async handleStripeWebhook(rawBody: Buffer, signature: string) {
    const event = this.stripe.constructWebhookEvent(rawBody, signature);

    if (event.type === 'payment_intent.succeeded') {
      const intent = event.data.object as {
        id: string;
        amount_received?: number;
        currency?: string;
      };
      const transaction = await this.prisma.paymentTransaction.findFirst({
        where: { providerReference: intent.id },
      });
      if (transaction) {
        const expectedMinor = Math.round(Number(transaction.amount) * 100);
        const receivedMinor = Number(intent.amount_received ?? expectedMinor);
        if (receivedMinor < expectedMinor) {
          this.logger.warn(
            `Montant Stripe reçu inférieur au total attendu (${receivedMinor} < ${expectedMinor}) pour ${transaction.id}`,
          );
          return { received: true };
        }
        await this.markPaymentSuccess(transaction.id, event.data.object);
      }
    }

    if (event.type === 'payment_intent.payment_failed') {
      const intent = event.data.object as { id: string };
      const transaction = await this.prisma.paymentTransaction.findFirst({
        where: { providerReference: intent.id },
      });
      if (transaction) await this.markPaymentFailed(transaction.id, event.data.object);
    }

    return { received: true };
  }

  private async markPaymentSuccess(transactionId: string, rawPayload: unknown) {
    const transaction = await this.prisma.paymentTransaction.findUnique({
      where: { id: transactionId },
      include: {
        order: true,
        delivery: {
          include: {
            agent: { include: { user: { select: { id: true, fullName: true, phone: true } } } },
            subOrder: {
              include: {
                order: { include: { customer: { select: { id: true, fullName: true, phone: true } } } },
                store: { include: { owner: { select: { id: true, fullName: true, phone: true } } } },
              },
            },
          },
        },
      },
    });
    if (!transaction || transaction.status === 'SUCCESS') return;

    if (transaction.purpose === 'DELIVERY_FEE_ADJUSTMENT') {
      await this.markDeliveryFeePaymentSuccess(transaction.id, rawPayload);
      return;
    }

    const confirmedAt = new Date();
    const pricing = await this.finance.getPlatformPricing().catch(() => null);
    const immediatePayout = Boolean(pricing?.allowImmediateVendorWithdrawal);
    const txAmountNum = Number(transaction.amount || 0);
    const txBaseNum = Number((transaction as { baseAmount?: unknown }).baseAmount ?? 0);
    const feePercent =
      transaction.methodCode === 'CASH_ON_DELIVERY' || txBaseNum <= 0 || txAmountNum <= txBaseNum
        ? 0
        : Number((((txAmountNum - txBaseNum) / txBaseNum) * 100).toFixed(2));
    const paymentRef =
      transaction.providerReference || `ZG-REF-${transaction.id.slice(-8).toUpperCase()}`;

    const orderWithItems = await this.prisma.order.findUnique({
      where: { id: transaction.orderId },
      include: {
        subOrders: {
          include: {
            items: { include: { variant: { include: { product: { select: { productType: true } } } } } },
          },
        },
      },
    });

    const digitalSubOrderIds: string[] = [];
    const physicalSubOrderIds: string[] = [];
    for (const so of orderWithItems?.subOrders || []) {
      const onlyDigital =
        so.items.length > 0 && so.items.every((it) => it.variant.product.productType === 'DIGITAL');
      if (onlyDigital) digitalSubOrderIds.push(so.id);
      else physicalSubOrderIds.push(so.id);
    }
    const allDigital =
      (orderWithItems?.subOrders.length ?? 0) > 0 && physicalSubOrderIds.length === 0;

    await this.prisma.$transaction([
      this.prisma.paymentTransaction.update({
        where: { id: transaction.id },
        data: {
          status: 'SUCCESS',
          providerReference: paymentRef,
          confirmedAt,
          rawProviderPayload: rawPayload as any,
        },
      }),
      this.prisma.order.update({
        where: { id: transaction.orderId },
        data: {
          status: allDigital ? 'DELIVERED' : 'PAID',
          paidAt: confirmedAt,
          paymentMethodCode: transaction.methodCode,
          paymentRef,
          transactionFeePercent: feePercent,
          chargedTotal: transaction.amount,
        },
      }),
      ...(physicalSubOrderIds.length > 0
        ? [
            this.prisma.orderSubOrder.updateMany({
              where: { id: { in: physicalSubOrderIds } },
              data: { status: 'PROCESSING' },
            }),
          ]
        : []),
      ...(digitalSubOrderIds.length > 0
        ? [
            this.prisma.orderSubOrder.updateMany({
              where: { id: { in: digitalSubOrderIds } },
              data: { status: 'DELIVERED' },
            }),
          ]
        : []),
      this.prisma.orderStatusHistory.create({
        data: {
          orderId: transaction.orderId,
          fromStatus: 'PENDING_PAYMENT',
          toStatus: allDigital ? 'DELIVERED' : 'PAID',
          note: allDigital
            ? `Paiement confirmé via ${OPERATOR_LABELS[transaction.methodCode] || transaction.methodCode} — accès numérique instantané débloqué`
            : immediatePayout
            ? `Paiement confirmé via ${OPERATOR_LABELS[transaction.methodCode] || transaction.methodCode} — versement direct vendeur (délai 48h désactivé)`
            : `Paiement confirmé via ${OPERATOR_LABELS[transaction.methodCode] || transaction.methodCode} — délai 48h démarré`,
        },
      }),
    ]);

    // Crédit du wallet vendeur (immédiat si le Super Admin a désactivé les 48h, sinon verrouillé 48h)
    await this.wallets.creditOrderFundsOnPayment(transaction.orderId, confirmedAt).catch((err) => {
      this.logger.warn(`Crédit wallet différé (${transaction.orderId}) : ${String(err)}`);
    });

    await this.audit.log({
      action: 'payment.success',
      entityType: 'PaymentTransaction',
      entityId: transaction.id,
      afterState: { orderId: transaction.orderId, amount: transaction.amount, immediatePayout },
    });

    const paidOrder = await this.prisma.order
      .findUnique({
        where: { id: transaction.orderId },
        include: {
          customer: { select: { id: true, fullName: true, phone: true } },
          subOrders: {
            include: {
              store: {
                include: { owner: { select: { fullName: true, phone: true } } },
              },
            },
          },
        },
      })
      .catch(() => null);

    if (paidOrder) {
      const operatorLabel = OPERATOR_LABELS[transaction.methodCode] || 'Mobile Money';
      const amountLabel = `${Number(transaction.amount).toFixed(2)} ${transaction.currency}`;
      const paymentRef = transaction.providerReference || transaction.id.slice(-8).toUpperCase();
      const storeNames = paidOrder.subOrders.map((s) => s.store.storeName).join(', ');

      const paidScenario = allDigital ? 'ORDER_PAID_DIGITAL' : 'ORDER_PAID_PHYSICAL';
      const inAppFallback = allDigital
        ? `Merci ${paidOrder.customer?.fullName || 'pour votre achat'} ! Votre paiement de ${amountLabel} via ${operatorLabel} (Réf ${paymentRef}) pour ${paidOrder.orderNumber} est confirmé. Votre contenu numérique est disponible dans Mes commandes.`
        : immediatePayout
        ? `Merci ${paidOrder.customer?.fullName || 'pour votre achat'} ! Votre paiement de ${amountLabel} via ${operatorLabel} (Réf ${paymentRef}) pour ${paidOrder.orderNumber} est confirmé et transmis directement au vendeur.`
        : `Merci ${paidOrder.customer?.fullName || 'pour votre achat'} ! Votre paiement de ${amountLabel} via ${operatorLabel} (Réf ${paymentRef}) pour ${paidOrder.orderNumber} est confirmé et protégé sous séquestre 48h.`;
      const inAppMsg = await this.assistant.composeContextualMessage({
        scenario: paidScenario,
        channel: 'inapp',
        recipientRole: 'CLIENT',
        recipientName: paidOrder.customer?.fullName || undefined,
        facts: {
          orderNumber: paidOrder.orderNumber,
          amountLabel,
          operatorLabel,
          paymentRef,
          stores: storeNames,
          settlementMode: immediatePayout
            ? 'Versement direct immédiat au vendeur (délai 48h désactivé)'
            : 'Protection séquestre 48h',
        },
        requiredTokens: [paidOrder.orderNumber, amountLabel, paymentRef],
        fallbackText: inAppFallback,
      });

      await this.notifications
        .notifyUser({
          userId: paidOrder.customerId,
          type: 'order.paid',
          title: `Paiement confirmé · ${paidOrder.orderNumber}`,
          body: inAppMsg.text,
          data: { orderId: paidOrder.id, orderNumber: paidOrder.orderNumber, paymentRef },
        })
        .catch(() => {});

      for (const so of paidOrder.subOrders) {
        await this.notifications.notifyStoreOperators(
          so.storeId,
          {
            type: 'order.paid',
            title: `Paiement reçu · ${paidOrder.orderNumber}`,
            body: `${so.store.storeName} : commande payée (${amountLabel}, réf ${paymentRef}).`,
            data: { orderId: paidOrder.id, orderNumber: paidOrder.orderNumber, paymentRef, storeId: so.storeId },
          },
          paidOrder.customerId,
        );
      }
      await this.notifications.notifyAdmins(
        {
          type: 'order.paid',
          title: `Paiement validé · ${paidOrder.orderNumber}`,
          body: `${amountLabel} via ${operatorLabel} (réf ${paymentRef}) — ${storeNames}.`,
          data: { orderId: paidOrder.id, orderNumber: paidOrder.orderNumber, paymentRef },
        },
        paidOrder.customerId,
      );

      if (paidOrder.customer?.phone) {
        const smsFallback = allDigital
          ? `Paiement ${amountLabel} via ${operatorLabel} confirmé (Réf ${paymentRef}) pour ${paidOrder.orderNumber}. Votre contenu numérique est disponible dans Mes commandes.`
          : `Merci ! Paiement ${amountLabel} via ${operatorLabel} confirmé (Réf ${paymentRef}) pour ${paidOrder.orderNumber}. ZandoGo veille sur votre commande.`;
        const smsResult = await this.assistant.sendContextualSms({
          to: paidOrder.customer.phone,
          notificationKey: 'PAYMENT_SUCCESS_CLIENT',
          scenario: paidScenario,
          recipientRole: 'CLIENT',
          recipientName: paidOrder.customer.fullName || undefined,
          facts: {
            orderNumber: paidOrder.orderNumber,
            amountLabel,
            operatorLabel,
            paymentRef,
          },
          requiredTokens: [paidOrder.orderNumber, amountLabel, paymentRef],
          fallbackText: smsFallback,
        });
        if (smsResult.sent) {
          this.logger.log(
            `SMS de confirmation accepté par Africa's Talking (HTTP ${smsResult.statusCode ?? 'inconnu'}).`,
          );
        } else {
          this.logger.warn(
            `SMS de confirmation non accepté par Africa's Talking (${smsResult.status || 'statut inconnu'}).`,
          );
        }

      }

      for (const subOrder of paidOrder.subOrders) {
        const owner = subOrder.store.owner;
        if (!owner.phone) continue;
        const vendorAmountLabel = `${Number(subOrder.subtotal).toFixed(2)} ${paidOrder.currency}`;
        const fallbackText = `La commande ${paidOrder.orderNumber} est payée (${vendorAmountLabel}). Préparez-la dans votre espace vendeur.`;
        const result = await this.assistant.sendContextualSms({
          to: owner.phone,
          notificationKey: 'ORDER_PAID_VENDOR',
          scenario: allDigital ? 'ORDER_PAID_DIGITAL' : 'ORDER_PAID_PHYSICAL',
          recipientRole: 'VENDOR',
          recipientName: owner.fullName || undefined,
          facts: {
            orderNumber: paidOrder.orderNumber,
            storeName: subOrder.store.storeName,
            amountLabel: vendorAmountLabel,
            paymentStatus: 'Paiement confirmé',
          },
          requiredTokens: [paidOrder.orderNumber, vendorAmountLabel],
          fallbackText,
        });
        if (!result.sent) {
          this.logger.warn(`SMS paiement vendeur non accepté (${result.status}).`);
        }
      }
    }
  }

  private async markDeliveryFeePaymentSuccess(transactionId: string, rawPayload: unknown) {
    const transaction = await this.prisma.paymentTransaction.findUnique({
      where: { id: transactionId },
      include: {
        order: true,
        delivery: {
          include: {
            agent: { include: { user: { select: { id: true, fullName: true, phone: true } } } },
            subOrder: {
              include: {
                order: { include: { customer: { select: { id: true, fullName: true, phone: true } } } },
                store: { include: { owner: { select: { id: true, fullName: true, phone: true } } } },
              },
            },
          },
        },
      },
    });
    if (!transaction || transaction.status === 'SUCCESS') return;
    if (!transaction.delivery) {
      throw new BadRequestException('Le supplément de livraison est introuvable.');
    }

    const delivery = transaction.delivery;
    const order = delivery.subOrder.order;
    const proposedFee = Number(delivery.negotiatedFeeUsd ?? 0);
    const baseAmount = Number(transaction.baseAmount ?? 0);
    const expectedSupplement = proposedFee - Number(delivery.basePaidFee);
    if (
      delivery.status !== 'ASSIGNED' ||
      delivery.feeNegotiationStatus !== 'PAYMENT_PENDING' ||
      !Number.isFinite(proposedFee) ||
      baseAmount <= 0 ||
      Math.abs(expectedSupplement - baseAmount) > 0.01
    ) {
      throw new BadRequestException('Le supplément payé ne correspond plus à la proposition en attente.');
    }

    const confirmedAt = new Date();
    const paymentRef =
      transaction.providerReference || `ZG-REF-${transaction.id.slice(-8).toUpperCase()}`;
    const finalized = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.delivery.updateMany({
        where: {
          id: delivery.id,
          status: 'ASSIGNED',
          feeNegotiationStatus: 'PAYMENT_PENDING',
          negotiatedFeeUsd: delivery.negotiatedFeeUsd,
        },
        data: { estimatedFee: proposedFee, feeNegotiationStatus: 'AGREED' },
      });
      if (claimed.count !== 1) return false;

      const paid = await tx.paymentTransaction.updateMany({
        where: {
          id: transaction.id,
          status: { in: ['INITIATED', 'PENDING'] },
        },
        data: {
          status: 'SUCCESS',
          providerReference: paymentRef,
          confirmedAt,
          rawProviderPayload: rawPayload as any,
        },
      });
      if (paid.count !== 1) {
        throw new BadRequestException('La transaction du supplément a déjà été traitée.');
      }

      await tx.order.update({
        where: { id: order.id },
        data: {
          shippingFee: { increment: baseAmount },
          total: { increment: baseAmount },
          chargedTotal: Number(order.chargedTotal ?? order.total) + Number(transaction.amount),
        },
      });
      await tx.orderStatusHistory.create({
        data: {
          orderId: order.id,
          fromStatus: order.status,
          toStatus: order.status,
          note: `Supplément de livraison de ${baseAmount.toFixed(2)} ${order.currency} payé et confirmé`,
        },
      });
      return true;
    });
    if (!finalized) return;

    const amountLabel = `${Number(transaction.amount).toFixed(2)} ${order.currency}`;
    const parties = [
      {
        userId: order.customer.id,
        userName: order.customer.fullName,
        phone: order.customer.phone,
        role: 'CLIENT' as const,
        notificationKey: 'DELIVERY_FEE_PAID_CLIENT' as const,
      },
      {
        userId: delivery.subOrder.store.owner.id,
        userName: delivery.subOrder.store.owner.fullName,
        phone: delivery.subOrder.store.owner.phone,
        role: 'VENDOR' as const,
        notificationKey: 'DELIVERY_FEE_PAID_VENDOR' as const,
      },
      ...(delivery.agent?.user
        ? [{
            userId: delivery.agent.user.id,
            userName: delivery.agent.user.fullName,
            phone: delivery.agent.user.phone,
            role: 'DELIVERY' as const,
            notificationKey: 'DELIVERY_FEE_PAID_DELIVERY' as const,
          }]
        : []),
    ];

    for (const party of parties) {
      const finalFeeLabel = `${proposedFee.toFixed(2)} ${order.currency}`;
      const fallbackText = `Le supplément ${amountLabel} (${order.orderNumber}) est payé, réf. ${paymentRef}. Tarif final : ${finalFeeLabel}.`;
      const message = await this.assistant.composeContextualMessage({
        scenario: 'DELIVERY_FEE_APPROVED',
        channel: 'inapp',
        recipientRole: party.role,
        recipientName: party.userName || undefined,
        facts: {
          orderNumber: order.orderNumber,
          amountLabel,
          finalFee: finalFeeLabel,
          paymentRef,
        },
        requiredTokens: [order.orderNumber, amountLabel, paymentRef],
        fallbackText,
      });
      await this.notifications
        .notifyUser({
          userId: party.userId,
          type: 'delivery.fee_paid',
          title: `Supplément payé · ${order.orderNumber}`,
          body: message.text,
          data: { deliveryId: delivery.id, orderId: order.id, paymentRef },
        })
        .catch((err) => {
          this.logger.warn(`Notification du supplément non enregistrée (${String(err)}).`);
        });

      if (party.phone) {
        const smsResult = await this.assistant.sendContextualSms({
          to: party.phone,
          notificationKey: party.notificationKey,
          scenario: 'DELIVERY_FEE_APPROVED',
          recipientRole: party.role,
          recipientName: party.userName || undefined,
          facts: {
            orderNumber: order.orderNumber,
            amountLabel,
            finalFee: finalFeeLabel,
            paymentRef,
          },
          requiredTokens: [order.orderNumber, amountLabel, paymentRef],
          fallbackText,
        });
        if (!smsResult.sent) {
          this.logger.warn(`SMS de supplément de livraison non accepté (${smsResult.status}).`);
        }
      }
    }
  }

  private async markPaymentFailed(transactionId: string, rawPayload: unknown) {
    const transaction = await this.prisma.paymentTransaction.findUnique({
      where: { id: transactionId },
      include: {
        delivery: true,
        order: {
          include: {
            customer: { select: { fullName: true, phone: true } },
            subOrders: { include: { items: true } },
          },
        },
      },
    });
    if (!transaction || transaction.status === 'FAILED' || transaction.status === 'SUCCESS') return;

    if (transaction.purpose === 'DELIVERY_FEE_ADJUSTMENT') {
      const failed = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.paymentTransaction.updateMany({
          where: { id: transaction.id, status: { in: ['INITIATED', 'PENDING'] } },
          data: { status: 'FAILED', rawProviderPayload: rawPayload as any },
        });
        if (updated.count !== 1) return false;
        if (transaction.delivery) {
          await tx.delivery.updateMany({
            where: {
              id: transaction.delivery.id,
              feeNegotiationStatus: 'PAYMENT_PENDING',
            },
            data: { feeNegotiationStatus: 'PENDING_CUSTOMER_APPROVAL' },
          });
        }
        return true;
      });
      if (!failed) return;
      await this.audit.log({
        action: 'payment.delivery_fee_failed',
        entityType: 'PaymentTransaction',
        entityId: transaction.id,
        afterState: { orderId: transaction.orderId, deliveryId: transaction.deliveryId },
      });
      const amountLabel = `${Number(transaction.amount).toFixed(2)} ${transaction.currency}`;
      const failureMessage = await this.assistant.composeContextualMessage({
        scenario: 'PAYMENT_FAILED',
        channel: 'inapp',
        recipientRole: 'CLIENT',
        recipientName: transaction.order.customer.fullName || undefined,
        facts: {
          orderNumber: transaction.order.orderNumber,
          amountLabel,
          operatorLabel: OPERATOR_LABELS[transaction.methodCode] || transaction.methodCode,
          paymentStatus: 'Échec',
        },
        requiredTokens: [transaction.order.orderNumber, amountLabel],
        fallbackText: `Le paiement du supplément ${amountLabel} pour ${transaction.order.orderNumber} a échoué. Vous pouvez réessayer depuis le suivi de la commande.`,
      });
      await this.notifications
        .notifyUser({
          userId: transaction.order.customerId,
          type: 'delivery.fee_payment_failed',
          title: `Paiement du supplément échoué · ${transaction.order.orderNumber}`,
          body: failureMessage.text,
          data: { deliveryId: transaction.deliveryId, orderId: transaction.orderId },
        })
        .catch((err) => this.logger.warn(`Notification d’échec du supplément non enregistrée (${String(err)}).`));
      if (transaction.order.customer.phone) {
        const result = await this.assistant.sendContextualSms({
          to: transaction.order.customer.phone,
          notificationKey: 'PAYMENT_FAILED_CLIENT',
          scenario: 'PAYMENT_FAILED',
          recipientRole: 'CLIENT',
          recipientName: transaction.order.customer.fullName || undefined,
          facts: {
            orderNumber: transaction.order.orderNumber,
            amountLabel,
            operatorLabel: OPERATOR_LABELS[transaction.methodCode] || transaction.methodCode,
            paymentStatus: 'Échec',
          },
          requiredTokens: [transaction.order.orderNumber, amountLabel],
          fallbackText: `Le paiement du supplément de livraison (${amountLabel}) pour ${transaction.order.orderNumber} a échoué. Vous pouvez réessayer depuis le suivi de la commande.`,
        });
        if (!result.sent) this.logger.warn(`SMS d’échec du supplément non accepté (${result.status}).`);
      }
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.paymentTransaction.update({
        where: { id: transaction.id },
        data: { status: 'FAILED', rawProviderPayload: rawPayload as any },
      });

      await tx.order.update({ where: { id: transaction.orderId }, data: { status: 'CANCELLED' } });

      for (const subOrder of transaction.order.subOrders) {
        await tx.orderSubOrder.update({ where: { id: subOrder.id }, data: { status: 'CANCELLED' } });
        for (const item of subOrder.items) {
          const variant = await tx.productVariant.update({
            where: { id: item.productVariantId },
            data: { stockQty: { increment: item.quantity } },
            select: { productId: true, stockQty: true },
          });
          await tx.productStockMovement.create({
            data: {
              productId: variant.productId,
              variantId: item.productVariantId,
              movementType: 'ORDER_CANCELLED',
              quantityDelta: item.quantity,
              quantityBefore: variant.stockQty - item.quantity,
              quantityAfter: variant.stockQty,
              referenceId: transaction.orderId,
              note: `Stock restitué après échec du paiement ${transaction.order.orderNumber}`,
            },
          });
        }
      }

      await tx.orderStatusHistory.create({
        data: {
          orderId: transaction.orderId,
          fromStatus: 'PENDING_PAYMENT',
          toStatus: 'CANCELLED',
          note: `Échec du paiement via ${OPERATOR_LABELS[transaction.methodCode] || transaction.methodCode} — stock restauré`,
        },
      });
    });

    await this.audit.log({
      action: 'payment.failed',
      entityType: 'PaymentTransaction',
      entityId: transaction.id,
      afterState: { orderId: transaction.orderId },
    });

    if (transaction.order.customer.phone) {
      const amountLabel = `${Number(transaction.amount).toFixed(2)} ${transaction.currency}`;
      const operatorLabel = OPERATOR_LABELS[transaction.methodCode] || transaction.methodCode;
      const fallbackText = `Le paiement de ${amountLabel} pour la commande ${transaction.order.orderNumber} n’a pas abouti. Vérifiez votre solde ou réessayez avec un autre moyen de paiement.`;
      try {
        const result = await this.assistant.sendContextualSms({
          to: transaction.order.customer.phone,
          notificationKey: 'PAYMENT_FAILED_CLIENT',
          scenario: 'PAYMENT_FAILED',
          recipientRole: 'CLIENT',
          recipientName: transaction.order.customer.fullName || undefined,
          facts: {
            orderNumber: transaction.order.orderNumber,
            amountLabel,
            operatorLabel,
            paymentStatus: 'Échec',
          },
          requiredTokens: [transaction.order.orderNumber, amountLabel],
          fallbackText,
        });
        if (!result.sent) this.logger.warn(`SMS paiement échoué non accepté (${result.status}).`);
      } catch (err) {
        this.logger.warn(`SMS paiement échoué non envoyé (${String(err)}).`);
      }
    }
  }

  async confirmCashOnDelivery(orderId: string, lat: number, lng: number) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        customer: { select: { fullName: true, phone: true } },
        subOrders: {
          include: {
            store: { include: { owner: { select: { fullName: true, phone: true } } } },
            delivery: {
              include: { agent: { include: { user: { select: { fullName: true, phone: true } } } } },
            },
          },
        },
      },
    });
    if (!order) throw new NotFoundException('Commande introuvable');

    const transaction = await this.prisma.paymentTransaction.create({
      data: {
        orderId,
        methodCode: 'CASH_ON_DELIVERY',
        amount: order.total,
        currency: order.currency,
        status: 'SUCCESS',
        confirmedAt: new Date(),
        rawProviderPayload: { collectedAt: { lat, lng } },
      },
    });

    await this.audit.log({
      action: 'payment.cash_confirmed',
      entityType: 'PaymentTransaction',
      entityId: transaction.id,
      afterState: { orderId, lat, lng },
    });

    if (order.customer.phone) {
      const amountLabel = `${Number(order.total).toFixed(2)} ${order.currency}`;
      const fallbackText = `Paiement en espèces de ${amountLabel} pour la commande ${order.orderNumber} enregistré à la livraison. Merci d’avoir choisi ZandoGo.`;
      try {
        const result = await this.assistant.sendContextualSms({
          to: order.customer.phone,
          notificationKey: 'CASH_PAYMENT_CONFIRMED_CLIENT',
          scenario: 'CASH_PAYMENT_CONFIRMED',
          recipientRole: 'CLIENT',
          recipientName: order.customer.fullName || undefined,
          facts: {
            orderNumber: order.orderNumber,
            amountLabel,
            paymentMethod: 'Espèces à la livraison',
            paymentStatus: 'Encaissé',
          },
          requiredTokens: [order.orderNumber, amountLabel],
          fallbackText,
        });
        if (!result.sent) this.logger.warn(`SMS paiement espèces non accepté (${result.status}).`);
      } catch (err) {
        this.logger.warn(`SMS paiement espèces non envoyé (${String(err)}).`);
      }
    }

    for (const subOrder of order.subOrders) {
      const owner = subOrder.store.owner;
      if (!owner.phone) continue;
      const amountLabel = `${Number(subOrder.subtotal).toFixed(2)} ${order.currency}`;
      const result = await this.assistant.sendContextualSms({
        to: owner.phone,
        notificationKey: 'CASH_PAYMENT_CONFIRMED_VENDOR',
        scenario: 'CASH_PAYMENT_CONFIRMED',
        recipientRole: 'VENDOR',
        recipientName: owner.fullName || undefined,
        facts: {
          orderNumber: order.orderNumber,
          storeName: subOrder.store.storeName,
          amountLabel,
          paymentStatus: 'Espèces encaissées',
        },
        requiredTokens: [order.orderNumber, amountLabel],
        fallbackText: `Le paiement en espèces de la commande ${order.orderNumber} a été encaissé à la livraison.`,
      });
      if (!result.sent) this.logger.warn(`SMS encaissement vendeur non accepté (${result.status}).`);
    }

    for (const subOrder of order.subOrders) {
      const agent = subOrder.delivery?.agent?.user;
      if (!agent?.phone) continue;
      const result = await this.assistant.sendContextualSms({
        to: agent.phone,
        notificationKey: 'CASH_PAYMENT_CONFIRMED_DELIVERY',
        scenario: 'CASH_PAYMENT_CONFIRMED',
        recipientRole: 'DELIVERY',
        recipientName: agent.fullName || undefined,
        facts: {
          orderNumber: order.orderNumber,
          amountLabel: `${Number(subOrder.subtotal).toFixed(2)} ${order.currency}`,
          paymentStatus: 'Espèces encaissées et enregistrées',
        },
        requiredTokens: [order.orderNumber],
        fallbackText: `L’encaissement en espèces de la commande ${order.orderNumber} est enregistré dans ZandoGo.`,
      });
      if (!result.sent) this.logger.warn(`SMS encaissement livreur non accepté (${result.status}).`);
    }

    return transaction;
  }
}
