import { BadRequestException, Injectable } from '@nestjs/common';
import { Currency } from '@prisma/client';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { SetExchangeRateDto } from './dto/set-exchange-rate.dto';
import { UpdatePricingDto } from './dto/update-pricing.dto';

export interface PlatformPricingConfig {
  storeCreationFeeUsd: number;
  servicePhysicalFeeUsd: number;
  serviceDigitalFeeUsd: number;
  servicePrestationFeeUsd: number;
  certificationMonthlyFeeUsd: number;
  certificationQuarterlyFeeUsd: number;
  adEssentialMonthlyFeeUsd: number;
  adProCarouselMonthlyFeeUsd: number;
  defaultCommissionPercent: number;
  paymentTransactionFeePercent: number;
  allowImmediateVendorWithdrawal: boolean;
  updatedAt: string;
}

export interface PlatformSupportContact {
  isActive: boolean;
  serviceName: string;
  address: string;
  email: string;
  phone: string;
  whatsapp: string;
  hours: string;
  updatedAt?: string;
}

const DEFAULT_PRICING: Omit<PlatformPricingConfig, 'updatedAt'> = {
  storeCreationFeeUsd: 15,
  servicePhysicalFeeUsd: 15,
  serviceDigitalFeeUsd: 10,
  servicePrestationFeeUsd: 20,
  certificationMonthlyFeeUsd: 15,
  certificationQuarterlyFeeUsd: 39,
  adEssentialMonthlyFeeUsd: 29,
  adProCarouselMonthlyFeeUsd: 59,
  defaultCommissionPercent: 5,
  paymentTransactionFeePercent: 3.5,
  allowImmediateVendorWithdrawal: false,
};

@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async getSupportContact(): Promise<PlatformSupportContact> {
    const setting = await this.prisma.platformSetting.findUnique({ where: { key: 'public_support_contact' } });
    const value = (setting?.value as Partial<PlatformSupportContact> | null) ?? {};
    return {
      isActive: Boolean(value.isActive),
      serviceName: value.serviceName?.trim() || 'Support ZandoGo',
      address: value.address?.trim() || '',
      email: value.email?.trim() || '',
      phone: value.phone?.trim() || '',
      whatsapp: value.whatsapp?.trim() || '',
      hours: value.hours?.trim() || '',
      ...(setting?.updatedAt ? { updatedAt: setting.updatedAt.toISOString() } : {}),
    };
  }

  async updateSupportContact(admin: AuthenticatedUser, input: PlatformSupportContact): Promise<PlatformSupportContact> {
    const value: PlatformSupportContact = {
      isActive: input.isActive,
      serviceName: input.serviceName.trim(),
      address: input.address.trim(),
      email: input.email.trim(),
      phone: input.phone.trim(),
      whatsapp: input.whatsapp.trim(),
      hours: input.hours.trim(),
    };
    if (value.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email)) {
      throw new BadRequestException('Adresse e-mail de support invalide.');
    }
    const saved = await this.prisma.platformSetting.upsert({
      where: { key: 'public_support_contact' },
      update: { value: value as any, updatedBy: admin.id },
      create: { key: 'public_support_contact', value: value as any, updatedBy: admin.id },
    });
    await this.audit.log({
      actorUserId: admin.id,
      action: 'platform_support_contact.update',
      entityType: 'PlatformSetting',
      entityId: 'public_support_contact',
      afterState: value,
    });
    return { ...value, updatedAt: saved.updatedAt.toISOString() };
  }

  async getPlatformPricing(): Promise<PlatformPricingConfig> {
    const setting = await this.prisma.platformSetting.findUnique({
      where: { key: 'vendor_pricing' },
    });
    const raw = (setting?.value as Partial<PlatformPricingConfig> | null) ?? {};
    return {
      storeCreationFeeUsd: Number(raw.storeCreationFeeUsd ?? DEFAULT_PRICING.storeCreationFeeUsd),
      servicePhysicalFeeUsd: Number(raw.servicePhysicalFeeUsd ?? DEFAULT_PRICING.servicePhysicalFeeUsd),
      serviceDigitalFeeUsd: Number(raw.serviceDigitalFeeUsd ?? DEFAULT_PRICING.serviceDigitalFeeUsd),
      servicePrestationFeeUsd: Number(raw.servicePrestationFeeUsd ?? DEFAULT_PRICING.servicePrestationFeeUsd),
      certificationMonthlyFeeUsd: Number(
        raw.certificationMonthlyFeeUsd ?? DEFAULT_PRICING.certificationMonthlyFeeUsd,
      ),
      certificationQuarterlyFeeUsd: Number(
        raw.certificationQuarterlyFeeUsd ?? DEFAULT_PRICING.certificationQuarterlyFeeUsd,
      ),
      adEssentialMonthlyFeeUsd: Number(
        raw.adEssentialMonthlyFeeUsd ?? DEFAULT_PRICING.adEssentialMonthlyFeeUsd,
      ),
      adProCarouselMonthlyFeeUsd: Number(
        raw.adProCarouselMonthlyFeeUsd ?? DEFAULT_PRICING.adProCarouselMonthlyFeeUsd,
      ),
      defaultCommissionPercent: Number(
        raw.defaultCommissionPercent ?? DEFAULT_PRICING.defaultCommissionPercent,
      ),
      paymentTransactionFeePercent: Number(
        raw.paymentTransactionFeePercent ?? DEFAULT_PRICING.paymentTransactionFeePercent,
      ),
      allowImmediateVendorWithdrawal: Boolean(
        raw.allowImmediateVendorWithdrawal ?? DEFAULT_PRICING.allowImmediateVendorWithdrawal,
      ),
      updatedAt: setting?.updatedAt?.toISOString() ?? new Date().toISOString(),
    };
  }

  async updatePlatformPricing(admin: AuthenticatedUser, dto: UpdatePricingDto): Promise<PlatformPricingConfig> {
    const current = await this.getPlatformPricing();
    const nextValue = {
      storeCreationFeeUsd: dto.storeCreationFeeUsd ?? current.storeCreationFeeUsd,
      servicePhysicalFeeUsd: dto.servicePhysicalFeeUsd ?? current.servicePhysicalFeeUsd,
      serviceDigitalFeeUsd: dto.serviceDigitalFeeUsd ?? current.serviceDigitalFeeUsd,
      servicePrestationFeeUsd: dto.servicePrestationFeeUsd ?? current.servicePrestationFeeUsd,
      certificationMonthlyFeeUsd: dto.certificationMonthlyFeeUsd ?? current.certificationMonthlyFeeUsd,
      certificationQuarterlyFeeUsd:
        dto.certificationQuarterlyFeeUsd ?? current.certificationQuarterlyFeeUsd,
      adEssentialMonthlyFeeUsd: dto.adEssentialMonthlyFeeUsd ?? current.adEssentialMonthlyFeeUsd,
      adProCarouselMonthlyFeeUsd: dto.adProCarouselMonthlyFeeUsd ?? current.adProCarouselMonthlyFeeUsd,
      defaultCommissionPercent: dto.defaultCommissionPercent ?? current.defaultCommissionPercent,
      paymentTransactionFeePercent:
        dto.paymentTransactionFeePercent ?? current.paymentTransactionFeePercent,
      allowImmediateVendorWithdrawal:
        dto.allowImmediateVendorWithdrawal ?? current.allowImmediateVendorWithdrawal,
    };

    const saved = await this.prisma.platformSetting.upsert({
      where: { key: 'vendor_pricing' },
      update: { value: nextValue as any, updatedBy: admin.id },
      create: { key: 'vendor_pricing', value: nextValue as any, updatedBy: admin.id },
    });

    if (nextValue.allowImmediateVendorWithdrawal && !current.allowImmediateVendorWithdrawal) {
      const lockedPayouts = await this.prisma.walletTransaction.findMany({
        where: { status: 'LOCKED', type: 'CREDIT', referenceType: 'ORDER_PAYOUT' },
      });
      const now = new Date();
      for (const tx of lockedPayouts) {
        if (!tx.referenceId) continue;
        const sub = await this.prisma.orderSubOrder.findUnique({
          where: { id: tx.referenceId },
          include: { store: { select: { payoutBlocked: true } } },
        });
        if (!sub || sub.store.payoutBlocked) continue;
        const storeImmediateSetting = await this.prisma.platformSetting.findUnique({
          where: { key: `store_immediate_withdrawal:${sub.storeId}` },
        });
        if ((storeImmediateSetting?.value as { enabled?: boolean } | null)?.enabled === false) {
          continue;
        }
        const openDispute = await this.prisma.dispute.findFirst({
          where: {
            orderId: sub.orderId,
            status: { in: ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'] },
          },
        });
        if (openDispute) continue;
        await this.prisma.walletTransaction.update({
          where: { id: tx.id },
          data: { status: 'AVAILABLE', availableAt: now },
        });
      }
    }

    await this.audit.log({
      actorUserId: admin.id,
      action: 'platform_pricing.update',
      entityType: 'PlatformSetting',
      entityId: 'vendor_pricing',
      beforeState: current,
      afterState: nextValue,
    });

    return {
      ...nextValue,
      updatedAt: saved.updatedAt.toISOString(),
    };
  }

  async setExchangeRate(admin: AuthenticatedUser, dto: SetExchangeRateDto) {
    if (dto.fromCurrency === dto.toCurrency) {
      throw new BadRequestException('Les devises source et cible doivent être différentes');
    }
    if (!Number.isFinite(dto.rate) || dto.rate <= 0) {
      throw new BadRequestException('Le taux doit être un nombre positif');
    }

    const rate = await this.prisma.exchangeRate.create({
      data: {
        fromCurrency: dto.fromCurrency,
        toCurrency: dto.toCurrency,
        rate: dto.rate,
        setByAdminId: admin.id,
      },
    });

    await this.audit.log({
      actorUserId: admin.id,
      action: 'exchange_rate.set',
      entityType: 'ExchangeRate',
      entityId: rate.id,
      afterState: {
        fromCurrency: rate.fromCurrency,
        toCurrency: rate.toCurrency,
        rate: rate.rate,
      },
    });

    return rate;
  }

  getExchangeRateHistory(from: Currency, to: Currency) {
    return this.prisma.exchangeRate.findMany({
      where: { fromCurrency: from, toCurrency: to },
      orderBy: { effectiveFrom: 'desc' },
      take: 100,
    });
  }
}
