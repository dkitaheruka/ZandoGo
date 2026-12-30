import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RoleName } from '@prisma/client';
import {
  getStoreDeliveryConfigKey,
  parseExactFixedDeliveryFee,
  parseStoreDeliveryConfig,
  sumExactUsdAmounts,
} from '../src/modules/vendors/store-delivery-config.helper';
import { VendorsService } from '../src/modules/vendors/vendors.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { DeliveryService } from '../src/modules/delivery/delivery.service';
import { ChatService } from '../src/modules/realtime/chat.service';

describe('Vendor default delivery agent & fixed delivery fee', () => {
  it('validates exact fixed USD fees with zero silent rounding', () => {
    expect(parseExactFixedDeliveryFee('3.50')).toBe(3.5);
    expect(parseExactFixedDeliveryFee('2,75')).toBe(2.75);
    expect(parseExactFixedDeliveryFee('')).toBeNull();
    expect(parseExactFixedDeliveryFee(null)).toBeNull();
    expect(() => parseExactFixedDeliveryFee('3.125')).toThrow(BadRequestException);
    expect(() => parseExactFixedDeliveryFee('-1')).toThrow(BadRequestException);
    expect(sumExactUsdAmounts([0.1, 0.2])).toBe(0.3);
  });

  it('persists defaultAgentId, fixedFeeUsd, and negotiableWithClient in PlatformSetting for store owners', async () => {
    const savedSettings = new Map<string, unknown>();
    const prisma: any = {
      vendorStore: {
        findUnique: async () => ({ id: 'store-1', ownerId: 'owner-1', storeName: 'Goma Shop' }),
      },
      platformSetting: {
        findUnique: async ({ where }: any) =>
          savedSettings.has(where.key) ? { key: where.key, value: savedSettings.get(where.key) } : null,
        upsert: async ({ where, create, update }: any) => {
          savedSettings.set(where.key, savedSettings.has(where.key) ? update.value : create.value);
          return { key: where.key, value: savedSettings.get(where.key) };
        },
      },
      deliveryAgent: {
        findUnique: async ({ where }: any) => {
          if (where.id === 'agent-ok') {
            return {
              id: 'agent-ok',
              affiliation: 'PLATFORM_POOL',
              vendorStoreId: null,
              user: { fullName: 'Jean Moto' },
            };
          }
          if (where.id === 'agent-other-store') {
            return {
              id: 'agent-other-store',
              affiliation: 'VENDOR_DEDICATED',
              vendorStoreId: 'store-other',
              user: { fullName: 'Autre Livreur' },
            };
          }
          return null;
        },
      },
    };

    const vendors = new VendorsService(
      prisma,
      { log: async () => {} } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    const owner = {
      id: 'owner-1',
      email: 'owner@test.cd',
      roles: [{ role: RoleName.VENDOR_OWNER, scopeId: 'store-1' }],
    } as any;

    const saved = await vendors.updateStoreDeliveryConfig(owner, 'store-1', {
      defaultAgentId: 'agent-ok',
      fixedFeeUsd: '4.25',
      negotiableWithClient: false,
    });

    expect(saved.defaultAgentId).toBe('agent-ok');
    expect(saved.defaultAgentName).toBe('Jean Moto');
    expect(saved.fixedFeeUsd).toBe(4.25);
    expect(saved.negotiableWithClient).toBe(false);
    expect(savedSettings.has(getStoreDeliveryConfigKey('store-1'))).toBe(true);

    // Reject agent dedicated to another store
    await expect(
      vendors.updateStoreDeliveryConfig(owner, 'store-1', { defaultAgentId: 'agent-other-store' }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Reject staff/stranger editing pricing policy
    await expect(
      vendors.updateStoreDeliveryConfig(
        { id: 'staff-1', email: 's@test.cd', roles: [{ role: RoleName.VENDOR_STAFF, scopeId: 'store-1' }] } as any,
        'store-1',
        { fixedFeeUsd: '1.00' },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('applies vendor fixed delivery fee in OrdersService.checkout and respects CLICK_AND_COLLECT = 0', async () => {
    const createPayload: any[] = [];
    const tx: any = {
      order: {
        create: async ({ data }: any) => {
          createPayload.push(data);
          return {
            id: 'ord-fixed',
            orderNumber: 'CMD-FIXED',
            currency: 'USD',
            shippingFee: data.shippingFee,
            total: data.total,
            subOrders: [
              {
                id: 'sub-1',
                storeId: 'store-1',
                subtotal: 20,
                store: { id: 'store-1', storeName: 'Goma Shop' },
                items: [{ id: 'oi-1' }],
              },
            ],
          };
        },
      },
      productVariant: {
        updateMany: async () => ({ count: 1 }),
        findUnique: async () => ({ stockQty: 4 }),
      },
      productStockMovement: { create: async () => ({}) },
      cartItem: { deleteMany: async () => ({}) },
    };

    const prisma: any = {
      cart: {
        findUnique: async () => ({
          id: 'cart-1',
          items: [
            {
              id: 'ci-1',
              productVariantId: 'var-1',
              quantity: 1,
              unitPriceSnapshot: 20,
              variant: {
                id: 'var-1',
                stockQty: 5,
                productId: 'prod-1',
                product: {
                  id: 'prod-1',
                  title: 'Chaussures',
                  productType: 'PHYSICAL',
                  status: 'ACTIVE',
                  storeId: 'store-1',
                  basePriceUsd: 20,
                  store: { id: 'store-1', status: 'ACTIVE', commissionRate: 5 },
                  images: [],
                },
              },
            },
          ],
        }),
      },
      address: { findUnique: async () => ({ id: 'addr-1', userId: 'buyer-1', latitude: -1.67, longitude: 29.22 }) },
      platformSetting: {
        findMany: async () => [
          {
            key: getStoreDeliveryConfigKey('store-1'),
            value: {
              defaultAgentId: 'agent-ok',
              defaultAgentName: 'Jean Moto',
              fixedFeeUsd: 4.5,
              negotiableWithClient: false,
            },
          },
        ],
      },
      $transaction: async (cb: any) => cb(tx),
    };

    const orders = new OrdersService(
      prisma,
      { log: async () => {} } as any,
      {} as any,
      {} as any,
      { startConversation: async () => ({ id: 'conv-1' }) } as any,
      { notifyStoreOperators: async () => {}, notifyAdmins: async () => {} } as any,
    );

    const buyer = { id: 'buyer-1', email: 'b@test.cd', roles: [{ role: RoleName.CUSTOMER }] } as any;
    const res = await orders.checkout(buyer, {
      deliveryAddressId: 'addr-1',
      deliveryOptionId: 'EXPRESS_MOTO',
      currency: 'USD',
    } as any);

    expect(createPayload[0].shippingFee).toBe(4.5);
    expect(createPayload[0].total).toBe(24.5);
    expect(res.deliveryPricing).toEqual({
      hasFixedVendorFee: true,
      fixedFeeUsd: 4.5,
      negotiableWithClient: false,
      hasDefaultAgent: true,
    });

    const pickupRes = await orders.checkout(buyer, {
      deliveryAddressId: 'addr-1',
      deliveryOptionId: 'CLICK_AND_COLLECT',
      currency: 'USD',
    } as any);
    expect(createPayload[1].shippingFee).toBe(0);
    expect(pickupRes.deliveryPricing.hasFixedVendorFee).toBe(false);
  });

  it('blocks fee negotiation in DeliveryService and ChatService when vendor sets non-negotiable fixed fee', async () => {
    const fixedConfig = parseStoreDeliveryConfig({
      defaultAgentId: 'agent-1',
      fixedFeeUsd: 5,
      negotiableWithClient: false,
    });

    const deliveryPrisma: any = {
      delivery: {
        findUnique: async () => ({
          id: 'del-1',
          status: 'ASSIGNED',
          basePaidFee: 5,
          negotiatedFeeUsd: 5,
          feeNegotiationStatus: 'AGREED',
          agent: { userId: 'driver-1', user: { fullName: 'Jean' } },
          subOrder: {
            storeId: 'store-1',
            store: { owner: { fullName: 'Owner' } },
            order: {
              customerId: 'buyer-1',
              status: 'PENDING_PAYMENT',
              customer: { fullName: 'Client' },
            },
          },
        }),
      },
      platformSetting: {
        findUnique: async () => ({ key: getStoreDeliveryConfigKey('store-1'), value: fixedConfig }),
      },
    };

    const deliveryService = new DeliveryService(
      deliveryPrisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      deliveryService.negotiateDeliveryFee(
        { id: 'buyer-1', roles: [{ role: RoleName.CUSTOMER }] } as any,
        'del-1',
        { action: 'COUNTER', feeUsd: 3 },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);

    const chatPrisma: any = {
      conversationParticipant: {
        findUnique: async () => ({ userId: 'buyer-1', conversationId: 'conv-1' }),
      },
      conversation: {
        findUnique: async () => ({
          id: 'conv-1',
          type: 'CUSTOMER_DELIVERY',
          orderId: 'ord-1',
          metadata: {},
        }),
      },
      order: {
        findUnique: async () => ({
          id: 'ord-1',
          customerId: 'buyer-1',
          status: 'PENDING_PAYMENT',
          subOrders: [{ storeId: 'store-1', delivery: null }],
        }),
      },
      platformSetting: {
        findMany: async () => [{ key: getStoreDeliveryConfigKey('store-1'), value: fixedConfig }],
      },
    };

    const chatService = new ChatService(
      chatPrisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      chatService.sendDeliveryOffer(
        { id: 'buyer-1', roles: [{ role: RoleName.CUSTOMER }] } as any,
        'conv-1',
        { action: 'PROPOSE', feeUsd: 2.5 },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
