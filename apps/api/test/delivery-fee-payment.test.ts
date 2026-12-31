import { describe, expect, it } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../src/common/audit/audit.service';
import { AuthenticatedUser } from '../src/modules/auth/decorators/current-user.decorator';
import { AssistantService } from '../src/modules/assistant/assistant.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { MaishaPayService } from '../src/modules/payments/maishapay.service';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { InitiatePaymentDto } from '../src/modules/payments/dto/initiate-payment.dto';
import { StripeService } from '../src/modules/payments/stripe.service';
import { NotificationsGateway } from '../src/modules/realtime/notifications.gateway';
import { WalletsService } from '../src/modules/wallets/wallets.service';
import { PrismaService } from '../src/prisma/prisma.service';

function createPaymentService(feePercent = 0) {
  const order = {
    id: 'order-1',
    orderNumber: 'ZG-TEST-1',
    customerId: 'customer-1',
    status: 'PROCESSING',
    paymentMethodCode: 'MOBILE_MONEY_MPESA',
    shippingFee: 3.5,
    total: 25,
    currency: 'USD',
    customer: { fullName: 'Client', phone: '+243820000003' },
  };
  const delivery = {
    id: 'delivery-1',
    orderId: 'order-1',
    agentId: 'agent-1',
    status: 'ASSIGNED',
    feeNegotiationStatus: 'PENDING_CUSTOMER_APPROVAL',
    negotiatedFeeUsd: 5.5,
    basePaidFee: 3.5,
    subOrder: { orderId: 'order-1', order },
  };
  const createdTransactions: Record<string, unknown>[] = [];
  const prisma = {
    order: { findUnique: async () => order },
    delivery: {
      findUnique: async () => delivery,
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (
          delivery.id !== where.id ||
          delivery.status !== where.status ||
          delivery.feeNegotiationStatus !== where.feeNegotiationStatus
        ) {
          return { count: 0 };
        }
        Object.assign(delivery, data);
        return { count: 1 };
      },
    },
    paymentTransaction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        createdTransactions.push(data);
        return { id: 'transaction-1' };
      },
      update: async () => undefined,
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        delivery: {
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            if (
              delivery.id !== where.id ||
              delivery.status !== where.status ||
              delivery.feeNegotiationStatus !== where.feeNegotiationStatus
            ) {
              return { count: 0 };
            }
            Object.assign(delivery, data);
            return { count: 1 };
          },
        },
        paymentTransaction: {
          create: async ({ data }: { data: Record<string, unknown> }) => {
            createdTransactions.push(data);
            return { id: 'transaction-1' };
          },
        },
      }),
  } as unknown as PrismaService;
  const maishapay = {
    isProduction: false,
    isLiveConfigured: true,
    initiateMobileMoneyPayment: async () => ({
      transactionId: 'provider-transaction-1',
      paymentStatus: 'PENDING',
      ussdCode: '*123#',
      expiresAt: undefined,
      paymentPageUrl: undefined,
      raw: {},
    }),
  } as unknown as MaishaPayService;
  const service = new PaymentsService(
    prisma,
    {} as AuditService,
    maishapay,
    {} as StripeService,
    { get: () => undefined } as unknown as ConfigService,
    {
      getPlatformPricing: async () => ({
        paymentTransactionFeePercent: feePercent,
      }),
    } as unknown as FinanceService,
    {} as AssistantService,
    {} as NotificationsGateway,
    {} as WalletsService,
  );
  return { service, delivery, createdTransactions };
}

const customer = { id: 'customer-1', email: 'client@example.cd', roles: [] } as AuthenticatedUser;
const payment = {
  orderId: 'order-1',
  deliveryId: 'delivery-1',
  methodCode: 'MOBILE_MONEY_MPESA',
  phoneNumber: '+243820000003',
} as InitiatePaymentDto;

describe('Delivery fee supplement payment', () => {
  it('charges only the unpaid difference when admin fee is 0% and prevents duplicate payment attempts', async () => {
    const { service, delivery, createdTransactions } = createPaymentService(0);
    const result = await service.initiatePayment(customer, payment);

    expect(result.baseTotal).toBe(2);
    expect(result.transactionFeePercent).toBe(0);
    expect(result.transactionFeeAmount).toBe(0);
    expect(result.chargedTotal).toBe(2);
    expect(createdTransactions).toHaveLength(1);
    expect(createdTransactions[0]).toMatchObject({
      purpose: 'DELIVERY_FEE_ADJUSTMENT',
      deliveryId: 'delivery-1',
      baseAmount: 2,
      amount: 2,
    });
    expect(delivery.feeNegotiationStatus).toBe('PAYMENT_PENDING');

    await expect(service.initiatePayment(customer, payment)).rejects.toThrow(
      'Aucun supplément de livraison n’attend votre approbation.',
    );
    expect(createdTransactions).toHaveLength(1);
  });

  it('adds the admin-configured future ZandoGo percentage when set above 0%', async () => {
    const { service, createdTransactions } = createPaymentService(2);
    const result = await service.initiatePayment(customer, payment);

    expect(result.baseTotal).toBe(2);
    expect(result.transactionFeePercent).toBe(2);
    expect(result.transactionFeeAmount).toBe(0.04);
    expect(result.chargedTotal).toBe(2.04);
    expect(createdTransactions[0]).toMatchObject({
      baseAmount: 2,
      amount: 2.04,
    });
  });
});
