import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { BadRequestException } from '@nestjs/common';
import { RoleName } from '@prisma/client';
import { OrdersService } from '../src/modules/orders/orders.service';

describe('Atomic stock reservation & expired order reconciliation', () => {
  it('rejects checkout atomically when concurrent reservation depletes PHYSICAL stock', async () => {
    const tx: any = {
      order: {
        create: async () => ({
          id: 'ord-race',
          orderNumber: 'CMD-RACE',
          currency: 'USD',
          total: 30,
          subOrders: [
            {
              id: 'sub-1',
              storeId: 'store-1',
              subtotal: 30,
              store: { id: 'store-1', storeName: 'Boutique Goma' },
              items: [{ id: 'oi-1' }],
            },
          ],
        }),
      },
      productVariant: {
        updateMany: async () => ({ count: 0 }),
      },
      cartItem: { deleteMany: async () => ({}) },
    };

    const prisma: any = {
      cart: {
        findUnique: async () => ({
          id: 'cart-race',
          items: [
            {
              id: 'ci-1',
              productVariantId: 'var-last',
              quantity: 1,
              unitPriceSnapshot: 30,
              variant: {
                id: 'var-last',
                stockQty: 1,
                productId: 'prod-1',
                product: {
                  id: 'prod-1',
                  title: 'Article dernier stock',
                  productType: 'PHYSICAL',
                  status: 'ACTIVE',
                  storeId: 'store-1',
                  basePriceUsd: 30,
                  store: { id: 'store-1', status: 'ACTIVE', commissionRate: 5 },
                  images: [],
                },
              },
            },
          ],
        }),
      },
      exchangeRate: { findFirst: async () => ({ rate: 2850 }) },
      address: { findUnique: async () => ({ id: 'addr-1', userId: 'buyer-1' }) },
      platformSetting: { findMany: async () => [] },
      $transaction: async (cb: any) => cb(tx),
    };

    const service = new OrdersService(
      prisma,
      { log: async () => {} } as any,
      {} as any,
      {} as any,
      { startConversation: async () => ({ id: 'conv-1' }) } as any,
      { notifyStoreOperators: async () => {}, notifyAdmins: async () => {} } as any,
    );

    await expect(
      service.checkout(
        { id: 'buyer-1', email: 'b@test.cd', roles: [{ role: RoleName.CUSTOMER }] } as any,
        { deliveryAddressId: 'addr-1', deliveryOptionCode: 'CLICK_AND_COLLECT', currency: 'USD' } as any,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('cancels stale PENDING_PAYMENT orders without active payments and restores PHYSICAL stock only', async () => {
    const stockIncrements: Array<{ variantId: string; qty: number }> = [];
    const movements: any[] = [];
    const tx: any = {
      order: { updateMany: async () => ({ count: 1 }) },
      productVariant: {
        update: async ({ where, data }: any) => {
          stockIncrements.push({ variantId: where.id, qty: data.stockQty.increment });
          return { stockQty: 5 + data.stockQty.increment };
        },
      },
      productStockMovement: {
        create: async ({ data }: any) => {
          movements.push(data);
        },
      },
      orderStatusHistory: { create: async () => ({}) },
    };

    let queriedWhere: any = null;
    const prisma: any = {
      order: {
        findMany: async ({ where }: any) => {
          queriedWhere = where;
          return [
            {
              id: 'ord-old',
              orderNumber: 'CMD-OLD-1',
              subOrders: [
                {
                  items: [
                    {
                      productVariantId: 'var-phys',
                      quantity: 2,
                      variant: { product: { id: 'p-phys', productType: 'PHYSICAL' } },
                    },
                    {
                      productVariantId: 'var-dig',
                      quantity: 1,
                      variant: { product: { id: 'p-dig', productType: 'DIGITAL' } },
                    },
                  ],
                },
              ],
            },
          ];
        },
      },
      $transaction: async (cb: any) => cb(tx),
    };

    const service = new OrdersService(
      prisma,
      { log: async () => {} } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const res = await service.releaseExpiredPendingOrders(
      { id: 'admin-1', email: 'a@test.cd', roles: [{ role: RoleName.ADMIN }] } as any,
      24,
    );

    expect(queriedWhere.paymentTransactions.none.status.in).toEqual(['PENDING', 'SUCCESS']);
    expect(res.cancelledCount).toBe(1);
    expect(res.restoredUnits).toBe(2);
    expect(stockIncrements).toEqual([{ variantId: 'var-phys', qty: 2 }]);
    expect(movements).toHaveLength(1);
    expect(movements[0].movementType).toBe('ORDER_CANCELLED');
  });
});
