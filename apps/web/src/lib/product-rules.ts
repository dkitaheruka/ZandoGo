import type { Product } from './types';

export function isTransportOffer(product: Pick<Product, 'pricingUnit' | 'store'>): boolean {
  return Boolean(product.store?.isTransportAgency) || product.pricingUnit === 'KM';
}

export function isQuoteOnlyOffer(
  product: Pick<Product, 'basePriceUsd' | 'pricingUnit' | 'store'>,
): boolean {
  const price = Number(product.basePriceUsd);
  return (Number.isFinite(price) && price <= 0) || isTransportOffer(product);
}

export function shouldHideCartButton(
  product: Pick<Product, 'basePriceUsd' | 'pricingUnit' | 'store' | 'variants'>,
): boolean {
  const hasVariant = Boolean(product.variants?.[0]?.id);
  return isQuoteOnlyOffer(product) || !hasVariant;
}
