import { BadRequestException } from '@nestjs/common';

export const STORE_DELIVERY_CONFIG_PREFIX = 'store_delivery_config:';

export interface StoreDeliveryConfig {
  defaultAgentId: string | null;
  defaultAgentName: string | null;
  fixedFeeUsd: number | null;
  negotiableWithClient: boolean;
  updatedAt: string | null;
}

export interface PublicStoreDeliverySummary {
  hasDefaultAgent: boolean;
  fixedFeeUsd: number | null;
  negotiableWithClient: boolean;
}

export function getStoreDeliveryConfigKey(storeId: string): string {
  return `${STORE_DELIVERY_CONFIG_PREFIX}${storeId}`;
}

/**
 * Normalise une configuration JSON lue depuis `PlatformSetting`.
 * Aucune valeur monétaire n'est arrondie silencieusement.
 */
export function parseStoreDeliveryConfig(raw: unknown): StoreDeliveryConfig {
  if (!raw || typeof raw !== 'object') {
    return {
      defaultAgentId: null,
      defaultAgentName: null,
      fixedFeeUsd: null,
      negotiableWithClient: true,
      updatedAt: null,
    };
  }
  const obj = raw as Record<string, unknown>;
  const defaultAgentId =
    typeof obj.defaultAgentId === 'string' && obj.defaultAgentId.trim()
      ? obj.defaultAgentId.trim()
      : null;
  const defaultAgentName =
    typeof obj.defaultAgentName === 'string' && obj.defaultAgentName.trim()
      ? obj.defaultAgentName.trim()
      : null;

  let fixedFeeUsd: number | null = null;
  if (obj.fixedFeeUsd !== null && obj.fixedFeeUsd !== undefined && obj.fixedFeeUsd !== '') {
    const parsed = Number(obj.fixedFeeUsd);
    if (Number.isFinite(parsed) && parsed >= 0) {
      fixedFeeUsd = parsed;
    }
  }

  const negotiableWithClient =
    typeof obj.negotiableWithClient === 'boolean'
      ? obj.negotiableWithClient
      : fixedFeeUsd === null;

  const updatedAt = typeof obj.updatedAt === 'string' ? obj.updatedAt : null;

  return {
    defaultAgentId,
    defaultAgentName,
    fixedFeeUsd,
    negotiableWithClient,
    updatedAt,
  };
}

export function toPublicStoreDeliverySummary(
  config: StoreDeliveryConfig,
): PublicStoreDeliverySummary {
  return {
    hasDefaultAgent: Boolean(config.defaultAgentId),
    fixedFeeUsd: config.fixedFeeUsd,
    negotiableWithClient: config.negotiableWithClient,
  };
}

/**
 * Valide un montant USD fixe sans aucun arrondissement silencieux (max 2 décimales exactes).
 */
export function parseExactFixedDeliveryFee(input: unknown): number | null {
  if (input === null || input === undefined || input === '') return null;
  const raw = String(input).trim().replace(/\s+/g, '').replace(',', '.');
  if (!raw) return null;
  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new BadRequestException(
      'Le tarif fixe de livraison doit être un montant USD positif valide (ex : 3.50).',
    );
  }
  const dec = raw.split('.')[1];
  if (dec && dec.length > 2) {
    throw new BadRequestException(
      'Le tarif fixe de livraison accepte au maximum 2 décimales exactes (aucun arrondissement automatique).',
    );
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new BadRequestException('Le tarif fixe de livraison ne peut pas être négatif.');
  }
  return value;
}

/**
 * Somme exacte en centimes entiers pour éviter toute dérive flottante IEEE 754.
 */
export function sumExactUsdAmounts(values: number[]): number {
  const totalCents = values.reduce((acc, value) => acc + Math.round(value * 100), 0);
  return totalCents / 100;
}
