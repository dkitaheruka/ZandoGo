import 'reflect-metadata';
import { describe, expect, it } from 'bun:test';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { BadRequestException } from '@nestjs/common';
import { CartService } from '../src/modules/orders/cart.service';
import { OrdersService } from '../src/modules/orders/orders.service';
import { ChatService } from '../src/modules/realtime/chat.service';
import { CreateProductDto } from '../dist/modules/catalog/dto/create-product.dto';
import { RoleName } from '@prisma/client';

describe('Cart & checkout stock rules for PHYSICAL vs DIGITAL/SERVICE', () => {
  it('allows adding DIGITAL and SERVICE products to cart even when stockQty is 0', async () => {
    for (const productType of ['DIGITAL', 'SERVICE'] as const) {
      let createdItem: any = null;
      const prisma: any = {
        productVariant: {
          findUnique: async () => ({
            id: 'var-1',
            stockQty: 0,
            priceOverride: null,
            product: { id: 'prod-1', status: 'ACTIVE', productType, basePriceUsd: 15 },
          }),
        },
        cart: { upsert: async () => ({ id: 'cart-1' }) },
        cartItem: {
          findFirst: async () => null,
          create: async (args: any) => {
            createdItem = args.data;
            return { id: 'ci-1', ...args.data };
          },
        },
      };
      const service = new CartService(prisma);
      const result = await service.addItem(
        { id: 'user-1', email: 'u@test.cd', roles: [{ role: RoleName.CUSTOMER }] } as any,
        { productVariantId: 'var-1', quantity: 2 },
      );
      expect(result.id).toBe('ci-1');
      expect(createdItem.quantity).toBe(2);
    }
  });

  it('still blocks PHYSICAL products when stockQty is insufficient', async () => {
    const prisma: any = {
      productVariant: {
        findUnique: async () => ({
          id: 'var-phys',
          stockQty: 1,
          priceOverride: null,
          product: { id: 'prod-phys', status: 'ACTIVE', productType: 'PHYSICAL', basePriceUsd: 20 },
        }),
      },
      cart: { upsert: async () => ({ id: 'cart-1' }) },
      cartItem: { findFirst: async () => null },
    };
    const service = new CartService(prisma);
    await expect(
      service.addItem(
        { id: 'user-1', email: 'u@test.cd', roles: [{ role: RoleName.CUSTOMER }] } as any,
        { productVariantId: 'var-phys', quantity: 2 },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('does not decrement stock or log stock movements for DIGITAL/SERVICE items during checkout', async () => {
    let decremented = 0;
    let movementCreated = 0;
    const tx: any = {
      order: {
        create: async () => ({
          id: 'ord-1',
          orderNumber: 'ZG-TEST-1',
          currency: 'USD',
          total: 25,
          subOrders: [
            {
              id: 'sub-1',
              storeId: 'store-1',
              subtotal: 25,
              store: { id: 'store-1', storeName: 'Agence Express' },
              items: [{ id: 'oi-1' }],
            },
          ],
        }),
      },
      productVariant: {
        update: async () => {
          decremented += 1;
          return { stockQty: 0 };
        },
      },
      productStockMovement: {
        create: async () => {
          movementCreated += 1;
        },
      },
      cartItem: { deleteMany: async () => ({}) },
    };
    const prisma: any = {
      cart: {
        findUnique: async () => ({
          id: 'cart-1',
          items: [
            {
              id: 'ci-1',
              productVariantId: 'var-svc',
              quantity: 1,
              unitPriceSnapshot: 25,
              variant: {
                id: 'var-svc',
                stockQty: 0,
                productId: 'prod-svc',
                product: {
                  id: 'prod-svc',
                  title: 'Livraison express Goma',
                  productType: 'DIGITAL',
                  status: 'ACTIVE',
                  storeId: 'store-1',
                  basePriceUsd: 25,
                  store: { id: 'store-1', status: 'ACTIVE', commissionRate: 5 },
                  images: [],
                },
              },
            },
          ],
        }),
      },
      exchangeRate: { findFirst: async () => ({ rate: 2850 }) },
      $transaction: async (cb: any) => cb(tx),
    };
    const audit: any = { log: async () => {} };
    const catalog: any = {};
    const payments: any = {};
    const notifications: any = {
      notifyStoreOperators: async () => {},
      notifyAdmins: async () => {},
    };
    const chat: any = { startConversation: async () => ({ id: 'conv-1' }) };
    const service = new OrdersService(prisma, audit, catalog, payments, chat, notifications);
    const created = await service.checkout(
      { id: 'buyer-1', email: 'b@test.cd', roles: [{ role: RoleName.CUSTOMER }] } as any,
      { deliveryOptionCode: 'CLICK_AND_COLLECT', currency: 'USD' } as any,
    );
    expect(created.orderNumber).toBe('ZG-TEST-1');
    expect(decremented).toBe(0);
    expect(movementCreated).toBe(0);
  });
});

describe('ChatService courier-to-customer routing', () => {
  it('routes an assigned courier starting CUSTOMER_DELIVERY chat to the order customer', async () => {
    let createdParticipants: any[] = [];
    const prisma: any = {
      delivery: {
        findFirst: async () => ({
          agent: { userId: 'driver-1' },
          subOrder: { order: { customerId: 'customer-1' } },
        }),
      },
      deliveryAgent: {
        findFirst: async () => ({ userId: 'other-driver-2' }),
      },
      user: {
        findUnique: async ({ where }: any) =>
          where.id === 'customer-1' ? { id: 'customer-1', status: 'ACTIVE' } : null,
      },
      conversation: {
        findFirst: async () => null,
        create: async (args: any) => {
          createdParticipants = args.data.participants.create;
          return {
            id: 'conv-drv',
            type: 'CUSTOMER_DELIVERY',
            orderId: 'ord-1',
            participants: createdParticipants,
            messages: [],
          };
        },
      },
    };
    const service = new ChatService(
      prisma,
      {} as any,
      {} as any,
      { getUserStatus: () => ({ isOnline: true, lastSeenAt: null }) } as any,
    );
    const conv = await service.startConversation(
      { id: 'driver-1', email: 'd@test.cd', roles: [{ role: RoleName.DELIVERY_AGENT }] } as any,
      { type: 'CUSTOMER_DELIVERY' as any, orderId: 'ord-1' },
    );
    expect(conv.id).toBe('conv-drv');
    expect(createdParticipants.map((p) => p.userId).sort()).toEqual(['customer-1', 'driver-1']);
  });

  it('labels Google Maps directions URLs as itinerary and preserves pin labeling', async () => {
    const savedMessages: any[] = [];
    const prisma: any = {
      conversationParticipant: { findUnique: async () => ({ id: 'cp-1' }) },
      conversation: {
        findUnique: async () => ({
          id: 'conv-1',
          type: 'CUSTOMER_VENDOR',
          orderId: null,
          metadata: {},
        }),
        update: async () => ({}),
      },
      message: {
        create: async ({ data }: any) => {
          const msg = { id: `m-${savedMessages.length + 1}`, ...data, createdAt: new Date() };
          savedMessages.push(msg);
          return msg;
        },
      },
      $transaction: async (ops: any[]) => Promise.all(ops),
    };
    const service = new ChatService(
      prisma,
      {} as any,
      {} as any,
      { getUserStatus: () => ({ isOnline: true, lastSeenAt: null }) } as any,
    );
    const user = { id: 'customer-1', email: 'c@test.cd', roles: [{ role: RoleName.CUSTOMER }] } as any;

    const dirRes = await service.shareLocation(user, 'conv-1', {
      lat: -1.6741,
      lng: 29.2285,
      googleMapsUrl: 'https://www.google.com/maps/dir/?api=1&destination=-1.6741,29.2285&travelmode=driving',
    });
    expect(dirRes.location.label).toBe('Itinéraire partagé');
    expect(savedMessages[0].content).toContain('Itinéraire Google Maps partagé');

    const pinRes = await service.shareLocation(user, 'conv-1', {
      lat: -1.6741,
      lng: 29.2285,
      googleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=-1.6741,29.2285',
    });
    expect(pinRes.location.label).toBe('Position partagée');
    expect(savedMessages[1].content).toContain('Position Google Maps partagée');
  });
});

describe('CreateProductDto pricingUnit compatibility', () => {
  it('accepts UNIT, KM, FIXED, HOUR, and FLAT pricing units', async () => {
    for (const pricingUnit of ['UNIT', 'KM', 'FIXED', 'HOUR', 'FLAT']) {
      const dto = plainToInstance(CreateProductDto, {
        title: 'Service Test',
        slug: 'service-test',
        productType: 'SERVICE',
        pricingUnit,
        basePriceUsd: 10,
        categoryId: 'cat-1',
        variants: [{ sku: 'SKU-1', stockQty: 1 }],
      });
      const errors = await validate(dto);
      const pricingErrors = errors.filter((e) => e.property === 'pricingUnit');
      expect(pricingErrors).toHaveLength(0);
    }
  });

  it('rejects unknown pricingUnit values', async () => {
    const dto = plainToInstance(CreateProductDto, {
      title: 'Service Test',
      slug: 'service-test',
      productType: 'SERVICE',
      pricingUnit: 'INVALID_UNIT',
      basePriceUsd: 10,
      categoryId: 'cat-1',
      variants: [{ sku: 'SKU-1', stockQty: 1 }],
    });
    const errors = await validate(dto);
    expect(errors.some((e) => e.property === 'pricingUnit')).toBe(true);
  });
});
