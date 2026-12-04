import { describe, expect, it } from 'bun:test';
import * as bcrypt from 'bcrypt';
import { DeliveryProofType } from '@prisma/client';
import { AuditService } from '../src/common/audit/audit.service';
import { AuthenticatedUser } from '../src/modules/auth/decorators/current-user.decorator';
import { AssistantService } from '../src/modules/assistant/assistant.service';
import { CompleteDeliveryDto } from '../src/modules/delivery/dto/complete-delivery.dto';
import { DeliveryService } from '../src/modules/delivery/delivery.service';
import { AfricasTalkingSmsService } from '../src/modules/realtime/africastalking-sms.service';
import { NotificationsGateway } from '../src/modules/realtime/notifications.gateway';
import { TrackingGateway } from '../src/modules/realtime/tracking.gateway';
import { UploadsService } from '../src/modules/uploads/uploads.service';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { WalletsService } from '../src/modules/wallets/wallets.service';
import { PrismaService } from '../src/prisma/prisma.service';

async function createDeliveryService(options: {
  expiresAt: Date;
  attempts?: number;
}) {
  const delivery = {
    agent: { userId: 'agent-1' },
    agentId: 'agent-id',
    subOrder: { order: {} },
    deliveryOtpHash: await bcrypt.hash('123456', 4),
    deliveryOtpExpiresAt: options.expiresAt,
    deliveryOtpAttempts: options.attempts ?? 0,
  };
  let attempts = delivery.deliveryOtpAttempts;
  let transactionCalled = false;
  const prisma = {
    delivery: {
      findUnique: async () => delivery,
      updateMany: async () => {
        attempts += 1;
        return { count: 1 };
      },
    },
    $transaction: async () => {
      transactionCalled = true;
      throw new Error('Delivery should not complete for this test.');
    },
  } as unknown as PrismaService;
  const service = new DeliveryService(
    prisma,
    {} as AuditService,
    {} as WalletsService,
    {} as PaymentsService,
    {} as TrackingGateway,
    {} as NotificationsGateway,
    {} as AssistantService,
    {} as UploadsService,
    {} as AfricasTalkingSmsService,
  );
  return {
    service,
    getAttempts: () => attempts,
    wasTransactionCalled: () => transactionCalled,
  };
}

const agent = { id: 'agent-1' } as AuthenticatedUser;
const wrongCode = {
  proofType: DeliveryProofType.OTP_CODE,
  otpValue: '654321',
  lat: 0,
  lng: 0,
} as CompleteDeliveryDto;

describe('Delivery handoff OTP verification', () => {
  it('rejects a wrong code and records the failed attempt', async () => {
    const { service, getAttempts, wasTransactionCalled } = await createDeliveryService({
      expiresAt: new Date(Date.now() + 60_000),
    });

    await expect(service.completeDelivery(agent, 'delivery-1', wrongCode)).rejects.toThrow(
      'Le code de remise est incorrect.',
    );
    expect(getAttempts()).toBe(1);
    expect(wasTransactionCalled()).toBe(false);
  });

  it('rejects an expired code without counting a verification attempt', async () => {
    const { service, getAttempts } = await createDeliveryService({
      expiresAt: new Date(Date.now() - 1),
    });

    await expect(service.completeDelivery(agent, 'delivery-1', wrongCode)).rejects.toThrow(
      'Le code de remise est absent ou expiré.',
    );
    expect(getAttempts()).toBe(0);
  });

  it('blocks verification after the attempt limit is reached', async () => {
    const { service, getAttempts } = await createDeliveryService({
      expiresAt: new Date(Date.now() + 60_000),
      attempts: 5,
    });

    await expect(service.completeDelivery(agent, 'delivery-1', wrongCode)).rejects.toThrow(
      'Le nombre de tentatives de vérification du code est dépassé.',
    );
    expect(getAttempts()).toBe(5);
  });
});
