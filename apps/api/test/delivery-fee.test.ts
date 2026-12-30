import { describe, expect, it } from 'bun:test';
import { AssistantService } from '../src/modules/assistant/assistant.service';
import { AuthenticatedUser } from '../src/modules/auth/decorators/current-user.decorator';
import { DeliveryService } from '../src/modules/delivery/delivery.service';
import { UpdateDeliveryStatusDto } from '../src/modules/delivery/dto/update-delivery-status.dto';
import { AfricasTalkingSmsService } from '../src/modules/realtime/africastalking-sms.service';
import { NotificationsGateway } from '../src/modules/realtime/notifications.gateway';
import { TrackingGateway } from '../src/modules/realtime/tracking.gateway';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { WalletsService } from '../src/modules/wallets/wallets.service';
import { AuditService } from '../src/common/audit/audit.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { UploadsService } from '../src/modules/uploads/uploads.service';

function makeDeliveryService(initialStatus = 'NONE') {
  const delivery = {
    id: 'delivery-1',
    status: 'ASSIGNED',
    agentId: 'agent-id',
    agent: {
      userId: 'driver-1',
      user: { fullName: 'Livreur', phone: '+243820000001' },
    },
    feeNegotiationStatus: initialStatus,
    negotiatedFeeUsd: initialStatus === 'PENDING_CUSTOMER_APPROVAL' ? 5.5 : null,
    estimatedFee: 3.5,
    basePaidFee: 3.5,
    clientGoogleMapsUrl: null,
    subOrder: {
      id: 'suborder-1',
      orderId: 'order-1',
      storeId: 'store-1',
      store: {
        ownerId: 'vendor-1',
        owner: { fullName: 'Vendeur', phone: '+243820000002' },
      },
      order: {
        id: 'order-1',
        orderNumber: 'ZG-TEST-1',
        customerId: 'customer-1',
        status: 'PROCESSING',
        paymentMethodCode: 'MOBILE_MONEY_MPESA',
        shippingFee: 3.5,
        total: 25,
        currency: 'USD',
        customer: { fullName: 'Client', phone: '+243820000003' },
      },
    },
  };
  let orderUpdated = false;
  const prisma = {
    delivery: {
      findUnique: async () => delivery,
    },
    platformSetting: {
      findUnique: async () => null,
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        delivery: {
          update: async ({ data }: { data: Record<string, unknown> }) => {
            Object.assign(delivery, data);
            return delivery;
          },
        },
        order: {
          update: async () => {
            orderUpdated = true;
          },
        },
      }),
  } as unknown as PrismaService;
  const service = new DeliveryService(
    prisma,
    { log: async () => undefined } as unknown as AuditService,
    {} as WalletsService,
    {} as PaymentsService,
    {} as TrackingGateway,
    {
      notifyUser: async () => undefined,
    } as unknown as NotificationsGateway,
    {
      composeContextualMessage: async ({ fallbackText }: { fallbackText: string }) => ({ text: fallbackText }),
      sendContextualSms: async () => ({ sent: true }),
    } as unknown as AssistantService,
    {} as UploadsService,
    {} as AfricasTalkingSmsService,
  );
  return { service, delivery, wasOrderUpdated: () => orderUpdated };
}

const customer = { id: 'customer-1', roles: [] } as AuthenticatedUser;
const driver = { id: 'driver-1', roles: [] } as AuthenticatedUser;

describe('Delivery fee approval', () => {
  it('requires the customer to approve a post-payment increase before pickup', async () => {
    const { service, delivery } = makeDeliveryService();
    const result = await service.negotiateDeliveryFee(driver, delivery.id, {
      action: 'PROPOSE',
      feeUsd: 5.5,
    });

    expect(result.feeNegotiationStatus).toBe('PENDING_CUSTOMER_APPROVAL');
    await expect(
      service.updateStatus(driver, delivery.id, { status: 'PICKED_UP' } as UpdateDeliveryStatusDto),
    ).rejects.toThrow('Attendez l’approbation et le paiement du supplément par le client.');
  });

  it('does not mark a paid-order supplement accepted before its payment', async () => {
    const { service, delivery, wasOrderUpdated } = makeDeliveryService('PENDING_CUSTOMER_APPROVAL');

    await expect(
      service.negotiateDeliveryFee(customer, delivery.id, {
        action: 'ACCEPT',
        feeUsd: 0,
      }),
    ).rejects.toThrow('Le supplément doit être payé avant que le tarif soit accepté.');
    expect(wasOrderUpdated()).toBe(false);
  });

  it('allows the customer to refuse a quote and returns it to the courier', async () => {
    const { service, delivery } = makeDeliveryService('PENDING_CUSTOMER_APPROVAL');
    const result = await service.negotiateDeliveryFee(customer, delivery.id, {
      action: 'REJECT',
      feeUsd: 5.5,
    });

    expect(result.feeNegotiationStatus).toBe('REJECTED');
  });
});
