import { describe, expect, it, mock } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { Currency } from '@prisma/client';
import { WalletsService } from '../src/modules/wallets/wallets.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { AuditService } from '../src/common/audit/audit.service';
import { FinanceService } from '../src/modules/finance/finance.service';
import { AssistantService } from '../src/modules/assistant/assistant.service';
import { MaishaPayService } from '../src/modules/payments/maishapay.service';
import { AuthenticatedUser } from '../src/modules/auth/decorators/current-user.decorator';

describe('Wallet payout escrow', () => {
  it('does not request a payout or initiate B2C using credits that are still locked', async () => {
    const lockedCreditFilter = mock();
    const initiateB2cTransfer = mock();
    const store = { ownerId: 'vendor-user', payoutBlocked: false };
    const prisma = {
      wallet: {
        findUnique: async () => ({
          id: 'vendor-wallet',
          ownerType: 'VENDOR',
          ownerId: 'store-id',
          currency: Currency.CDF,
          balance: 100,
        }),
      },
      vendorStore: { findUnique: async () => store },
      dispute: { findFirst: async () => null },
      platformSetting: { findUnique: async () => ({ value: { enabled: false } }) },
      $transaction: async (callback: (tx: Record<string, any>) => Promise<unknown>) =>
        callback({
          $queryRaw: async () => [],
          walletTransaction: {
            updateMany: async (args: { where: unknown }) => {
              lockedCreditFilter(args.where);
              return { count: 0 };
            },
            aggregate: async () => ({ _sum: { amount: 0 } }),
          },
          payoutRequest: { create: mock() },
        }),
    };
    const service = new WalletsService(
      prisma as unknown as PrismaService,
      {} as AuditService,
      new ConfigService(),
      { getPlatformPricing: async () => ({ allowImmediateVendorWithdrawal: false }) } as unknown as FinanceService,
      {} as AssistantService,
      { initiateB2cTransfer } as unknown as MaishaPayService,
    );
    const user = {
      id: 'vendor-user',
      roles: [{ role: 'VENDOR' }],
    } as AuthenticatedUser;

    await expect(
      service.requestPayout(user, {
        walletId: 'vendor-wallet',
        amount: 100,
        method: 'AIRTEL',
        phoneNumber: '+243812345678',
      }),
    ).rejects.toThrow('Solde disponible insuffisant');

    expect(lockedCreditFilter).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'LOCKED',
        type: 'CREDIT',
        availableAt: { lte: expect.any(Date) },
      }),
    );
    expect(initiateB2cTransfer).not.toHaveBeenCalled();
  });
});
