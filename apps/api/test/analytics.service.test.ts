import { describe, expect, it } from 'bun:test';
import { AnalyticsService } from '../src/modules/analytics/analytics.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { FinanceService } from '../src/modules/finance/finance.service';

describe('AnalyticsService.getAdminAnalytics', () => {
  it('returns the metrics and series consumed by the admin analytics page', async () => {
    const now = new Date();
    const service = new AnalyticsService(
      {
        order: {
          findMany: async () => [
            {
              id: 'paid-order',
              total: 25,
              createdAt: now,
              paidAt: now,
              deliveryAddress: { ville: 'Goma', commune: 'Karisimbi' },
              subOrders: [
                {
                  storeId: 'store-1',
                  subtotal: 20,
                  commissionAmount: 2,
                  store: { storeName: 'Boutique 1' },
                },
              ],
            },
            {
              id: 'unpaid-order',
              total: 100,
              createdAt: now,
              paidAt: null,
              deliveryAddress: null,
              subOrders: [],
            },
          ],
        },
        vendorStore: {
          findMany: async () => [{ id: 'store-1', storeName: 'Boutique 1', status: 'ACTIVE' }],
        },
        dispute: { findMany: async () => [] },
        paymentTransaction: {
          findMany: async () => [
            { orderId: 'paid-order', methodCode: 'MOBILE_MONEY_MPESA', amount: 25.88, status: 'SUCCESS', confirmedAt: now },
            { orderId: 'unpaid-order', methodCode: 'CARD_STRIPE', amount: 103.5, status: 'PENDING' },
          ],
        },
      } as unknown as PrismaService,
      {
        getPlatformPricing: async () => ({
          paymentTransactionFeePercent: 3.5,
          allowImmediateVendorWithdrawal: false,
        }),
      } as unknown as FinanceService,
    );

    const result = await service.getAdminAnalytics();

    expect(result.kpis.grossVolumeUsd).toBe(25);
    expect(result.kpis.platformCommissionEarnedUsd).toBe(2);
    expect(result.revenueSeries).toHaveLength(7);
    expect(result.paymentMethods).toEqual([
      { label: 'M-Pesa', count: 1, volumeUsd: 25.88 },
    ]);
    expect(result.storeRevenueSeries).toEqual([
      { label: 'Boutique 1', revenueUsd: 20, ordersCount: 1 },
    ]);
    expect(result.regionalBreakdown).toEqual([{ label: 'Goma, Karisimbi', value: 1 }]);
  });
});
