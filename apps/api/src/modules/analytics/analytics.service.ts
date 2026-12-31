import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { RoleName } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { FinanceService } from '../finance/finance.service';

@Injectable()
export class AnalyticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly finance: FinanceService,
  ) {}

  async getVendorAnalytics(user: AuthenticatedUser, storeId: string) {
    const store = await this.prisma.vendorStore.findUnique({ where: { id: storeId } });
    if (!store) throw new NotFoundException('Boutique introuvable');
    const isAdmin = user.roles.some(
      (r) => r.role === RoleName.ADMIN || r.role === RoleName.SUPER_ADMIN,
    );
    if (!isAdmin && store.ownerId !== user.id) {
      throw new ForbiddenException("Vous n'avez pas accès aux analyses de cette boutique");
    }

    const subOrders = await this.prisma.orderSubOrder.findMany({
      where: { storeId },
      include: {
        items: { include: { variant: { include: { product: true } } } },
        order: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    const totalRevenueUsd = subOrders.reduce((s, so) => s + Number(so.subtotal || 0), 0);
    const totalCommissionUsd = subOrders.reduce((s, so) => s + Number(so.commissionAmount || 0), 0);
    const totalOrders = subOrders.length;
    const paidOrders = subOrders.filter((so) =>
      ['PAID', 'PROCESSING', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(so.order.status),
    ).length;

    const statusBuckets: Record<string, number> = {};
    subOrders.forEach((so) => {
      statusBuckets[so.status] = (statusBuckets[so.status] || 0) + 1;
    });

    const dailyMap = new Map<string, { label: string; revenueUsd: number; ordersCount: number }>();
    const days = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
    days.forEach((d) => dailyMap.set(d, { label: d, revenueUsd: 0, ordersCount: 0 }));

    subOrders.forEach((so) => {
      const idx = (so.createdAt.getDay() + 6) % 7;
      const key = days[idx];
      const bucket = dailyMap.get(key)!;
      bucket.revenueUsd = Number((bucket.revenueUsd + Number(so.subtotal || 0)).toFixed(2));
      bucket.ordersCount += 1;
    });

    const productSales = new Map<string, { title: string; qty: number; revenueUsd: number }>();
    subOrders.forEach((so) => {
      so.items.forEach((it) => {
        const pTitle = it.variant?.product?.title || 'Produit';
        const cur = productSales.get(pTitle) || { title: pTitle, qty: 0, revenueUsd: 0 };
        cur.qty += it.quantity;
        cur.revenueUsd = Number((cur.revenueUsd + Number(it.unitPrice) * it.quantity).toFixed(2));
        productSales.set(pTitle, cur);
      });
    });

    return {
      storeId: store.id,
      storeName: store.storeName,
      kpis: {
        grossRevenueUsd: Number(totalRevenueUsd.toFixed(2)),
        netVendorUsd: Number((totalRevenueUsd - totalCommissionUsd).toFixed(2)),
        platformCommissionUsd: Number(totalCommissionUsd.toFixed(2)),
        totalOrders,
        paidOrders,
        averageBasketUsd: totalOrders > 0 ? Number((totalRevenueUsd / totalOrders).toFixed(2)) : 0,
      },
      revenueSeries: Array.from(dailyMap.values()),
      statusBreakdown: Object.entries(statusBuckets).map(([label, value]) => ({ label, value })),
      topProducts: Array.from(productSales.values())
        .sort((a, b) => b.revenueUsd - a.revenueUsd)
        .slice(0, 5),
    };
  }

  async getAdminAnalytics() {
    const [orders, stores, disputes, pricing, txs] = await Promise.all([
      this.prisma.order.findMany({
        include: {
          deliveryAddress: true,
          subOrders: { include: { store: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.vendorStore.findMany(),
      this.prisma.dispute.findMany(),
      this.finance.getPlatformPricing(),
      this.prisma.paymentTransaction.findMany(),
    ]);

    const successfulOrderIds = new Set(
      txs.filter((transaction) => transaction.status === 'SUCCESS').map((transaction) => transaction.orderId),
    );
    const paidOrders = orders.filter(
      (order) =>
        successfulOrderIds.has(order.id) &&
        order.status !== 'CANCELLED' &&
        order.status !== 'REFUNDED',
    );
    const grossVolumeUsd = paidOrders.reduce((s, o) => s + Number(o.total || 0), 0);
    const platformCommissionEarnedUsd = paidOrders.reduce(
      (sum, order) =>
        sum + order.subOrders.reduce((orderSum, subOrder) => orderSum + Number(subOrder.commissionAmount || 0), 0),
      0,
    );
    const txFeeRate = Number(pricing.paymentTransactionFeePercent ?? 0) / 100;
    const totalTransactionFeesUsd = Number(
      txs
        .filter((t) => t.status === 'SUCCESS' && t.methodCode !== 'CASH_ON_DELIVERY')
        .reduce((s, t) => {
          const amount = Number(t.amount || 0);
          const base = Number((t as { baseAmount?: unknown }).baseAmount);
          if (Number.isFinite(base) && base > 0) {
            return s + Math.max(0, amount - base);
          }
          return txFeeRate > 0 ? s + amount * (txFeeRate / (1 + txFeeRate)) : s;
        }, 0)
        .toFixed(2),
    );

    const operatorLabels: Record<string, string> = {
      MOBILE_MONEY_MPESA: 'M-Pesa',
      MOBILE_MONEY_AIRTEL: 'Airtel Money',
      MOBILE_MONEY_ORANGE: 'Orange Money',
      MOBILE_MONEY_MTN: 'MTN MoMo',
      CARD_STRIPE: 'Carte bancaire',
    };
    const operatorCounts: Record<string, { label: string; count: number; volumeUsd: number }> = {};
    txs
      .filter((transaction) => transaction.status === 'SUCCESS' && transaction.methodCode !== 'CASH_ON_DELIVERY')
      .forEach((t) => {
        const key = t.methodCode;
        if (!operatorCounts[key]) {
          operatorCounts[key] = { label: operatorLabels[key] || key, count: 0, volumeUsd: 0 };
        }
        operatorCounts[key].count += 1;
        operatorCounts[key].volumeUsd = Number(
          (operatorCounts[key].volumeUsd + Number(t.amount)).toFixed(2),
        );
      });

    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const weekly = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(today);
      date.setUTCDate(today.getUTCDate() - (6 - index));
      return {
        dateKey: date.toISOString().slice(0, 10),
        label: date.toLocaleDateString('fr-FR', { weekday: 'short', timeZone: 'UTC' }),
        revenueUsd: 0,
        ordersCount: 0,
      };
    });
    const weeklyByDate = new Map(weekly.map((day) => [day.dateKey, day]));
    const paymentDateByOrder = new Map<string, Date>();
    txs.forEach((transaction) => {
      if (transaction.status !== 'SUCCESS' || !transaction.confirmedAt) return;
      const current = paymentDateByOrder.get(transaction.orderId);
      if (!current || transaction.confirmedAt > current) {
        paymentDateByOrder.set(transaction.orderId, transaction.confirmedAt);
      }
    });
    paidOrders.forEach((order) => {
      const paidAt = order.paidAt ?? paymentDateByOrder.get(order.id) ?? order.createdAt;
      const day = weeklyByDate.get(paidAt.toISOString().slice(0, 10));
      if (!day) return;
      day.revenueUsd = Number((day.revenueUsd + Number(order.total || 0)).toFixed(2));
      day.ordersCount += 1;
    });

    const storeSales = new Map<
      string,
      { label: string; revenueUsd: number; ordersCount: number }
    >();
    const regions = new Map<string, number>();
    paidOrders.forEach((order) => {
      order.subOrders.forEach((subOrder) => {
        const sale = storeSales.get(subOrder.storeId) || {
          label: subOrder.store.storeName,
          revenueUsd: 0,
          ordersCount: 0,
        };
        sale.revenueUsd = Number((sale.revenueUsd + Number(subOrder.subtotal || 0)).toFixed(2));
        sale.ordersCount += 1;
        storeSales.set(subOrder.storeId, sale);
      });

      const address = order.deliveryAddress;
      const region = [address?.ville, address?.commune].filter(Boolean).join(', ') || 'Non renseignée';
      regions.set(region, (regions.get(region) || 0) + 1);
    });

    return {
      kpis: {
        grossVolumeUsd: Number(grossVolumeUsd.toFixed(2)),
        totalOrders: orders.length,
        activeStores: stores.filter((s) => s.status === 'ACTIVE').length,
        totalStores: stores.length,
        openDisputes: disputes.filter((d) => d.status === 'OPEN').length,
        paymentTransactionFeePercent: pricing.paymentTransactionFeePercent,
        totalTransactionFeesUsd,
        platformCommissionEarnedUsd: Number(platformCommissionEarnedUsd.toFixed(2)),
        allowImmediateVendorWithdrawal: pricing.allowImmediateVendorWithdrawal,
      },
      revenueSeries: weekly.map(({ dateKey: _dateKey, ...day }) => day),
      paymentMethods: Object.values(operatorCounts).sort((a, b) => b.volumeUsd - a.volumeUsd),
      storeRevenueSeries: Array.from(storeSales.values())
        .sort((a, b) => b.revenueUsd - a.revenueUsd)
        .slice(0, 6),
      regionalBreakdown: Array.from(regions, ([label, value]) => ({ label, value }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 8),
      topStores: stores
        .slice(0, 6)
        .map((s) => ({
          id: s.id,
          storeName: s.storeName,
          commissionRate: Number(s.commissionRate),
          status: s.status,
          payoutBlocked: s.payoutBlocked,
        })),
    };
  }
}
