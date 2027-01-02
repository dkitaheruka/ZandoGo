import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { GoogleGenAI, Type } from '@google/genai';

function mockApiPlugin(): Plugin {
  let exchangeRate = 2850;
  const rateHistory = [
    { id: 'rate-2', rate: 2850, effectiveFrom: new Date().toISOString() },
    { id: 'rate-1', rate: 2800, effectiveFrom: '2026-02-15T08:00:00Z' },
  ];

  let platformPricing = {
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
    updatedAt: new Date().toISOString(),
  };

  function getServiceModuleFeeUsd(service: string): number {
    if (service === 'DIGITAL') return Number(platformPricing.serviceDigitalFeeUsd || 0);
    if (service === 'SERVICE') return Number(platformPricing.servicePrestationFeeUsd || 0);
    return Number(platformPricing.servicePhysicalFeeUsd || 0);
  }

  function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 6371;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos((lat1 * Math.PI) / 180) *
        Math.cos((lat2 * Math.PI) / 180) *
        Math.sin(dLng / 2) *
        Math.sin(dLng / 2);
    return Number((R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(1));
  }

  const SAME_CITY_DISPUTE_WINDOW_HOURS = 48;

  function normalizeCityName(raw?: string | null): string | null {
    if (!raw) return null;
    const withoutParens = raw.replace(/\([^)]*\)/g, ' ').trim();
    const baseSegment = withoutParens.split(/[,/|–—-]+/)[0]?.trim() || '';
    const ascii = baseSegment
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\b(rdc|congo|nord-kivu|sud-kivu|province|ville)\b/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!ascii) return null;
    if (ascii === 'karisimbi' || ascii === 'himbi' || ascii === 'les volcans' || ascii === 'ndosho') {
      return 'goma';
    }
    return ascii;
  }

  function areSameCity(cityA?: string | null, cityB?: string | null): boolean {
    const normA = normalizeCityName(cityA);
    const normB = normalizeCityName(cityB);
    return Boolean(normA && normB && normA === normB);
  }

  function evaluateOrderDisputeEligibility(ord: any) {
    if (!ord) {
      return {
        canOpenDispute: true,
        sameCity: false,
        customerCity: null,
        vendorCity: null,
        windowHours: SAME_CITY_DISPUTE_WINDOW_HOURS,
        deadlineAt: null,
        hoursRemaining: 0,
        reasonIfBlocked: null,
      };
    }

    const customerCity: string | null =
      ord.deliveryAddress?.ville ||
      ord.deliveryAddress?.commune ||
      (typeof ord.subOrders?.[0]?.destinationCity === 'string' &&
      !ord.subOrders[0].destinationCity.toLowerCase().includes('pdf')
        ? ord.subOrders[0].destinationCity
        : null) ||
      addresses[0]?.ville ||
      addresses[0]?.commune ||
      null;

    const vendorCities: string[] = (ord.subOrders || [])
      .map((so: any) => {
        const matchedStore = stores.find((s) => s.id === so.storeId);
        return matchedStore?.city || so.store?.city || 'Goma (Nord-Kivu)';
      })
      .filter(Boolean);

    const matchedVendorCity =
      vendorCities.find((vc) => areSameCity(customerCity, vc)) || vendorCities[0] || null;
    const sameCity = Boolean(
      customerCity && vendorCities.some((vc) => areSameCity(customerCity, vc)),
    );

    const refRaw = ord.deliveredAt || ord.paidAt || ord.createdAt;
    const refDate = refRaw ? new Date(refRaw) : null;
    const hasValidRef = Boolean(refDate && !Number.isNaN(refDate.getTime()));
    const deadlineDate =
      hasValidRef && refDate
        ? new Date(refDate.getTime() + SAME_CITY_DISPUTE_WINDOW_HOURS * 3600 * 1000)
        : null;
    const msRemaining = deadlineDate ? deadlineDate.getTime() - Date.now() : 0;
    const hoursRemaining = deadlineDate ? Math.max(0, Number((msRemaining / 3600000).toFixed(1))) : 0;
    const windowExpired = Boolean(sameCity && deadlineDate && msRemaining <= 0);

    if (windowExpired) {
      const cityLabel = (customerCity || matchedVendorCity || 'la même ville').trim();
      return {
        canOpenDispute: false,
        sameCity: true,
        customerCity,
        vendorCity: matchedVendorCity,
        windowHours: SAME_CITY_DISPUTE_WINDOW_HOURS,
        deadlineAt: deadlineDate?.toISOString() ?? null,
        hoursRemaining: 0,
        reasonIfBlocked: `Le délai de ${SAME_CITY_DISPUTE_WINDOW_HOURS}h pour déclarer un litige est expiré (client et vendeur situés dans la même ville : ${cityLabel}).`,
      };
    }

    return {
      canOpenDispute: true,
      sameCity,
      customerCity,
      vendorCity: matchedVendorCity,
      windowHours: SAME_CITY_DISPUTE_WINDOW_HOURS,
      deadlineAt: sameCity && deadlineDate ? deadlineDate.toISOString() : null,
      hoursRemaining: sameCity ? hoursRemaining : 0,
      reasonIfBlocked: null,
    };
  }

  function buildRealPdfBuffer(title: string, orderNumber: string, fileName: string): Buffer {
    const sanitize = (str: string) =>
      str
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[()\\]/g, ' ')
        .replace(/[^\x20-\x7E]/g, ' ');
    const safeTitle = sanitize(title).slice(0, 72);
    const safeOrder = sanitize(orderNumber);
    const safeFile = sanitize(fileName);
    const streamContent = [
      'BT',
      '/F1 18 Tf',
      '50 750 Td',
      '(ZANDOGO RDC - EDITION NUMERIQUE OFFICIELLE) Tj',
      '0 -32 Td',
      '/F1 13 Tf',
      `(${safeTitle}) Tj`,
      '0 -26 Td',
      '/F1 11 Tf',
      `(Commande certifiee : ${safeOrder} | Fichier : ${safeFile}) Tj`,
      '0 -22 Td',
      '(Paiement Airtel, M-Pesa, Orange, MTN ou Visa valide & envoi automatique ZandoGo Goma.) Tj',
      '0 -34 Td',
      '(SOMMAIRE EXECUTIF :) Tj',
      '0 -20 Td',
      '(1. Cadre juridique OHADA et immatriculation RCCM en RDC) Tj',
      '0 -18 Td',
      '(2. Gestion de tresorerie bi-monnaie USD / CDF et taux de change) Tj',
      '0 -18 Td',
      '(3. Fiscalite PME, DGI, TVA et obligations sociales CNSS / INPP) Tj',
      '0 -18 Td',
      '(4. Modeles de contrats commerciaux et logistique multi-provinces) Tj',
      'ET',
    ].join('\n');

    const objects = [
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
      `4 0 obj << /Length ${Buffer.byteLength(streamContent, 'utf8')} >> stream\n${streamContent}\nendstream endobj`,
      '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    ];

    let pdf = '%PDF-1.4\n';
    const offsets: number[] = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdf, 'utf8'));
      pdf += obj + '\n';
    }
    const xrefStart = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    return Buffer.from(pdf, 'utf8');
  }

  const categories = [
    { id: 'cat-1', name: 'Électronique & High-Tech' },
    { id: 'cat-2', name: 'Habits & Mode — Femme' },
    { id: 'cat-7', name: 'Habits & Mode — Homme' },
    { id: 'cat-3', name: 'Alimentation & Terroir Kivu' },
    { id: 'cat-4', name: 'Livres & Documents PDF' },
    { id: 'cat-5', name: 'Services & Télécoms' },
    { id: 'cat-6', name: 'Transport & Coursiers (au km)' },
  ];

  const deliveryOptions = [
    {
      id: 'del-opt-express',
      providerName: 'Nyiragongo Express Moto',
      code: 'EXPRESS_MOTO',
      name: 'Coursier Moto Express Goma (Tarif négociable + GPS)',
      estimatedTime: '30 à 90 minutes',
      feeUsd: 3.5,
      feeCdf: 9975,
      description: 'Livraison express à Goma (Himbi, Les Volcans, Katindo, Ndosho, Karisimbi). Partagez votre point Google Maps et négociez le tarif avec le livreur.',
      badgeText: 'Express Goma',
    },
    {
      id: 'del-opt-partner',
      providerName: 'KivuLog Fret Lac Kivu & RDC',
      code: 'PARTNER_LOGISTICS',
      name: 'Fret Interurbain Nord/Sud-Kivu & RDC',
      estimatedTime: '24 à 48 heures',
      feeUsd: 8.0,
      feeCdf: 22800,
      description: 'Liaison sécurisée Goma ↔ Bukavu ↔ Butembo ↔ Beni ↔ Sake ↔ Lubumbashi ↔ Kisangani ↔ Kinshasa.',
      badgeText: 'Kivu & National',
    },
    {
      id: 'del-opt-pickup',
      providerName: 'Hub ZandoGo Goma / Dépôt Vendeur',
      code: 'CLICK_AND_COLLECT',
      name: 'Retrait en Hub Goma ou Boutique (Click & Collect)',
      estimatedTime: 'Disponible dès aujourd’hui',
      feeUsd: 0,
      feeCdf: 0,
      description: 'Retrait sans frais au dépôt du vendeur à Goma (Centre / Himbi / Karisimbi) ou au point relais ZandoGo.',
      badgeText: 'Gratuit',
    },
  ];

  let products: any[] = [
    {
      id: 'prod-1',
      title: 'Pagne Super Wax Vlisco Original (6 yards)',
      description: 'Véritable wax hollandais de qualité premium, motifs vibrants disponibles à Goma (Nord-Kivu). 100% coton peigné.',
      productType: 'PHYSICAL',
      pricingUnit: 'UNIT',
      audience: 'WOMEN',
      basePriceUsd: 65,
      basePriceCdf: 185250,
      minOrderQty: 1,
      rating: 4.9,
      reviewCount: 24,
      priceTiers: [
        { minQty: 1, maxQty: 9, unitPriceUsd: 65, unitPriceCdf: 185250 },
        { minQty: 10, maxQty: 49, unitPriceUsd: 55, unitPriceCdf: 156750 },
        { minQty: 50, maxQty: null, unitPriceUsd: 48, unitPriceCdf: 136800 },
      ],
      status: 'PUBLISHED',
      stockQty: 27,
      lowStockThreshold: 5,
      images: [
        { id: 'img-1', url: '/src/assets/images/wax_vlisco_fabric_1794567971042.jpg', altText: 'Émeraude & Safran (Vue principale)' },
        { id: 'img-1b', url: '/src/assets/images/robe_wax_femme_1794575464194.jpg', altText: 'Bordeaux Wax · Rendu porté' },
        { id: 'img-1c', url: '/src/assets/images/fashion_jacket_kuba_1794397997636.jpg', altText: 'Indigo Nuit · Détail tissage' },
      ],
      variants: [
        { id: 'var-1', sku: 'WAX-VLI-01', name: 'Émeraude / Safran · 6 yards', attributes: { size: '6 yards', color: 'Émeraude & Safran', colorHex: '#26735B' }, priceOverride: 65, stockQty: 18 },
        { id: 'var-1b', sku: 'WAX-VLI-02', name: 'Bordeaux Royal · 6 yards', attributes: { size: '6 yards', color: 'Bordeaux Wax', colorHex: '#B84C43' }, priceOverride: 68, stockQty: 9 },
        { id: 'var-1c', sku: 'WAX-VLI-03', name: 'Indigo Nuit · 12 yards', attributes: { size: '12 yards', color: 'Indigo Nuit', colorHex: '#172320' }, priceOverride: 120, stockQty: 6 },
      ],
      store: { id: 'store-1', storeName: 'Boutique Virunga Wax', slug: 'virunga-wax', ownerId: 'usr-1', rating: 4.9, city: 'Goma (Himbi)', verifiedSupplier: true },
      category: categories[1],
    },
    {
      id: 'prod-2',
      title: 'Veste Tailleur Haute Couture Motif Kuba — Homme',
      description: 'Confection artisanale exclusive en lin et coton imprimé aux motifs royaux Kuba. Doublure satinée respirante, boutons en corne naturelle.',
      productType: 'PHYSICAL',
      pricingUnit: 'UNIT',
      audience: 'MEN',
      basePriceUsd: 85,
      basePriceCdf: 242250,
      minOrderQty: 1,
      rating: 4.8,
      reviewCount: 15,
      priceTiers: [
        { minQty: 1, maxQty: 4, unitPriceUsd: 85, unitPriceCdf: 242250 },
        { minQty: 5, maxQty: 19, unitPriceUsd: 75, unitPriceCdf: 213750 },
        { minQty: 20, maxQty: null, unitPriceUsd: 68, unitPriceCdf: 193800 },
      ],
      status: 'PUBLISHED',
      stockQty: 12,
      lowStockThreshold: 5,
      images: [
        { id: 'img-kuba', url: '/src/assets/images/fashion_jacket_kuba_1794397997636.jpg', altText: 'Coloris Nuit Kuba (Face)' },
        { id: 'img-kuba-2', url: '/src/assets/images/chemise_lin_homme_1794575463772.jpg', altText: 'Finition lin & col brodé' },
        { id: 'img-kuba-3', url: '/src/assets/images/wax_vlisco_fabric_1794567971042.jpg', altText: 'Coloris Safran & Terre · Détail motif' },
      ],
      variants: [
        { id: 'var-kuba-m', sku: 'JKT-KUBA-M-N', name: 'M · Nuit Kuba', attributes: { size: 'M', color: 'Nuit Kuba', colorHex: '#172320' }, priceOverride: 85, stockQty: 5 },
        { id: 'var-kuba-l', sku: 'JKT-KUBA-L-N', name: 'L · Nuit Kuba', attributes: { size: 'L', color: 'Nuit Kuba', colorHex: '#172320' }, priceOverride: 85, stockQty: 4 },
        { id: 'var-kuba-xl', sku: 'JKT-KUBA-XL-S', name: 'XL · Safran & Terre', attributes: { size: 'XL', color: 'Safran & Terre', colorHex: '#F2B84B' }, priceOverride: 88, stockQty: 3 },
      ],
      store: { id: 'store-1', storeName: 'Boutique Virunga Wax', slug: 'virunga-wax', ownerId: 'usr-1', rating: 4.9, city: 'Goma (Himbi)', verifiedSupplier: true },
      category: categories[2],
    },
    {
      id: 'prod-9',
      title: 'Robe Portefeuille Wax Contemporaine — Femme',
      description: 'Coupe cintrée élégante confectionnée à Goma avec véritable pagne Wax et finitions tailleur. Idéale bureau et cérémonies.',
      productType: 'PHYSICAL',
      pricingUnit: 'UNIT',
      audience: 'WOMEN',
      basePriceUsd: 54,
      basePriceCdf: 153900,
      minOrderQty: 1,
      rating: 4.9,
      reviewCount: 21,
      priceTiers: [
        { minQty: 1, maxQty: 4, unitPriceUsd: 54, unitPriceCdf: 153900 },
        { minQty: 5, maxQty: 14, unitPriceUsd: 47, unitPriceCdf: 133950 },
        { minQty: 15, maxQty: null, unitPriceUsd: 41, unitPriceCdf: 116850 },
      ],
      status: 'PUBLISHED',
      stockQty: 24,
      lowStockThreshold: 5,
      images: [
        { id: 'img-robe-wax', url: '/src/assets/images/robe_wax_femme_1794575464194.jpg', altText: 'Coloris Émeraude (Face)' },
        { id: 'img-robe-wax-2', url: '/src/assets/images/wax_vlisco_fabric_1794567971042.jpg', altText: 'Coloris Safran Soleil · Motif pagne' },
        { id: 'img-robe-wax-3', url: '/src/assets/images/fashion_jacket_kuba_1794397997636.jpg', altText: 'Coloris Rouge Terracotta · Finition tailleur' },
      ],
      variants: [
        { id: 'var-robe-s-em', sku: 'ROBE-S-EM', name: 'S · Émeraude', attributes: { size: 'S', color: 'Émeraude', colorHex: '#26735B' }, priceOverride: 54, stockQty: 6 },
        { id: 'var-robe-m-em', sku: 'ROBE-M-EM', name: 'M · Émeraude', attributes: { size: 'M', color: 'Émeraude', colorHex: '#26735B' }, priceOverride: 54, stockQty: 8 },
        { id: 'var-robe-l-saf', sku: 'ROBE-L-SAF', name: 'L · Safran Soleil', attributes: { size: 'L', color: 'Safran Soleil', colorHex: '#F2B84B' }, priceOverride: 54, stockQty: 6 },
        { id: 'var-robe-xl-wax', sku: 'ROBE-XL-WAX', name: 'XL · Rouge Terracotta', attributes: { size: 'XL', color: 'Rouge Terracotta', colorHex: '#B84C43' }, priceOverride: 56, stockQty: 4 },
      ],
      store: { id: 'store-1', storeName: 'Boutique Virunga Wax', slug: 'virunga-wax', ownerId: 'usr-1', rating: 4.9, city: 'Goma (Himbi)', verifiedSupplier: true },
      category: categories[1],
    },
    {
      id: 'prod-10',
      title: 'Chemise en Lin Col Mao Brodé — Homme',
      description: 'Chemise respirante 100% lin naturel avec broderie géométrique congolaise discrète au col et poignets.',
      productType: 'PHYSICAL',
      pricingUnit: 'UNIT',
      audience: 'MEN',
      basePriceUsd: 45,
      basePriceCdf: 128250,
      minOrderQty: 1,
      rating: 4.8,
      reviewCount: 16,
      priceTiers: [
        { minQty: 1, maxQty: 4, unitPriceUsd: 45, unitPriceCdf: 128250 },
        { minQty: 5, maxQty: 19, unitPriceUsd: 39, unitPriceCdf: 111150 },
        { minQty: 20, maxQty: null, unitPriceUsd: 34, unitPriceCdf: 96900 },
      ],
      status: 'PUBLISHED',
      stockQty: 22,
      lowStockThreshold: 5,
      images: [
        { id: 'img-chemise-lin', url: '/src/assets/images/chemise_lin_homme_1794575463772.jpg', altText: 'Coloris Ivoire Lin (Face)' },
        { id: 'img-chemise-lin-2', url: '/src/assets/images/fashion_jacket_kuba_1794397997636.jpg', altText: 'Coloris Noir Nuit · Coupe tailleur' },
        { id: 'img-chemise-lin-3', url: '/src/assets/images/wax_vlisco_fabric_1794567971042.jpg', altText: 'Coloris Vert Sève · Détail broderie' },
      ],
      variants: [
        { id: 'var-chem-m-ivoire', sku: 'CHM-M-IV', name: 'M · Ivoire Lin', attributes: { size: 'M', color: 'Ivoire Lin', colorHex: '#E8E2D5' }, priceOverride: 45, stockQty: 8 },
        { id: 'var-chem-l-ivoire', sku: 'CHM-L-IV', name: 'L · Ivoire Lin', attributes: { size: 'L', color: 'Ivoire Lin', colorHex: '#E8E2D5' }, priceOverride: 45, stockQty: 6 },
        { id: 'var-chem-xl-seve', sku: 'CHM-XL-SV', name: 'XL · Vert Sève', attributes: { size: 'XL', color: 'Vert Sève', colorHex: '#26735B' }, priceOverride: 45, stockQty: 5 },
        { id: 'var-chem-xxl-nuit', sku: 'CHM-XXL-NT', name: 'XXL · Noir Nuit', attributes: { size: 'XXL', color: 'Noir Nuit', colorHex: '#172320' }, priceOverride: 47, stockQty: 3 },
      ],
      store: { id: 'store-1', storeName: 'Boutique Virunga Wax', slug: 'virunga-wax', ownerId: 'usr-1', rating: 4.9, city: 'Goma (Himbi)', verifiedSupplier: true },
      category: categories[2],
    },
    {
      id: 'prod-3',
      title: 'Guide d’Investissement & Stratégie PME RDC (Livre PDF)',
      description: 'Livre numérique de 142 pages rédigé par des experts fiduciaires de Goma & RDC : fiscalité OHADA, grille salariale locale et modèles de contrats. Téléchargement direct après paiement.',
      productType: 'DIGITAL',
      pricingUnit: 'UNIT',
      audience: 'PRO',
      basePriceUsd: 29,
      basePriceCdf: 82650,
      rating: 5.0,
      reviewCount: 41,
      status: 'PUBLISHED',
      stockQty: 9999,
      digitalFileUrl: '/api/downloads/prod-3/ord-1002',
      digitalFileName: 'guide-strategie-pme-rdc-2026.pdf',
      digitalFileSize: '18.4 Mo',
      images: [
        { id: 'img-guide', url: '/src/assets/images/digital_business_guide_1794397996870.jpg', altText: 'Guide Digital Business RDC' },
      ],
      variants: [
        { id: 'var-guide-pdf', sku: 'DIGI-GUIDE-PDF', name: 'Édition Complète PDF + Modèles', attributes: { size: 'PDF 142 pages' }, priceOverride: 29, stockQty: 9999 },
      ],
      store: { id: 'store-digital', storeName: 'Kivu Business Insights', slug: 'kivu-insights', ownerId: 'usr-1', rating: 5.0, city: 'Goma (Centre)', verifiedSupplier: true },
      category: categories[4],
    },
    {
      id: 'prod-4',
      title: 'Abonnement Internet Fibre Pro 100 Mbps (30 Jours)',
      description: 'Connexion très haut débit illimitée avec routeur Wi-Fi 6 offert en prêt. Installation et configuration par technicien certifié sous 24h à Himbi, Les Volcans, Katindo ou Karisimbi (Goma).',
      productType: 'SERVICE',
      pricingUnit: 'FLAT',
      audience: 'PRO',
      basePriceUsd: 75,
      basePriceCdf: 213750,
      rating: 4.8,
      reviewCount: 19,
      status: 'PUBLISHED',
      stockQty: 50,
      serviceDuration: 'Forfait mensuel (30 jours)',
      fulfillmentDetails: 'Prise de contact téléphonique du technicien sous 2 heures après commande.',
      images: [
        { id: 'img-fiber', url: '/src/assets/images/internet_fiber_service_1794397997131.jpg', altText: 'Internet Fibre Pro Goma' },
      ],
      variants: [
        { id: 'var-fiber-100', sku: 'SRV-FIBER-100', name: 'Forfait 100 Mbps Illimité', attributes: { capacity: '100 Mbps' }, priceOverride: 75, stockQty: 50 },
      ],
      store: { id: 'store-telecom', storeName: 'GomaConnect Télécoms', slug: 'goma-connect', ownerId: 'usr-2', rating: 4.8, city: 'Goma (Katindo)', verifiedSupplier: true },
      category: categories[5],
    },
    {
      id: 'prod-5',
      title: 'Transport & Course Express Moto Dédiée (Tarif au km)',
      description: 'Prestation de transport urbain et livraison de colis à la demande dans le Grand Goma (Nord-Kivu). Tarif calculé au kilomètre réel via Google Maps avec suivi GPS du coursier.',
      productType: 'SERVICE',
      pricingUnit: 'KM',
      audience: 'PRO',
      basePriceUsd: 1.5,
      basePriceCdf: 4275,
      minOrderQty: 2,
      rating: 4.9,
      reviewCount: 52,
      priceTiers: [
        { minQty: 1, maxQty: 5, unitPriceUsd: 1.5, unitPriceCdf: 4275 },
        { minQty: 6, maxQty: 15, unitPriceUsd: 1.25, unitPriceCdf: 3562 },
        { minQty: 16, maxQty: null, unitPriceUsd: 1.0, unitPriceCdf: 2850 },
      ],
      status: 'PUBLISHED',
      stockQty: 99,
      serviceDuration: 'Facturation au km parcouru',
      fulfillmentDetails: 'Partagez votre position Google Maps après commande · Prise en charge sous 25 min.',
      images: [
        { id: 'img-courier', url: '/src/assets/images/express_courier_moto_1794397998233.jpg', altText: 'Coursier Moto Express au km' },
      ],
      variants: [
        { id: 'var-moto-course', sku: 'LOG-MOTO-KM', name: 'Moto Express (-15 kg) · par km', attributes: { capacity: 'Jusqu’à 15 kg' }, priceOverride: 1.5, stockQty: 99 },
        { id: 'var-van-course', sku: 'LOG-VAN-KM', name: 'Fourgonnette Urbaine (-350 kg) · par km', attributes: { capacity: 'Jusqu’à 350 kg' }, priceOverride: 2.8, stockQty: 20 },
      ],
      store: { id: 'store-logistics', storeName: 'Nyiragongo Express Logistique', slug: 'nyiragongo-express', ownerId: 'usr-1', rating: 4.9, city: 'Goma (Birere)', verifiedSupplier: true },
      category: categories[6],
    },
    {
      id: 'prod-6',
      title: 'Smartphone Tecno Camon 30 Premier 5G (512GB)',
      description: 'Triple capteur photo Sony 50MP, charge 70W ultra-rapide, écran AMOLED 120Hz. Garantie officielle Carlcare 13 mois.',
      productType: 'PHYSICAL',
      pricingUnit: 'UNIT',
      audience: 'UNISEX',
      basePriceUsd: 380,
      basePriceCdf: 1083000,
      minOrderQty: 1,
      rating: 4.7,
      reviewCount: 11,
      priceTiers: [
        { minQty: 1, maxQty: 4, unitPriceUsd: 380, unitPriceCdf: 1083000 },
        { minQty: 5, maxQty: 19, unitPriceUsd: 360, unitPriceCdf: 1026000 },
        { minQty: 20, maxQty: null, unitPriceUsd: 345, unitPriceCdf: 983250 },
      ],
      status: 'PUBLISHED',
      stockQty: 18,
      lowStockThreshold: 5,
      images: [
        { id: 'img-tecno', url: '/src/assets/images/smartphone_camon_pro_1794567971555.jpg', altText: 'Smartphone Camon 30 Premier 5G' },
      ],
      variants: [
        { id: 'var-tecno-blk', sku: 'TEC-CAM30-BLK', name: '512 Go · Noir Sidéral', attributes: { size: '512 Go', color: 'Noir Sidéral', colorHex: '#172320', capacity: '512 Go' }, priceOverride: 380, stockQty: 12 },
        { id: 'var-tecno-slv', sku: 'TEC-CAM30-SLV', name: '256 Go · Argent Alpes', attributes: { size: '256 Go', color: 'Argent Alpes', colorHex: '#CBD5E1', capacity: '256 Go' }, priceOverride: 345, stockQty: 6 },
      ],
      store: { id: 'store-2', storeName: 'Kivu Digital & Tech', slug: 'kivu-digital', ownerId: 'usr-1', rating: 4.7, city: 'Goma (Les Volcans)', verifiedSupplier: true },
      category: categories[0],
    },
    {
      id: 'prod-7',
      title: 'Café Arabica Pur du Sud-Kivu (Lot 5 kg Torréfié)',
      description: 'Grains 100% Arabica cultivés sur les hauts plateaux d’Idjwi et Kalehe. Torréfaction artisanale moyenne, emballage hermétique avec valve de fraîcheur.',
      productType: 'PHYSICAL',
      pricingUnit: 'UNIT',
      audience: 'UNISEX',
      basePriceUsd: 48,
      basePriceCdf: 136800,
      minOrderQty: 1,
      rating: 4.9,
      reviewCount: 33,
      priceTiers: [
        { minQty: 1, maxQty: 5, unitPriceUsd: 48, unitPriceCdf: 136800 },
        { minQty: 6, maxQty: 20, unitPriceUsd: 42, unitPriceCdf: 119700 },
        { minQty: 21, maxQty: null, unitPriceUsd: 37, unitPriceCdf: 105450 },
      ],
      status: 'PUBLISHED',
      stockQty: 32,
      lowStockThreshold: 5,
      images: [
        { id: 'img-kivu', url: '/src/assets/images/marketplace_parcel_default_1794567970796.jpg', altText: 'Café Arabica du Sud-Kivu' },
      ],
      variants: [
        { id: 'var-kivu-5kg', sku: 'KIVU-CAF-5KG', name: 'Sachet Pro 5 kg (Grains)', attributes: { size: '5 kg' }, priceOverride: 48, stockQty: 32 },
        { id: 'var-kivu-1kg', sku: 'KIVU-CAF-1KG', name: 'Sachet 1 kg (Moulu)', attributes: { size: '1 kg' }, priceOverride: 12, stockQty: 40 },
      ],
      store: { id: 'store-kivu', storeName: 'Coopérative Kivu Terroir', slug: 'kivu-terroir', ownerId: 'usr-3', rating: 4.9, city: 'Goma (Lac Vert)', verifiedSupplier: true },
      category: categories[3],
    },
    {
      id: 'prod-8',
      title: 'Pack 10 Clés USB 64GB Kingston Metal + Étui',
      description: 'Clés USB 3.2 en acier brossé haute résistance pour entreprises, écoles et revendeurs. Prix unitaire ou tarif de gros négociable.',
      productType: 'PHYSICAL',
      pricingUnit: 'UNIT',
      audience: 'PRO',
      basePriceUsd: 42,
      basePriceCdf: 119700,
      minOrderQty: 1,
      rating: 4.8,
      reviewCount: 18,
      priceTiers: [
        { minQty: 1, maxQty: 4, unitPriceUsd: 42, unitPriceCdf: 119700 },
        { minQty: 5, maxQty: 19, unitPriceUsd: 36, unitPriceCdf: 102600 },
        { minQty: 20, maxQty: null, unitPriceUsd: 32, unitPriceCdf: 91200 },
      ],
      status: 'PUBLISHED',
      stockQty: 45,
      lowStockThreshold: 5,
      images: [
        { id: 'img-usb', url: '/src/assets/images/usb_kingston_bundle_1794567970257.jpg', altText: 'Pack Clés USB 64GB Kingston Metal' },
      ],
      variants: [
        { id: 'var-usb-64', sku: 'USB-KNG-64-10', name: 'Pack 10 × 64 Go (Argent)', attributes: { size: '64 Go', color: 'Acier Argent', colorHex: '#94A3B8' }, priceOverride: 42, stockQty: 45 },
      ],
      store: { id: 'store-2', storeName: 'Kivu Digital & Tech', slug: 'kivu-digital', ownerId: 'usr-1', rating: 4.8, city: 'Goma (Les Volcans)', verifiedSupplier: true },
      category: categories[0],
    },
  ];

  const reviewsByProduct: Record<string, any[]> = {
    'prod-1': [
      {
        id: 'rev-1',
        productId: 'prod-1',
        authorName: 'Merveille Kasongo',
        city: 'Goma (Les Volcans)',
        rating: 5,
        comment: 'Authentique Super Wax Vlisco avec étiquette et toucher impeccable. Livré en 45 min à Himbi.',
        verifiedPurchase: true,
        createdAt: '2026-03-04T15:20:00Z',
      },
      {
        id: 'rev-2',
        productId: 'prod-1',
        authorName: 'Cédric Ilunga',
        city: 'Bukavu (Sud-Kivu)',
        rating: 5,
        comment: 'Tarif de gros négocié à $50/pièce pour notre boutique, colis arrivé intact via le Lac Kivu.',
        verifiedPurchase: true,
        createdAt: '2026-02-26T11:10:00Z',
      },
    ],
    'prod-2': [
      {
        id: 'rev-3',
        productId: 'prod-2',
        authorName: 'Jean-Paul Banza',
        city: 'Goma (Himbi)',
        rating: 5,
        comment: 'Finitions de couture dignes d’une grande maison. La coupe taille M est parfaite.',
        verifiedPurchase: true,
        createdAt: '2026-03-02T09:45:00Z',
      },
    ],
    'prod-3': [
      {
        id: 'rev-4',
        productId: 'prod-3',
        authorName: 'Fidèle Mulumba',
        city: 'Goma (Karisimbi)',
        rating: 5,
        comment: 'Les modèles Excel OHADA et contrats bilingues m’ont fait gagner des semaines de préparation.',
        verifiedPurchase: true,
        createdAt: '2026-03-05T18:00:00Z',
      },
    ],
  };

  let currentUser: any = {
    id: 'usr-1',
    fullName: 'David Kitenge',
    email: 'david.kitenge@example.cd',
    phone: '+243820001122',
    status: 'ACTIVE',
    preferredCurrency: 'USD',
    roles: [
      { role: 'CUSTOMER' },
      { role: 'VENDOR_OWNER', scopeId: 'store-1' },
      { role: 'DELIVERY_AGENT' },
      { role: 'ADMIN' },
      { role: 'SUPER_ADMIN' },
    ],
  };

  let cart: any = {
    id: 'cart-1',
    items: [
      {
        id: 'cart-item-1',
        quantity: 1,
        unitPriceSnapshot: 85,
        variant: {
          id: 'var-kuba-m',
          name: 'Taille M',
          product: {
            id: 'prod-2',
            title: 'Veste Tailleur Haute Couture Motif Kuba',
            productType: 'PHYSICAL',
            images: [
              { id: 'img-kuba', url: '/src/assets/images/fashion_jacket_kuba_1794397997636.jpg' },
            ],
          },
        },
      },
    ],
  };

  let addresses: any[] = [
    {
      id: 'addr-1',
      email: 'david.kitenge@example.cd',
      commune: 'Goma',
      quartier: 'Himbi',
      ville: 'Goma (Nord-Kivu)',
      referencePoint: 'Avenue du Tourisme, proche de l’Hôtel Ihusi & Lac Kivu',
      latitude: -1.6815,
      longitude: 29.2115,
      isDefault: true,
    },
    {
      id: 'addr-2',
      email: 'david.kitenge@example.cd',
      commune: 'Karisimbi',
      quartier: 'Ndosho',
      ville: 'Goma (Nord-Kivu)',
      referencePoint: 'Boulevard Kanyamuhanga / Rond-Point Terminus Ndosho',
      latitude: -1.646,
      longitude: 29.208,
      isDefault: false,
    },
  ];

  let orders: any[] = [
    {
      id: 'ord-1001',
      orderNumber: 'ZGO-2026-1001',
      status: 'OUT_FOR_DELIVERY',
      isPaid: true,
      paymentStatus: 'PAID',
      paymentGateway: 'MOBILE_MONEY',
      paymentOperator: 'MOBILE_MONEY_ORANGE',
      paymentRef: 'ZG-PAY-261001',
      escrowStatus: 'HELD',
      createdAt: new Date().toISOString(),
      total: 88.5,
      deliveryFee: 3.5,
      currency: 'USD',
      deliveryOption: deliveryOptions[0],
      deliveryAddress: addresses[0],
      hasDigitalItems: false,
      subOrders: [
        {
          id: 'sub-1',
          storeId: 'store-1',
          status: 'SHIPPED',
          buyerName: 'David Kitenge',
          destinationCity: 'Goma (Himbi)',
          store: { id: 'store-1', storeName: 'Boutique Virunga Wax', city: 'Goma (Nord-Kivu)' },
          items: [
            { id: 'item-1', quantity: 1, productTitle: 'Veste Tailleur Haute Couture Motif Kuba', unitPrice: 85, productType: 'PHYSICAL' },
          ],
        },
      ],
    },
    {
      id: 'ord-1002',
      orderNumber: 'ZGO-2026-1002',
      status: 'COMPLETED',
      isPaid: true,
      paymentStatus: 'PAID',
      escrowStatus: 'RELEASED_TO_VENDOR',
      createdAt: '2026-03-01T14:30:00Z',
      total: 29.0,
      deliveryFee: 0,
      currency: 'USD',
      deliveryOption: deliveryOptions[2],
      hasDigitalItems: true,
      digitalDownloads: [
        {
          productId: 'prod-3',
          title: 'Guide d’Investissement & Stratégie PME RDC (Livre PDF)',
          downloadUrl: '/api/downloads/prod-3/ord-1002?token=zg-auto-1002',
          fileName: 'guide-strategie-pme-rdc-2026.pdf',
          token: 'zg-auto-1002',
          autoDispatched: true,
          autoDispatchedAt: '2026-03-01T14:30:05Z',
        },
      ],
      paymentGateway: 'MOBILE_MONEY',
      paymentOperator: 'MOBILE_MONEY_AIRTEL',
      paymentRef: 'ZG-PAY-88421',
      noDeliveryNeeded: true,
      subOrders: [
        {
          id: 'sub-2',
          storeId: 'store-digital',
          status: 'DELIVERED',
          autoFulfilled: true,
          buyerName: 'David Kitenge',
          destinationCity: 'Envoi automatique du lien PDF',
          store: { id: 'store-digital', storeName: 'Kivu Business Insights', city: 'Goma (Nord-Kivu)' },
          items: [
            { id: 'item-2', quantity: 1, productTitle: 'Guide d’Investissement & Stratégie PME RDC', unitPrice: 29, productType: 'DIGITAL' },
          ],
        },
      ],
    },
    {
      id: 'ord-1003',
      orderNumber: 'ZGO-2026-1003',
      status: 'PENDING_PAYMENT',
      isPaid: false,
      paymentStatus: 'UNPAID',
      escrowStatus: undefined,
      createdAt: '2026-03-10T16:20:00Z',
      total: 203.0,
      deliveryFee: 8.0,
      currency: 'USD',
      deliveryOption: deliveryOptions[1],
      hasDigitalItems: false,
      subOrders: [
        {
          id: 'sub-3',
          storeId: 'store-1',
          status: 'PENDING',
          buyerName: 'David Kitenge',
          destinationCity: 'Bukavu (Sud-Kivu)',
          store: { id: 'store-1', storeName: 'Boutique Virunga Wax', city: 'Goma (Nord-Kivu)' },
          items: [
            { id: 'item-3', quantity: 3, productTitle: 'Pagne Super Wax Vlisco Original (6 yards)', unitPrice: 65, productType: 'PHYSICAL' },
          ],
        },
      ],
    },
    {
      id: 'ord-1004',
      orderNumber: 'ZGO-2026-1004',
      status: 'PENDING_PAYMENT',
      isPaid: false,
      paymentStatus: 'UNPAID',
      escrowStatus: undefined,
      deliveryNegotiationStatus: 'PENDING_DRIVER',
      createdAt: '2026-03-11T08:10:00Z',
      total: 383.5,
      deliveryFee: 3.5,
      currency: 'USD',
      deliveryOption: deliveryOptions[0],
      deliveryAddress: addresses[1],
      hasDigitalItems: false,
      subOrders: [
        {
          id: 'sub-4',
          storeId: 'store-2',
          status: 'PENDING',
          buyerName: 'David Kitenge',
          destinationCity: 'Goma (Karisimbi — Ndosho)',
          store: { id: 'store-2', storeName: 'Kivu Digital & Tech', city: 'Goma (Nord-Kivu)' },
          items: [
            { id: 'item-4', quantity: 1, productTitle: 'Smartphone Tecno Camon 30 Premier 5G (512GB)', unitPrice: 380, productType: 'PHYSICAL' },
          ],
        },
      ],
    },
    {
      id: 'ord-1005',
      orderNumber: 'ZGO-2026-1005',
      status: 'DELIVERED',
      isPaid: true,
      paymentStatus: 'PAID',
      paymentGateway: 'MOBILE_MONEY',
      paymentOperator: 'MOBILE_MONEY_MPESA',
      paymentRef: 'ZG-PAY-261005',
      escrowStatus: 'HELD',
      createdAt: new Date(Date.now() - 96 * 3600 * 1000).toISOString(),
      paidAt: new Date(Date.now() - 95 * 3600 * 1000).toISOString(),
      deliveredAt: new Date(Date.now() - 72 * 3600 * 1000).toISOString(),
      total: 57.5,
      deliveryFee: 3.5,
      currency: 'USD',
      deliveryOption: deliveryOptions[0],
      deliveryAddress: addresses[0],
      hasDigitalItems: false,
      subOrders: [
        {
          id: 'sub-5',
          storeId: 'store-1',
          status: 'DELIVERED',
          buyerName: 'David Kitenge',
          destinationCity: 'Goma (Himbi)',
          store: { id: 'store-1', storeName: 'Boutique Virunga Wax', city: 'Goma (Nord-Kivu)' },
          items: [
            { id: 'item-5', quantity: 1, productTitle: 'Robe Portefeuille Wax Contemporaine — Femme', unitPrice: 54, productType: 'PHYSICAL' },
          ],
        },
      ],
    },
    {
      id: 'ord-1006',
      orderNumber: 'ZGO-2026-1006',
      status: 'DELIVERED',
      isPaid: true,
      paymentStatus: 'PAID',
      paymentGateway: 'MOBILE_MONEY',
      paymentOperator: 'MOBILE_MONEY_AIRTEL',
      paymentRef: 'ZG-PAY-261006',
      escrowStatus: 'HELD',
      createdAt: new Date(Date.now() - 96 * 3600 * 1000).toISOString(),
      paidAt: new Date(Date.now() - 95 * 3600 * 1000).toISOString(),
      deliveredAt: new Date(Date.now() - 72 * 3600 * 1000).toISOString(),
      total: 128.0,
      deliveryFee: 8.0,
      currency: 'USD',
      deliveryOption: deliveryOptions[1],
      deliveryAddress: {
        id: 'addr-bkv-1',
        email: 'david.kitenge@example.cd',
        commune: 'Ibanda',
        quartier: 'Muhumba',
        ville: 'Bukavu (Sud-Kivu)',
        referencePoint: 'Avenue du Gouverneur, près de la Place de l’Indépendance',
        latitude: -2.5083,
        longitude: 28.8608,
      },
      hasDigitalItems: false,
      subOrders: [
        {
          id: 'sub-6',
          storeId: 'store-2',
          status: 'DELIVERED',
          buyerName: 'David Kitenge',
          destinationCity: 'Bukavu (Sud-Kivu)',
          store: { id: 'store-2', storeName: 'Kivu Digital & Tech', city: 'Goma (Nord-Kivu)' },
          items: [
            { id: 'item-6', quantity: 1, productTitle: 'Écouteurs Sans Fil ANC Pro & Powerbank', unitPrice: 120, productType: 'PHYSICAL' },
          ],
        },
      ],
    },
  ];

  let negotiations: any[] = [
    {
      id: 'neg-101',
      productId: 'prod-1',
      productTitle: 'Pagne Super Wax Vlisco Original (6 yards)',
      productImage: '/src/assets/images/wax_vlisco_fabric_1794567971042.jpg',
      storeId: 'store-1',
      storeName: 'Boutique Virunga Wax',
      buyerId: 'usr-1',
      buyerName: 'David Kitenge',
      requestedQty: 10,
      requestedPriceUsd: 48,
      agreedPriceUsd: 50,
      transportMode: 'Coursier Express Goma',
      requestedDeliveryFeeUsd: 3.0,
      agreedDeliveryFeeUsd: 3.5,
      destinationCity: 'Goma (Les Volcans)',
      currency: 'USD',
      status: 'ACCEPTED_BY_VENDOR',
      notes: 'Commande de 10 pièces avec livraison groupée au bureau à Goma.',
      createdAt: '2026-03-09T11:20:00Z',
      updatedAt: '2026-03-09T14:45:00Z',
    },
    {
      id: 'neg-102',
      productId: 'prod-6',
      productTitle: 'Smartphone Tecno Camon 30 Premier 5G (512GB)',
      productImage: '/src/assets/images/smartphone_camon_pro_1794567971555.jpg',
      storeId: 'store-2',
      storeName: 'Kivu Digital & Tech',
      buyerId: 'usr-1',
      buyerName: 'David Kitenge',
      requestedQty: 2,
      requestedPriceUsd: 340,
      agreedPriceUsd: null,
      transportMode: 'Bateau Express / Fret Lac Kivu (Goma → Bukavu)',
      requestedDeliveryFeeUsd: 10.0,
      agreedDeliveryFeeUsd: null,
      destinationCity: 'Bukavu (Sud-Kivu)',
      currency: 'USD',
      status: 'PENDING_VENDOR_REVIEW',
      notes: 'Envoi sécurisé depuis Goma vers Bukavu par agence partenaire.',
      createdAt: '2026-03-10T09:15:00Z',
      updatedAt: '2026-03-10T09:15:00Z',
    },
  ];

  let stores: any[] = [
    {
      id: 'store-1',
      ownerId: 'usr-1',
      storeName: 'Boutique Virunga Wax',
      slug: 'virunga-wax',
      city: 'Goma (Nord-Kivu)',
      storeType: 'RETAIL',
      enabledServices: ['PHYSICAL'],
      serviceFeesPaidUsd: { PHYSICAL: 15 },
      description: 'Maison de couture et grossiste de pagnes et tissus haut de gamme à Goma (Nord-Kivu).',
      status: 'ACTIVE',
      fulfillmentMode: 'PLATFORM_DELIVERY',
      commissionRate: 5,
      balanceUsd: 1840.5,
      totalOrders: 142,
      payoutBlocked: false,
      payoutBlockReason: null,
      isCertified: true,
      certificationStatus: 'ACTIVE',
      certificationFeeUsd: 15,
      certifiedUntil: '2026-12-31T23:59:59Z',
      hasMonthlyAd: true,
      monthlyAdPlan: 'PRO_CAROUSEL_59',
      monthlyAdFeeUsd: 59,
      monthlyAdUntil: '2026-12-15T23:59:59Z',
      createdAt: '2026-01-15T10:00:00Z',
    },
    {
      id: 'store-2',
      ownerId: 'usr-1',
      storeName: 'Kivu Digital & Tech',
      slug: 'kivu-digital',
      city: 'Goma (Nord-Kivu)',
      storeType: 'RETAIL',
      enabledServices: ['PHYSICAL', 'SERVICE'],
      serviceFeesPaidUsd: { PHYSICAL: 15, SERVICE: 20 },
      description: 'Importateur officiel smartphones, informatique et accessoires high-tech à Goma, Bukavu & Butembo.',
      status: 'ACTIVE',
      fulfillmentMode: 'PLATFORM_DELIVERY',
      commissionRate: 5,
      balanceUsd: 2640.0,
      totalOrders: 98,
      payoutBlocked: false,
      payoutBlockReason: null,
      isCertified: true,
      certificationStatus: 'ACTIVE',
      certificationFeeUsd: 15,
      certifiedUntil: '2026-12-31T23:59:59Z',
      hasMonthlyAd: true,
      monthlyAdPlan: 'PRO_CAROUSEL_59',
      monthlyAdFeeUsd: 59,
      monthlyAdUntil: '2026-12-20T23:59:59Z',
      createdAt: '2026-01-18T10:00:00Z',
    },
    {
      id: 'store-digital',
      ownerId: 'usr-1',
      storeName: 'Kivu Business Insights',
      slug: 'kivu-insights',
      city: 'Goma (Nord-Kivu)',
      storeType: 'DIGITAL',
      enabledServices: ['DIGITAL'],
      serviceFeesPaidUsd: { DIGITAL: 10 },
      description: 'Vente d’études sectorielles, templates contractuels et e-books pour entrepreneurs à Goma & RDC.',
      status: 'ACTIVE',
      fulfillmentMode: 'DIRECT_DOWNLOAD',
      commissionRate: 5,
      balanceUsd: 870.0,
      totalOrders: 65,
      payoutBlocked: false,
      payoutBlockReason: null,
      isCertified: true,
      certificationStatus: 'ACTIVE',
      certificationFeeUsd: 15,
      certifiedUntil: '2026-12-31T23:59:59Z',
      hasMonthlyAd: false,
      monthlyAdPlan: 'NONE',
      monthlyAdFeeUsd: 0,
      monthlyAdUntil: null,
      createdAt: '2026-02-10T11:00:00Z',
    },
    {
      id: 'store-telecom',
      ownerId: 'usr-2',
      storeName: 'GomaConnect Télécoms',
      slug: 'goma-connect',
      city: 'Goma (Nord-Kivu)',
      storeType: 'SERVICES',
      enabledServices: ['SERVICE'],
      serviceFeesPaidUsd: { SERVICE: 20 },
      description: 'Opérateur télécom agréé à Goma : forfaits data, fibre optique professionnelle et assistance réseau.',
      status: 'ACTIVE',
      fulfillmentMode: 'SERVICE_APPOINTMENT',
      commissionRate: 5,
      balanceUsd: 3250.0,
      totalOrders: 89,
      payoutBlocked: false,
      payoutBlockReason: null,
      isCertified: false,
      certificationStatus: 'NONE',
      certificationFeeUsd: 0,
      certifiedUntil: null,
      hasMonthlyAd: false,
      monthlyAdPlan: 'NONE',
      monthlyAdFeeUsd: 0,
      monthlyAdUntil: null,
      createdAt: '2026-01-20T09:00:00Z',
    },
    {
      id: 'store-logistics',
      ownerId: 'usr-1',
      storeName: 'Nyiragongo Express Logistique',
      slug: 'nyiragongo-express',
      city: 'Goma (Nord-Kivu)',
      storeType: 'LOGISTICS',
      isTransportAgency: true,
      transportDestinations: [
        { id: 'td-1', originCity: 'Goma', destinationCity: 'Bukavu', basePriceUsd: 10, pricePerKmUsd: 0.45, estimatedDelay: '3h (Bateau / Route)', vehicleMode: 'Bateau Express / Fourgon' },
        { id: 'td-2', originCity: 'Goma', destinationCity: 'Butembo & Beni', basePriceUsd: 14, pricePerKmUsd: 0.40, estimatedDelay: '18 à 24h', vehicleMode: 'Bus & Cargo Nord-Kivu' },
        { id: 'td-3', originCity: 'Goma', destinationCity: 'Kinshasa', basePriceUsd: 25, pricePerKmUsd: 0.65, estimatedDelay: '24 à 48h (Cargo aérien)', vehicleMode: 'Fret Aérien Express' },
        { id: 'td-4', originCity: 'Goma', destinationCity: 'Lubumbashi', basePriceUsd: 22, pricePerKmUsd: 0.55, estimatedDelay: '48h', vehicleMode: 'Fret Aérien / Routier' },
        { id: 'td-5', originCity: 'Goma', destinationCity: 'Gisenyi / Kigali', basePriceUsd: 9, pricePerKmUsd: 0.35, estimatedDelay: '4h', vehicleMode: 'Navette Transfrontalière' },
      ],
      enabledServices: ['SERVICE'],
      serviceFeesPaidUsd: { SERVICE: 20 },
      description: 'Agence de transport RDC & environs : fret Goma, Bukavu, Butembo, Beni, Kinshasa, Lubumbashi, Kigali et courses urbaines.',
      status: 'ACTIVE',
      fulfillmentMode: 'LOGISTICS_PROVIDER',
      commissionRate: 5,
      balanceUsd: 2180.0,
      totalOrders: 310,
      payoutBlocked: false,
      payoutBlockReason: null,
      immediateWithdrawalEnabled: false,
      isCertified: true,
      certificationStatus: 'ACTIVE',
      certificationFeeUsd: 15,
      certifiedUntil: '2026-12-31T23:59:59Z',
      hasMonthlyAd: true,
      monthlyAdPlan: 'PRO_CAROUSEL_59',
      monthlyAdFeeUsd: 59,
      monthlyAdUntil: '2026-12-18T23:59:59Z',
      createdAt: '2026-01-05T08:00:00Z',
    },
    {
      id: 'store-kivu',
      ownerId: 'usr-3',
      storeName: 'Coopérative Kivu Terroir',
      slug: 'kivu-terroir',
      city: 'Goma (Nord-Kivu)',
      storeType: 'RETAIL',
      enabledServices: ['PHYSICAL'],
      serviceFeesPaidUsd: { PHYSICAL: 15 },
      description: 'Producteurs de café Arabica et produits agroalimentaires du Nord et Sud-Kivu basés à Goma.',
      status: 'ACTIVE',
      fulfillmentMode: 'PLATFORM_DELIVERY',
      commissionRate: 5,
      balanceUsd: 920.0,
      totalOrders: 41,
      payoutBlocked: false,
      payoutBlockReason: null,
      immediateWithdrawalEnabled: false,
      isCertified: false,
      certificationStatus: 'NONE',
      certificationFeeUsd: 0,
      certifiedUntil: null,
      hasMonthlyAd: false,
      monthlyAdPlan: 'NONE',
      monthlyAdFeeUsd: 0,
      monthlyAdUntil: null,
      createdAt: '2026-02-12T08:00:00Z',
    },
  ];

  function enrichProduct(p: any) {
    const matchedStore = stores.find((s) => s.id === p.store?.id);
    const nowMs = Date.now();
    const adNotExpired =
      !matchedStore?.monthlyAdUntil || new Date(matchedStore.monthlyAdUntil).getTime() > nowMs;
    const hasMonthlyAd = Boolean(matchedStore?.hasMonthlyAd && matchedStore?.status === 'ACTIVE' && adNotExpired);
    const certNotExpired =
      !matchedStore?.certifiedUntil || new Date(matchedStore.certifiedUntil).getTime() > nowMs;
    const isCertified = Boolean(matchedStore?.isCertified && certNotExpired);
    return {
      ...p,
      isSponsored: hasMonthlyAd,
      monthlyAdPlan: hasMonthlyAd ? matchedStore?.monthlyAdPlan || 'PRO_CAROUSEL_59' : 'NONE',
      adExpiresAt: matchedStore?.monthlyAdUntil || null,
      store: {
        ...p.store,
        city: matchedStore?.city || p.store?.city || 'Goma (Nord-Kivu)',
        isCertified,
        verifiedSupplier: isCertified,
        hasMonthlyAd,
        isTransportAgency: Boolean(matchedStore?.isTransportAgency || matchedStore?.storeType === 'LOGISTICS'),
        transportDestinations: matchedStore?.transportDestinations || [],
      },
    };
  }

  let disputes: any[] = [
    {
      id: 'disp-1',
      orderId: 'ord-0988',
      orderNumber: 'ZGO-2026-0988',
      buyerName: 'Marc Mwamba',
      storeId: 'store-2',
      storeName: 'Kivu Digital & Tech',
      amountUsd: 380,
      status: 'OPEN',
      severity: 'HIGH',
      payoutFrozen: false,
      reasonCategory: 'PRODUCT_NOT_RECEIVED',
      reason: 'Retard de livraison supérieur à 48h sur smartphone vers Bukavu — demande de blocage des retraits vendeur.',
      description: 'Retard de livraison supérieur à 48h sur smartphone vers Bukavu — demande de blocage des retraits vendeur.',
      escrowAmount: 380,
      createdAt: '2026-03-08T10:00:00Z',
    },
  ];

  let notifications: any[] = [
    {
      id: 'notif-1',
      title: 'Bienvenue sur ZandoGo Goma !',
      body: 'Votre devis négocié avec Boutique Virunga Wax ($50.00/unité) a été accepté.',
      isRead: false,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'notif-2',
      title: 'Colis ZGO-2026-1001 en transit',
      body: 'Le coursier Patrick Muhindo est en route vers Himbi (Goma) avec votre commande.',
      isRead: false,
      createdAt: new Date(Date.now() - 1800000).toISOString(),
    },
  ];

  let agentProfile: any = {
    id: 'agent-1',
    status: 'AVAILABLE',
    vehicleType: 'MOTO',
    currentLat: -1.6741,
    currentLng: 29.2285,
  };

  const uploadedLocalFiles = new Map<
    string,
    { buffer: Buffer; contentType: string; fileName: string }
  >();

  let pendingAgents: any[] = [
    {
      id: 'agent-pending-1',
      vehicleType: 'MOTO_YAMAHA',
      user: {
        id: 'usr-moto-2',
        fullName: 'Grace Kavira',
        email: 'grace.kavira@example.cd',
        phone: '+243819882233',
        kycDocuments: [
          {
            id: 'k-1',
            type: 'DRIVER_LICENSE',
            status: 'APPROVED',
            createdAt: '2026-03-10T14:20:00Z',
          },
        ],
      },
    },
    {
      id: 'agent-pending-2',
      vehicleType: 'TRICYCLE_BAJAJ',
      user: {
        id: 'usr-moto-3',
        fullName: 'Espoir Kambale',
        email: 'espoir.kambale@example.cd',
        phone: '+243997114455',
        kycDocuments: [
          {
            id: 'k-2',
            type: 'DRIVER_LICENSE',
            status: 'PENDING',
            createdAt: '2026-03-12T08:15:00Z',
          },
        ],
      },
    },
  ];

  let myKycDocuments: any[] = [
    { id: 'kyc-1', type: 'ID_CARD', status: 'APPROVED', createdAt: '2026-01-10T10:00:00Z' },
  ];

  let pendingKycDocuments: any[] = [
    {
      id: 'kyc-pending-1',
      type: 'VENDOR_LICENSE',
      status: 'PENDING',
      createdAt: '2026-03-11T09:30:00Z',
      user: {
        id: 'usr-vendor-new',
        fullName: 'Coopérative Kivu Terroir (Sarah Mukwege)',
        email: 'sarah@kivuterroir.cd',
        phone: '+243991234567',
      },
    },
    {
      id: 'k-2',
      type: 'DRIVER_LICENSE',
      status: 'PENDING',
      createdAt: '2026-03-12T08:15:00Z',
      user: {
        id: 'usr-moto-3',
        fullName: 'Espoir Kambale',
        email: 'espoir.kambale@example.cd',
        phone: '+243997114455',
      },
    },
  ];

  let deliveryJobs: any[] = [
    {
      id: 'del-1',
      status: 'IN_TRANSIT',
      estimatedFee: 3.5,
      negotiatedFeeUsd: 3.5,
      feeNegotiationStatus: 'AGREED',
      distanceKm: 3.2,
      pickupLat: -1.6741,
      pickupLng: 29.2285,
      dropoffLat: -1.6815,
      dropoffLng: 29.2115,
      clientGoogleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=-1.6815,29.2115',
      otpCode: '4829',
      agent: {
        id: 'agent-1',
        vehicleType: 'Moto Express Yamaha',
        user: { fullName: 'Patrick Muhindo', phone: '+243 81 988 22 33' },
      },
      trackingPings: [
        { lat: -1.6741, lng: 29.2285, recordedAt: new Date(Date.now() - 900000).toISOString() },
        { lat: -1.6778, lng: 29.2195, recordedAt: new Date(Date.now() - 300000).toISOString() },
      ],
      subOrder: {
        store: { storeName: 'Boutique Virunga Wax', city: 'Goma (Les Volcans)' },
        order: {
          id: 'ord-1001',
          orderNumber: 'ZGO-2026-1001',
          total: 88.5,
          currency: 'USD',
          deliveryAddress: addresses[0],
          paymentTransactions: [{ methodCode: 'MOBILE_MONEY_ORANGE', status: 'SUCCESS' }],
        },
      },
    },
    {
      id: 'del-2',
      status: 'ASSIGNED',
      estimatedFee: 3.5,
      negotiatedFeeUsd: 3.0,
      feeNegotiationStatus: 'PENDING_DRIVER',
      distanceKm: 4.9,
      pickupLat: -1.6741,
      pickupLng: 29.2285,
      dropoffLat: -1.646,
      dropoffLng: 29.208,
      clientGoogleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=-1.6460,29.2080',
      otpCode: '7194',
      agent: {
        id: 'agent-1',
        vehicleType: 'Moto Express Yamaha',
        user: { fullName: 'Patrick Muhindo', phone: '+243 81 988 22 33' },
      },
      trackingPings: [
        { lat: -1.6741, lng: 29.2285, recordedAt: new Date(Date.now() - 400000).toISOString() },
      ],
      subOrder: {
        store: { storeName: 'Kivu Digital & Tech', city: 'Goma (Centre)' },
        order: {
          id: 'ord-1004',
          orderNumber: 'ZGO-2026-1004',
          total: 383.5,
          currency: 'USD',
          deliveryAddress: addresses[1],
          paymentTransactions: [{ methodCode: 'MOBILE_MONEY_MPESA', status: 'PENDING' }],
        },
      },
    },
  ];

  let conversations: any[] = [
    {
      id: 'conv-4',
      type: 'CUSTOMER_DELIVERY',
      otherUserId: 'usr-driver-1',
      orderId: 'ord-1004',
      orderNumber: 'ZGO-2026-1004',
      storeId: 'store-logistics',
      storeName: 'Patrick Muhindo · Coursier Moto (Avant paiement)',
      city: 'Goma (Karisimbi — Ndosho)',
      productId: 'prod-6',
      productTitle: 'Livraison Commande ZGO-2026-1004 (Avant paiement)',
      productImage: '/src/assets/images/express_courier_moto_1794397998233.jpg',
      productPriceUsd: 3.5,
      distanceKm: 4.9,
      clientLocation: {
        lat: -1.646,
        lng: 29.208,
        label: 'Karisimbi · Ndosho (Goma)',
        googleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=-1.6460,29.2080',
        distanceKm: 4.9,
      },
      deliveryNegotiation: {
        orderId: 'ord-1004',
        originalFeeUsd: 3.5,
        proposedFeeUsd: 3.0,
        agreedFeeUsd: null,
        status: 'PENDING_DRIVER',
        proposedBy: 'CUSTOMER',
        distanceKm: 4.9,
      },
      messages: [
        {
          id: 'm-40',
          conversationId: 'conv-4',
          senderId: 'usr-driver-1',
          content:
            'Bonjour M. Kitenge ! Avant de régler votre commande ZGO-2026-1004 à Goma, partagez votre point Google Maps exact afin que nous fixions un tarif de course juste.',
          createdAt: new Date(Date.now() - 1200000).toISOString(),
        },
        {
          id: 'm-41',
          conversationId: 'conv-4',
          senderId: 'usr-1',
          content: 'Voici ma position Google Maps à Ndosho (Karisimbi · Goma). Je propose $3.00 pour la course.',
          location: {
            lat: -1.646,
            lng: 29.208,
            label: 'Karisimbi · Ndosho (4.9 km)',
            googleMapsUrl: 'https://www.google.com/maps/search/?api=1&query=-1.6460,29.2080',
            distanceKm: 4.9,
          },
          deliveryProposal: {
            feeUsd: 3.0,
            originalFeeUsd: 3.5,
            distanceKm: 4.9,
            status: 'PROPOSED',
            proposedBy: 'CUSTOMER',
            orderId: 'ord-1004',
          },
          createdAt: new Date(Date.now() - 800000).toISOString(),
        },
      ],
    },
    {
      id: 'conv-1',
      type: 'CUSTOMER_VENDOR',
      otherUserId: 'usr-vendor-1',
      storeId: 'store-1',
      storeName: 'Boutique Virunga Wax',
      city: 'Goma (Les Volcans)',
      productId: 'prod-1',
      productTitle: 'Pagne Super Wax Vlisco Original (6 yards)',
      productImage: '/src/assets/images/wax_vlisco_fabric_1794567971042.jpg',
      productPriceUsd: 65,
      negotiationId: 'neg-101',
      messages: [
        {
          id: 'm-1',
          conversationId: 'conv-1',
          senderId: 'usr-vendor-1',
          content:
            'Bonjour ! Nous avons bien reçu votre proposition de négociation de prix pour le lot de 10 pagnes Super Wax Vlisco.',
          createdAt: new Date(Date.now() - 3600000).toISOString(),
        },
        {
          id: 'm-2',
          conversationId: 'conv-1',
          senderId: 'usr-vendor-1',
          content:
            'Nous pouvons vous accorder un prix spécial de $50.00 par pièce (au lieu de $65.00) avec coursier express à $3.50 vers Himbi / Les Volcans (Goma). Le devis est prêt !',
          createdAt: new Date(Date.now() - 1800000).toISOString(),
        },
      ],
    },
    {
      id: 'conv-2',
      type: 'CUSTOMER_VENDOR',
      otherUserId: 'usr-vendor-2',
      storeId: 'store-2',
      storeName: 'Kivu Digital & Tech',
      city: 'Bukavu',
      productId: 'prod-6',
      productTitle: 'Smartphone Tecno Camon 30 Premier 5G (512GB)',
      productImage: '/src/assets/images/smartphone_camon_pro_1794567971555.jpg',
      productPriceUsd: 380,
      negotiationId: 'neg-102',
      messages: [
        {
          id: 'm-3',
          conversationId: 'conv-2',
          senderId: 'usr-vendor-2',
          content:
            'Bonjour M. Kitenge, votre demande pour 2 Tecno Camon 30 depuis Goma vers Bukavu est en cours d’étude. L’expédition sécurisée par bateau / agence coûte $10.',
          createdAt: new Date(Date.now() - 7200000).toISOString(),
        },
      ],
    },
    {
      id: 'conv-3',
      type: 'CUSTOMER_DELIVERY',
      otherUserId: 'usr-driver-1',
      orderId: 'ord-1001',
      orderNumber: 'ZGO-2026-1001',
      storeId: 'store-logistics',
      storeName: 'Patrick Muhindo · Nyiragongo Express Moto',
      city: 'Goma (Nord-Kivu)',
      productId: 'prod-2',
      productTitle: 'Livraison Commande ZGO-2026-1001',
      productImage: '/src/assets/images/express_courier_moto_1794397998233.jpg',
      productPriceUsd: 3.5,
      distanceKm: 3.2,
      messages: [
        {
          id: 'm-4',
          conversationId: 'conv-3',
          senderId: 'usr-driver-1',
          content:
            'Bonjour ! J’ai récupéré votre veste Motif Kuba chez Boutique Virunga Wax. Je suis sur le Boulevard Kanyamuhanga (Goma), arrivée estimée dans 10 minutes.',
          createdAt: new Date(Date.now() - 600000).toISOString(),
        },
      ],
    },
  ];

  const payouts: any[] = [
    {
      id: 'pay-out-1',
      walletId: 'wallet-store-1',
      storeId: 'store-1',
      storeName: 'Boutique Virunga Wax',
      ownerName: 'David Kitenge',
      ownerEmail: 'david.kitenge@example.cd',
      amountUsd: 420.0,
      currency: 'USD',
      method: 'M-Pesa Vodacom (+243 820 001 122)',
      destination: '+243820001122',
      status: 'PAID',
      processedAt: '2026-03-03T10:30:00Z',
      createdAt: '2026-03-03T10:15:00Z',
    },
    {
      id: 'pay-out-2',
      walletId: 'wallet-store-1',
      storeId: 'store-1',
      storeName: 'Boutique Virunga Wax',
      ownerName: 'David Kitenge',
      ownerEmail: 'david.kitenge@example.cd',
      amountUsd: 85.0,
      currency: 'USD',
      method: 'Airtel Money',
      destination: '+243990112233',
      status: 'REQUESTED',
      createdAt: new Date(Date.now() - 3600 * 1000).toISOString(),
    },
  ];

  const storeStaffMap: Record<string, any[]> = {
    'store-1': [
      {
        userId: 'usr-staff-1',
        fullName: 'Chantal Kavira',
        email: 'chantal.kavira@zandogo.cd',
        phone: '+243810223344',
        role: 'VENDOR_STAFF',
        status: 'ACTIVE',
        createdAt: '2026-03-10T09:00:00Z',
      },
    ],
  };

  const adCampaigns: any[] = [
    {
      id: 'ad-1',
      advertiserId: 'usr-1',
      productId: 'prod-1',
      type: 'SPONSORED_PRODUCT',
      costModel: 'CPC',
      budgetAmount: 25,
      currency: 'USD',
      startAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
      endAt: new Date(Date.now() + 5 * 86400_000).toISOString(),
      status: 'ACTIVE',
      impressions: 1240,
      clicks: 68,
      createdAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
    },
  ];

  const smsOptOuts = new Set<string>();
  const smsCallbackLogs: any[] = [];
  const smsInboxMessages: any[] = [
    {
      id: 'sms-in-1',
      phoneNumber: '+243810998877',
      text: 'Bonjour ZandoGo, mon colis CMD-2026-001 est bien arrivé à Himbi.',
      createdAt: new Date(Date.now() - 7200_000).toISOString(),
    },
  ];

  // --- REAL SERVER-SIDE IN-MEMORY PRESENCE TRACKER (LOCAL MODE) ---
  const PRESENCE_TTL_MS = 65_000;
  const RECENT_OFFLINE_TTL_MS = 15 * 60_000;
  const presenceUsers = new Map<
    string,
    {
      userId: string;
      fullName: string;
      email: string | null;
      roles: string[];
      primaryRole: string;
      visitorIds: Set<string>;
      currentPath: string;
      channel: 'HTTP';
      connectedSince: string;
      lastSeenAt: number;
    }
  >();
  const presenceVisitors = new Map<
    string,
    {
      visitorId: string;
      currentPath: string;
      userAgentSummary: string;
      startedAt: string;
      lastSeenAt: number;
      pageViews: number;
    }
  >();
  const presenceLastSeen = new Map<string, number>();
  const presenceRecentlyOffline = new Map<
    string,
    { userId: string; fullName: string; primaryRole: string; lastSeenAt: number }
  >();

  const resolveMockPrimaryRole = (roles: string[]): string => {
    if (roles.includes('SUPER_ADMIN')) return 'SUPER_ADMIN';
    if (roles.includes('ADMIN')) return 'ADMIN';
    if (roles.includes('DELIVERY_AGENT')) return 'DELIVERY_AGENT';
    if (roles.includes('VENDOR_OWNER')) return 'VENDOR_OWNER';
    if (roles.includes('VENDOR_STAFF')) return 'VENDOR_STAFF';
    return roles[0] || 'CUSTOMER';
  };

  const sanitizeMockPath = (raw?: string): string => {
    if (!raw || typeof raw !== 'string') return '/';
    const cleaned = raw.trim().slice(0, 200);
    return cleaned.startsWith('/') ? cleaned : '/';
  };

  const summarizeMockUa = (ua?: string): string => {
    if (!ua) return 'Navigateur Web';
    const isMobile = /Mobile|Android|iPhone|iPad/i.test(ua);
    const browser = ua.includes('Edg/')
      ? 'Edge'
      : ua.includes('Chrome/')
        ? 'Chrome'
        : ua.includes('Firefox/')
          ? 'Firefox'
          : ua.includes('Safari/')
            ? 'Safari'
            : 'Navigateur';
    const os = ua.includes('Android')
      ? 'Android'
      : ua.includes('iPhone') || ua.includes('iPad')
        ? 'iOS'
        : ua.includes('Linux')
          ? 'Linux'
          : ua.includes('Windows')
            ? 'Windows'
            : ua.includes('Mac OS')
              ? 'macOS'
              : 'Web';
    return `${browser} · ${os}${isMobile ? ' (Mobile)' : ''}`;
  };

  const prunePresence = () => {
    const now = Date.now();
    for (const [userId, session] of presenceUsers.entries()) {
      if (now - session.lastSeenAt > PRESENCE_TTL_MS) {
        presenceUsers.delete(userId);
        presenceLastSeen.set(userId, session.lastSeenAt);
        presenceRecentlyOffline.set(userId, {
          userId,
          fullName: session.fullName,
          primaryRole: session.primaryRole,
          lastSeenAt: session.lastSeenAt,
        });
      }
    }
    for (const [visitorId, v] of presenceVisitors.entries()) {
      if (now - v.lastSeenAt > PRESENCE_TTL_MS) {
        presenceVisitors.delete(visitorId);
      }
    }
    for (const [userId, rec] of presenceRecentlyOffline.entries()) {
      if (now - rec.lastSeenAt > RECENT_OFFLINE_TTL_MS) {
        presenceRecentlyOffline.delete(userId);
      }
    }
  };

  const getMockUserPresence = (userId: string) => {
    prunePresence();
    const active = presenceUsers.get(userId);
    if (active) {
      return { isOnline: true, lastSeenAt: new Date(active.lastSeenAt).toISOString() };
    }
    const last = presenceLastSeen.get(userId);
    return {
      isOnline: false,
      lastSeenAt: last ? new Date(last).toISOString() : null,
    };
  };

  const getMockAdminPresenceSnapshot = () => {
    prunePresence();
    const connectedUsers = Array.from(presenceUsers.values())
      .map((u) => ({
        userId: u.userId,
        fullName: u.fullName,
        email: u.email,
        roles: u.roles,
        primaryRole: u.primaryRole,
        currentPath: u.currentPath,
        channel: u.channel,
        connectedSince: u.connectedSince,
        lastSeenAt: new Date(u.lastSeenAt).toISOString(),
      }))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));

    const visitors = Array.from(presenceVisitors.values())
      .map((v) => ({
        visitorId: v.visitorId,
        currentPath: v.currentPath,
        userAgentSummary: v.userAgentSummary,
        startedAt: v.startedAt,
        lastSeenAt: new Date(v.lastSeenAt).toISOString(),
        pageViews: v.pageViews,
      }))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));

    const recentlyOffline = Array.from(presenceRecentlyOffline.values())
      .filter((r) => !presenceUsers.has(r.userId))
      .map((r) => ({
        userId: r.userId,
        fullName: r.fullName,
        primaryRole: r.primaryRole,
        lastSeenAt: new Date(r.lastSeenAt).toISOString(),
      }))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));

    return {
      generatedAt: new Date().toISOString(),
      summary: {
        totalActive: connectedUsers.length + visitors.length,
        authenticatedCount: connectedUsers.length,
        visitorsCount: visitors.length,
        vendorsOnlineCount: connectedUsers.filter(
          (u) => u.roles.includes('VENDOR_OWNER') || u.roles.includes('VENDOR_STAFF'),
        ).length,
        driversOnlineCount: connectedUsers.filter((u) => u.roles.includes('DELIVERY_AGENT')).length,
        customersOnlineCount: connectedUsers.filter((u) => u.roles.includes('CUSTOMER')).length,
      },
      connectedUsers,
      visitors,
      recentlyOffline,
    };
  };

  return {
    name: 'mock-api-server',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url || '';
        if (!url.startsWith('/api')) {
          return next();
        }

        const path = url.split('?')[0].replace(/^\/api/, '');
        const method = req.method?.toUpperCase() || 'GET';

        const readRawBody = (): Promise<Buffer> => {
          return new Promise((resolve) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
            req.on('end', () => {
              resolve(Buffer.concat(chunks));
            });
          });
        };

        const readBody = async (): Promise<any> => {
          const buf = await readRawBody();
          if (!buf.length) return {};
          const raw = buf.toString('utf8');
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (ct.includes('application/x-www-form-urlencoded')) {
            return Object.fromEntries(new URLSearchParams(raw).entries());
          }
          try {
            return JSON.parse(raw);
          } catch {
            return Object.fromEntries(new URLSearchParams(raw).entries());
          }
        };

        const json = (data: any, statusCode = 200) => {
          res.statusCode = statusCode;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(data));
        };

        // --- MOTEUR IA HYBRIDE + RÉDACTION CONTEXTUELLE CHALEUREUSE ---
        const resolveAiConfig = () => {
          const rootEnv = loadEnv('development', '../..', '');
          const apiEnv = loadEnv('development', '../api', '');
          const modeRaw = (
            process.env.AI_MODE ||
            apiEnv.AI_MODE ||
            rootEnv.AI_MODE ||
            'auto'
          ).toLowerCase();
          const mode: 'auto' | 'local' | 'cloud' =
            modeRaw === 'local' || modeRaw === 'cloud' ? modeRaw : 'auto';
          const ollamaBaseUrl = (
            process.env.OLLAMA_BASE_URL ||
            apiEnv.OLLAMA_BASE_URL ||
            rootEnv.OLLAMA_BASE_URL ||
            'http://127.0.0.1:11434'
          ).replace(/\/+$/, '');
          const preferredEnvModel = (
            process.env.OLLAMA_MODEL ||
            apiEnv.OLLAMA_MODEL ||
            rootEnv.OLLAMA_MODEL ||
            ''
          ).trim();
          const geminiKey = (
            process.env.GEMINI_API_KEY ||
            apiEnv.GEMINI_API_KEY ||
            rootEnv.GEMINI_API_KEY ||
            ''
          ).trim();
          return { mode, ollamaBaseUrl, preferredEnvModel, geminiKey, cloudModel: 'gemini-4-hydrogen' };
        };

        const probeOllama = async (ollamaBaseUrl: string, mode: 'auto' | 'local' | 'cloud', timeoutMs = 1200) => {
          if (mode === 'cloud') return { reachable: false, models: [] as string[] };
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const r = await fetch(`${ollamaBaseUrl}/api/tags`, { signal: controller.signal });
            if (!r.ok) return { reachable: false, models: [] as string[] };
            const payload = (await r.json()) as { models?: { name?: string; model?: string }[] };
            const models = (payload.models || [])
              .map((m) => m.name || m.model || '')
              .filter((name) => Boolean(name) && !/embed|nomic|bge|minilm/i.test(name));
            return { reachable: true, models };
          } catch {
            return { reachable: false, models: [] as string[] };
          } finally {
            clearTimeout(timer);
          }
        };

        const pickOllamaModel = (models: string[], requested?: string, envModel?: string) => {
          if (!models.length) return null;
          if (requested && models.includes(requested)) return requested;
          if (envModel && models.includes(envModel)) return envModel;
          for (const pat of ['qwen2.5', 'llama3', 'mistral', 'gemma', 'deepseek', 'phi']) {
            const match = models.find((m) => m.toLowerCase().includes(pat));
            if (match) return match;
          }
          return models[0];
        };

        const getAiStatus = async (preferredModel?: string, probeTimeoutMs = 1200) => {
          const cfg = resolveAiConfig();
          const probe = await probeOllama(cfg.ollamaBaseUrl, cfg.mode, probeTimeoutMs);
          const chosenLocal = pickOllamaModel(probe.models, preferredModel, cfg.preferredEnvModel);
          const cloudConfigured = Boolean(cfg.geminiKey);

          if (cfg.mode !== 'cloud' && chosenLocal) {
            return {
              available: true,
              mode: cfg.mode,
              activeEngine: 'ollama' as const,
              activeModel: chosenLocal,
              ollamaReachable: true,
              ollamaModels: probe.models,
              cloudConfigured,
              cloudModel: cfg.cloudModel,
              cfg,
            };
          }
          if (cfg.mode !== 'local' && cloudConfigured) {
            return {
              available: true,
              mode: cfg.mode,
              activeEngine: 'gemini' as const,
              activeModel: cfg.cloudModel,
              ollamaReachable: probe.reachable,
              ollamaModels: probe.models,
              cloudConfigured: true,
              cloudModel: cfg.cloudModel,
              cfg,
            };
          }
          return {
            available: false,
            mode: cfg.mode,
            activeEngine: 'none' as const,
            activeModel: null,
            ollamaReachable: probe.reachable,
            ollamaModels: probe.models,
            cloudConfigured,
            cloudModel: cfg.cloudModel,
            cfg,
          };
        };

        const runOllamaChat = async (
          baseUrl: string,
          model: string,
          systemInstruction: string,
          messages: { role: 'user' | 'assistant'; content: string }[],
        ) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 45000);
          try {
            const r = await fetch(`${baseUrl}/api/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: controller.signal,
              body: JSON.stringify({
                model,
                stream: false,
                messages: [{ role: 'system', content: systemInstruction }, ...messages],
              }),
            });
            if (!r.ok) {
              const txt = await r.text();
              throw new Error(`Ollama HTTP ${r.status}: ${txt.slice(0, 180)}`);
            }
            const data = (await r.json()) as { message?: { content?: string }; response?: string };
            const text = (data.message?.content || data.response || '').trim();
            if (!text) throw new Error('Réponse vide retournée par Ollama.');
            return text;
          } finally {
            clearTimeout(timer);
          }
        };

        const runGeminiChat = async (
          apiKey: string,
          cloudModel: string,
          systemInstruction: string,
          messages: { role: 'user' | 'assistant'; content: string }[],
        ) => {
          const ai = new GoogleGenAI({
            apiKey,
            httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
          });
          const contents =
            messages.length === 1
              ? messages[0].content
              : messages
                  .map((m) => `${m.role === 'user' ? 'Utilisateur' : 'Assistant'} : ${m.content}`)
                  .join('\n\n');
          const response = await ai.models.generateContent({
            model: cloudModel,
            contents,
            config: { systemInstruction },
          });
          const text = (response.text || '').trim();
          if (!text) throw new Error("Le modèle en ligne n'a retourné aucun texte.");
          return text;
        };

        const runHybridAi = async (
          systemInstruction: string,
          messages: { role: 'user' | 'assistant'; content: string }[],
          preferredModel?: string,
        ) => {
          const st = await getAiStatus(preferredModel);
          if (!st.available || !st.activeModel) {
            const err: any = new Error(
              "Aucun modèle IA détecté : lancez Ollama sur votre ordinateur (ex: 'ollama run qwen2.5:7b') ou configurez la clé cloud serveur.",
            );
            err.statusCode = 503;
            throw err;
          }

          if (st.activeEngine === 'ollama') {
            try {
              const reply = await runOllamaChat(st.cfg.ollamaBaseUrl, st.activeModel, systemInstruction, messages);
              return { reply, engine: 'ollama' as const, model: st.activeModel };
            } catch (localErr: any) {
              if (st.mode === 'auto' && st.cloudConfigured) {
                const reply = await runGeminiChat(
                  st.cfg.geminiKey,
                  st.cfg.cloudModel,
                  systemInstruction,
                  messages,
                );
                return { reply, engine: 'gemini' as const, model: st.cfg.cloudModel };
              }
              const err: any = new Error(
                `Erreur du modèle local Ollama (${st.activeModel}) : ${localErr?.message || 'inaccessible'}`,
              );
              err.statusCode = 502;
              throw err;
            }
          }

          const reply = await runGeminiChat(st.cfg.geminiKey, st.cfg.cloudModel, systemInstruction, messages);
          return { reply, engine: 'gemini' as const, model: st.cfg.cloudModel };
        };

        const assistantHistoryByRole: Record<
          string,
          { id: string; role: 'user' | 'assistant'; content: string; engine?: string; model?: string; createdAt: string }[]
        > = {
          CLIENT: [],
          VENDOR: [],
          ADMIN: [],
        };

        const aiMessageLogs: {
          id: string;
          scenario: string;
          channel: 'inapp' | 'sms';
          recipientRole: 'CLIENT' | 'VENDOR' | 'DELIVERY';
          recipientName: string | null;
          personalized: boolean;
          engine: string;
          model: string | null;
          finalText: string;
          latencyMs: number;
          createdAt: string;
        }[] = [
          {
            id: 'ailog-seed-1',
            scenario: 'ORDER_PAID_PHYSICAL',
            channel: 'inapp',
            recipientRole: 'CLIENT',
            recipientName: 'Merveille Kasongo',
            personalized: true,
            engine: 'ollama',
            model: 'qwen2.5:7b',
            finalText:
              'Bonjour Merveille ! Votre commande ORD-2026-1001 ($65.00) est bien confirmée. Vos fonds sont protégés sous séquestre pendant 48h jusqu’à la réception à Goma. Merci de faire confiance à ZandoGo !',
            latencyMs: 680,
            createdAt: new Date(Date.now() - 1000 * 60 * 42).toISOString(),
          },
          {
            id: 'ailog-seed-2',
            scenario: 'DELIVERY_COMPLETED',
            channel: 'sms',
            recipientRole: 'CLIENT',
            recipientName: 'Cédric Ilunga',
            personalized: true,
            engine: 'ollama',
            model: 'qwen2.5:7b',
            finalText:
              'ZandoGo: Bonjour Cedric, votre colis ORD-2026-0998 est bien livre a Himbi. Merci pour votre confiance !',
            latencyMs: 540,
            createdAt: new Date(Date.now() - 1000 * 60 * 18).toISOString(),
          },
          {
            id: 'ailog-seed-3',
            scenario: 'ORDER_PAID_DIGITAL',
            channel: 'inapp',
            recipientRole: 'CLIENT',
            recipientName: 'Fidèle Mulumba',
            personalized: false,
            engine: 'none',
            model: null,
            finalText:
              'Merci Fidèle ! Votre paiement pour la commande ORD-2026-1002 est confirmé. Téléchargez votre livre PDF directement depuis vos commandes.',
            latencyMs: 12,
            createdAt: new Date(Date.now() - 1000 * 60 * 6).toISOString(),
          },
        ];

        let aiSettings: {
          autoMessagesEnabled: boolean;
          autoMessagesTone: 'WARM' | 'FORMAL' | 'CONCISE';
          updatedAt: string;
        } = {
          autoMessagesEnabled: true,
          autoMessagesTone: 'WARM',
          updatedAt: new Date().toISOString(),
        };

        const getLanguageInstruction = (language?: string) => {
          if (language === 'sw') {
            return 'Réponds en Kiswahili ya Kongo (Swahili de Goma/Est-RDC) naturel, clair, poli et commerçant.';
          }
          if (language === 'ln') {
            return 'Réponds en Lingala ya RDC naturel, clair, respectueux et facile à comprendre.';
          }
          if (language === 'en') {
            return 'Respond in clear, polite, concise English suitable for East/Central Africa marketplace commerce.';
          }
          return 'Réponds toujours en français clair, concret et concis.';
        };

        const getToneInstruction = (tone?: 'WARM' | 'FORMAL' | 'CONCISE') => {
          if (tone === 'FORMAL') return 'Adopte un ton professionnel, institutionnel, courtois et sobre.';
          if (tone === 'CONCISE') return 'Adopte un ton direct, ultra-concis, factuel et amical.';
          return 'Adopte un ton chaleureux, humain, proche et rassurant (ex: "Bonjour", "Merci pour votre confiance").';
        };

        const CHAT_LANG_LABELS: Record<string, string> = {
          fr: 'Français',
          ln: 'Lingala',
          sw: 'Kiswahili',
          en: 'English',
        };

        const normalizeChatLang = (lang?: string): 'fr' | 'ln' | 'sw' | 'en' => {
          const v = String(lang || '').trim().toLowerCase();
          if (v === 'ln' || v === 'sw' || v === 'en' || v === 'fr') return v;
          return 'fr';
        };

        const extractProtectedTokens = (text: string): string[] => {
          const matches = text.match(
            /(https?:\/\/[^\s]+|#[A-Z0-9-]+|\$\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:USD|CDF|km)\b)/gi,
          );
          if (!matches) return [];
          return Array.from(new Set(matches.map((m) => m.trim()))).slice(0, 8);
        };

        const translateChatTextHybrid = async (params: {
          text: string;
          sourceLanguage?: string;
          targetLanguage: string;
          preferredModel?: string;
        }) => {
          const rawText = String(params.text || '').trim();
          const targetLanguage = normalizeChatLang(params.targetLanguage);
          const explicitSource =
            params.sourceLanguage && params.sourceLanguage !== 'auto'
              ? normalizeChatLang(params.sourceLanguage)
              : null;

          if (explicitSource && explicitSource === targetLanguage) {
            return {
              originalText: rawText,
              translatedText: rawText,
              detectedLanguage: explicitSource,
              targetLanguage,
              engine: 'none',
              model: null,
            };
          }

          const protectedTokens = extractProtectedTokens(rawText);
          const targetLabel = CHAT_LANG_LABELS[targetLanguage];
          const sys =
            "Tu es un traducteur commercial RDC (Français, Lingala ya Kinshasa/RDC, Kiswahili ya Kongo, English). Réponds STRICTEMENT en JSON valide sans texte autour avec les clés exactes: detectedLanguage ('fr'|'ln'|'sw'|'en') et translatedText (string). Conserve strictement tous les prix, montants, devises, références et URLs.";
          const prompt = [
            `Traduis fidèlement ce message de discussion commerciale ZandoGo (RDC) vers ${targetLabel} (${targetLanguage}).`,
            explicitSource
              ? `Langue source : ${CHAT_LANG_LABELS[explicitSource]} (${explicitSource}).`
              : `Détecte la langue source parmi : fr, ln, sw, en.`,
            protectedTokens.length > 0
              ? `RÈGLE STRICTE : Conserve à l'identique : ${protectedTokens.join(' | ')}`
              : '',
            `Message à traduire :\n"""${rawText}"""`,
          ]
            .filter(Boolean)
            .join('\n\n');

          const out = await runHybridAi(sys, [{ role: 'user', content: prompt }], params.preferredModel);
          const jsonMatch = out.reply.match(/\{[\s\S]*\}/);
          let detectedLanguage = explicitSource || ('fr' as 'fr' | 'ln' | 'sw' | 'en');
          let translatedText = out.reply.replace(/^["«\s]+|["»\s]+$/g, '').trim();

          if (jsonMatch) {
            try {
              const parsed = JSON.parse(jsonMatch[0]);
              if (parsed.detectedLanguage) detectedLanguage = normalizeChatLang(parsed.detectedLanguage);
              if (typeof parsed.translatedText === 'string' && parsed.translatedText.trim()) {
                translatedText = parsed.translatedText.trim();
              }
            } catch {
              // keep trimmed reply
            }
          }

          const tokensOk = protectedTokens.every((tok) => {
            const compact = tok.replace(/\s+/g, '');
            return translatedText.includes(tok) || translatedText.replace(/\s+/g, '').includes(compact);
          });
          if (!translatedText || !tokensOk) {
            const err: any = new Error('Traduction rejetée : préservation des montants/références incomplète.');
            err.statusCode = 502;
            throw err;
          }

          return {
            originalText: rawText,
            translatedText,
            detectedLanguage,
            targetLanguage,
            engine: out.engine,
            model: out.model,
          };
        };

        const composeContextualMessage = async (params: {
          scenario: string;
          channel: 'inapp' | 'sms';
          recipientRole: 'CLIENT' | 'VENDOR' | 'DELIVERY';
          recipientName?: string;
          facts: Record<string, string | number | boolean | undefined>;
          requiredTokens?: string[];
          fallbackText: string;
        }) => {
          const startedAt = Date.now();
          const maxChars = params.channel === 'sms' ? 155 : 260;
          const requiredTokens = (params.requiredTokens || [])
            .map((t) => String(t || '').trim())
            .filter(Boolean);

          const isValid = (candidate: string) =>
            candidate.length > 0 &&
            candidate.length <= maxChars &&
            requiredTokens.every((tok) => candidate.includes(tok));

          const recordLog = (out: {
            text: string;
            personalized: boolean;
            engine: string;
            model: string | null;
          }) => {
            aiMessageLogs.unshift({
              id: `ailog-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              scenario: params.scenario,
              channel: params.channel,
              recipientRole: params.recipientRole,
              recipientName: params.recipientName || null,
              personalized: out.personalized,
              engine: out.engine,
              model: out.model,
              finalText: out.text,
              latencyMs: Math.max(1, Date.now() - startedAt),
              createdAt: new Date().toISOString(),
            });
            if (aiMessageLogs.length > 200) aiMessageLogs.length = 200;
            return out;
          };

          try {
            if (!aiSettings.autoMessagesEnabled) {
              return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
            }

            const st = await getAiStatus(undefined, 600);
            if (!st.available || !st.activeModel) {
              return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
            }

            const roleLabel =
              params.recipientRole === 'VENDOR'
                ? 'Vendeur / Agence partenaire'
                : params.recipientRole === 'DELIVERY'
                ? 'Coursier / Livreur'
                : 'Client';
            const factLines = Object.entries(params.facts)
              .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
              .map(([k, v]) => `- ${k} : ${v}`)
              .join('\n');

            const sys = [
              'Tu rédiges des messages automatiques pour ZandoGo (Goma & RDC).',
              getToneInstruction(aiSettings.autoMessagesTone),
              params.channel === 'sms'
                ? `Format SMS STRICT : MAXIMUM ${maxChars} caractères, une seule phrase directe, sans emojis ni sauts de ligne.`
                : `Format notification : MAXIMUM ${maxChars} caractères, 1 à 2 phrases claires et bienveillantes.`,
              'RÈGLE STRICTE : Recopie EXACTEMENT mot pour mot chaque valeur obligatoire listée ci-dessous sans modifier les montants, références, numéros de commande ou liens. N’invente jamais d’autres chiffres.',
              'RÈGLE STRICTE : Ne mentionne jamais aucun nom technique d’agrégateur tiers.',
            ].join(' ');

            const prompt = [
              `Scénario : ${params.scenario}`,
              `Destinataire : ${roleLabel}${params.recipientName ? ` (${params.recipientName})` : ''}`,
              `Faits vérifiés :\n${factLines}`,
              requiredTokens.length > 0
                ? `Valeurs OBLIGATOIRES à conserver à l'identique dans le texte : ${requiredTokens.join(' | ')}`
                : '',
              `Exemple de référence : ${params.fallbackText}`,
              `Retourne uniquement le message final prêt à envoyer, sans guillemets.`,
            ]
              .filter(Boolean)
              .join('\n');

            const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2200));
            const aiPromise = runHybridAi(sys, [{ role: 'user', content: prompt }]).catch(() => null);
            const resAi = await Promise.race([aiPromise, timeoutPromise]);
            if (!resAi) {
              return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
            }

            const cleaned = resAi.reply
              .replace(/^["«\s]+|["»\s]+$/g, '')
              .replace(/\s+/g, ' ')
              .trim();
            if (isValid(cleaned)) {
              return recordLog({ text: cleaned, personalized: true, engine: resAi.engine, model: resAi.model });
            }
          } catch {
            // fallback cleanly
          }
          return recordLog({ text: params.fallbackText, personalized: false, engine: 'none', model: null });
        };

        // --- AUTH ---
        if (path === '/auth/refresh' && method === 'POST') {
          return json({ accessToken: 'mock-jwt-token-12345' });
        }
        if (path === '/auth/login' && method === 'POST') {
          return json({ accessToken: 'mock-jwt-token-12345' });
        }
        if (path === '/auth/register' && method === 'POST') {
          return json({
            accessToken: 'mock-jwt-token-12345',
            verificationPending: true,
            devOtpPreview: '482910',
            verificationDelivery: {
              channel: 'SMS',
              sent: false,
              status: 'SIMULATED',
            },
          });
        }
        if (path === '/auth/forgot-password' && method === 'POST') {
          return json({
            message: 'Mode test local : aucun SMS réel n’a été envoyé.',
            devOtpPreview: '482910',
          });
        }
        if (path === '/auth/reset-password' && method === 'POST') {
          return json({ reset: true, message: 'Mot de passe réinitialisé avec succès.' });
        }
        if (path === '/auth/verify-otp' && method === 'POST') {
          currentUser.status = 'ACTIVE';
          return json({ verified: true, status: 'ACTIVE' });
        }
        if (path === '/auth/resend-otp' && method === 'POST') {
          return json({
            sent: false,
            deliveryStatus: 'SIMULATED',
            message: 'Mode test local : aucun SMS réel n’a été envoyé.',
            devOtpPreview: '482910',
          });
        }
        if (path === '/auth/logout' && method === 'POST') {
          return json({ success: true });
        }

        // --- USER ---
        if (path === '/users/me' && method === 'GET') {
          return json(currentUser);
        }
        if (path === '/users/me/currency' && method === 'PATCH') {
          readBody().then((body) => {
            if (body.currency === 'USD' || body.currency === 'CDF') {
              currentUser.preferredCurrency = body.currency;
            }
            json(currentUser);
          });
          return;
        }
        if (path === '/users/me/addresses' && method === 'GET') {
          return json(addresses);
        }
        if (path === '/users/me/addresses/by-email' && method === 'GET') {
          const searchParams = new URL(url, 'http://localhost').searchParams;
          const targetEmail = (searchParams.get('email') || currentUser.email || '').trim().toLowerCase();
          if (!targetEmail || !targetEmail.includes('@')) {
            return json({ statusCode: 400, message: 'Veuillez saisir une adresse e-mail valide.' }, 400);
          }
          let matched = addresses.filter(
            (a) => !a.email || a.email.toLowerCase() === targetEmail,
          );
          if (matched.length === 0) {
            const recovered = {
              id: `addr-${Date.now()}`,
              email: targetEmail,
              commune: 'Goma — Les Volcans',
              quartier: 'Boulevard Kanyamuhanga',
              ville: 'Goma (Nord-Kivu)',
              referencePoint: `Adresse liée au compte ${targetEmail} (modifiable)`,
              latitude: -1.6741,
              longitude: 29.2285,
              isDefault: false,
            };
            addresses.push(recovered);
            matched = [recovered];
          }
          return json({ email: targetEmail, addresses: matched });
        }
        if (path === '/users/me/addresses' && method === 'POST') {
          readBody().then((body) => {
            if (body.isDefault) {
              addresses = addresses.map((a) => ({ ...a, isDefault: false }));
            }
            const newAddr = {
              id: `addr-${Date.now()}`,
              email: (body.email || currentUser.email || '').toLowerCase(),
              commune: body.commune || 'Goma',
              quartier: body.quartier || 'Himbi',
              ville: body.ville || body.commune || 'Goma (Nord-Kivu)',
              referencePoint: body.referencePoint || '',
              latitude: body.latitude || -1.6741,
              longitude: body.longitude || 29.2285,
              isDefault: Boolean(body.isDefault) || addresses.length === 0,
            };
            addresses.unshift(newAddr);
            json(newAddr, 201);
          });
          return;
        }
        const addrDefaultMatch = path.match(/^\/users\/me\/addresses\/([^/]+)\/default$/);
        if (addrDefaultMatch && method === 'PATCH') {
          addresses = addresses.map((a) => ({ ...a, isDefault: a.id === addrDefaultMatch[1] }));
          return json(addresses);
        }
        const addrSingleMatch = path.match(/^\/users\/me\/addresses\/([^/]+)$/);
        if (addrSingleMatch && method === 'PATCH') {
          readBody().then((body) => {
            const addr = addresses.find((a) => a.id === addrSingleMatch[1]);
            if (!addr) {
              return json({ statusCode: 404, message: 'Adresse introuvable.' }, 404);
            }
            if (body.isDefault) {
              addresses = addresses.map((a) => ({ ...a, isDefault: false }));
            }
            if (body.commune !== undefined) addr.commune = body.commune;
            if (body.quartier !== undefined) addr.quartier = body.quartier;
            if (body.ville !== undefined) addr.ville = body.ville;
            if (body.referencePoint !== undefined) addr.referencePoint = body.referencePoint;
            if (body.latitude !== undefined) addr.latitude = Number(body.latitude);
            if (body.longitude !== undefined) addr.longitude = Number(body.longitude);
            if (body.email !== undefined) addr.email = String(body.email).trim().toLowerCase();
            if (body.isDefault !== undefined) addr.isDefault = Boolean(body.isDefault);
            json(addr);
          });
          return;
        }
        if (addrSingleMatch && method === 'DELETE') {
          addresses = addresses.filter((a) => a.id !== addrSingleMatch[1]);
          return json({ success: true });
        }

        // --- CATEGORIES (ILLIMITÉES & DYNAMIQUES) ---
        if (path === '/categories' && method === 'GET') {
          return json(categories);
        }
        if (path === '/categories' && method === 'POST') {
          readBody().then((body) => {
            const name = String(body.name || '').trim();
            if (!name || name.length < 2) {
              return json({ statusCode: 400, message: 'Nom de catégorie invalide.' }, 400);
            }
            const existing = categories.find(
              (c) => c.name.toLowerCase() === name.toLowerCase(),
            );
            if (existing) {
              return json(existing, 200);
            }
            const newCat = {
              id: `cat-${Date.now()}`,
              name,
            };
            categories.push(newCat);
            json(newCat, 201);
          });
          return;
        }

        // --- PRODUCTS & REVIEWS ---
        if (path === '/products/sponsored' && method === 'GET') {
          const sponsored = products
            .filter((p) => p.status !== 'DRAFT' && p.status !== 'ARCHIVED')
            .map(enrichProduct)
            .filter((p) => p.isSponsored)
            .sort((a, b) => (b.store?.isCertified ? 1 : 0) - (a.store?.isCertified ? 1 : 0));
          return json(sponsored);
        }

        if (path === '/products' && method === 'GET') {
          const searchParams = new URL(url, 'http://localhost').searchParams;
          const search = searchParams.get('search')?.toLowerCase();
          const typeFilter = searchParams.get('type')?.toUpperCase();
          const categoryId = searchParams.get('categoryId');

          let filtered = products.map(enrichProduct);
          if (search) {
            filtered = filtered.filter(
              (p) =>
                p.title.toLowerCase().includes(search) ||
                p.description?.toLowerCase().includes(search) ||
                p.store.storeName.toLowerCase().includes(search) ||
                p.store.city?.toLowerCase().includes(search),
            );
          }
          if (typeFilter && typeFilter !== 'ALL') {
            filtered = filtered.filter((p) => p.productType === typeFilter);
          }
          if (categoryId) {
            filtered = filtered.filter((p) => p.category?.id === categoryId);
          }
          // Priorité absolue aux produits des vendeurs ayant payé la publicité mensuelle, puis aux vendeurs certifiés
          filtered.sort((a, b) => {
            const adDiff = (b.isSponsored ? 1 : 0) - (a.isSponsored ? 1 : 0);
            if (adDiff !== 0) return adDiff;
            return (b.store?.isCertified ? 1 : 0) - (a.store?.isCertified ? 1 : 0);
          });
          return json(filtered);
        }

        const productReviewsMatch = path.match(/^\/products\/([^/]+)\/reviews$/);
        if (productReviewsMatch && method === 'GET') {
          return json(reviewsByProduct[productReviewsMatch[1]] || []);
        }
        if (productReviewsMatch && method === 'POST') {
          readBody().then((body) => {
            const pid = productReviewsMatch[1];
            const review = {
              id: `rev-${Date.now()}`,
              productId: pid,
              authorName: currentUser.fullName,
              city: addresses[0]?.commune ? `Goma (${addresses[0].commune})` : 'Goma (Nord-Kivu)',
              rating: Math.min(5, Math.max(1, Number(body.rating) || 5)),
              comment: body.comment || '',
              verifiedPurchase: true,
              createdAt: new Date().toISOString(),
            };
            reviewsByProduct[pid] = [review, ...(reviewsByProduct[pid] || [])];
            const prod = products.find((p) => p.id === pid);
            if (prod) {
              const all = reviewsByProduct[pid];
              prod.reviewCount = (prod.reviewCount || 0) + 1;
              prod.rating = Number((all.reduce((s, r) => s + r.rating, 0) / all.length).toFixed(1));
            }
            json(review, 201);
          });
          return;
        }

        const productMatch = path.match(/^\/products\/([^/]+)$/);
        if (productMatch && method === 'GET') {
          const prodId = productMatch[1];
          const prod = products.find((p) => p.id === prodId) || products[0];
          return json(enrichProduct(prod));
        }

        // --- REAL DIGITAL PDF DOWNLOAD ---
        const downloadMatch = path.match(/^\/downloads\/([^/]+)\/([^/]+)$/);
        if (downloadMatch && method === 'GET') {
          const [, prodId, ordId] = downloadMatch;
          const prod = products.find((p) => p.id === prodId) || products.find((p) => p.productType === 'DIGITAL');
          const ord = orders.find((o) => o.id === ordId);
          const fileName = prod?.digitalFileName || 'document-zandogo.pdf';

          let pdfBytes: Buffer;
          if (typeof prod?.digitalFileDataUrl === 'string' && prod.digitalFileDataUrl.includes('base64,')) {
            const b64 = prod.digitalFileDataUrl.split('base64,')[1];
            pdfBytes = Buffer.from(b64, 'base64');
          } else {
            pdfBytes = buildRealPdfBuffer(
              prod?.title || 'Document Numerique ZandoGo',
              ord?.orderNumber || 'ZGO-2026',
              fileName,
            );
          }

          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
          res.end(pdfBytes);
          return;
        }

        // --- UPLOADS ---
        if (path === '/uploads/presign' && method === 'POST') {
          readBody().then((body) => {
            const purpose = body.purpose || 'PRODUCT_IMAGE';
            const extMap: Record<string, string> = {
              'image/jpeg': 'jpg',
              'image/png': 'png',
              'image/webp': 'webp',
              'application/pdf': 'pdf',
              'video/mp4': 'mp4',
              'video/webm': 'webm',
              'video/quicktime': 'mov',
            };
            const ext = extMap[body.contentType] || 'jpg';
            const folder =
              purpose === 'KYC_DOCUMENT'
                ? 'kyc'
                : purpose === 'PRODUCT_VIDEO'
                ? 'products-videos'
                : purpose === 'CHAT_IMAGE'
                ? 'chat'
                : purpose === 'DISPUTE_EVIDENCE'
                ? 'disputes'
                : purpose === 'DELIVERY_PROOF'
                ? 'delivery-proofs'
                : 'products';
            const key = `${folder}/${currentUser.id}/${randomUUID()}.${ext}`;
            json({
              mode: 'local',
              key,
            });
          });
          return;
        }
        if (path === '/uploads/local' && method === 'POST') {
          readRawBody().then((raw) => {
            const contentTypeHeader = String(req.headers['content-type'] || '');
            const boundaryMatch = contentTypeHeader.match(/boundary=([^;]+)/i);
            if (!boundaryMatch) {
              return json({ statusCode: 400, message: 'Multipart boundary manquant' }, 400);
            }
            const boundary = boundaryMatch[1].trim().replace(/^"|"$/g, '');
            const delimiter = Buffer.from(`--${boundary}`);
            const fields: Record<string, string> = {};
            let uploaded: { buffer: Buffer; contentType: string; fileName: string } | null = null;

            let offset = raw.indexOf(delimiter);
            while (offset !== -1) {
              const partStart = offset + delimiter.length;
              if (raw.subarray(partStart, partStart + 2).toString('utf8') === '--') break;
              const nextOffset = raw.indexOf(delimiter, partStart);
              if (nextOffset === -1) break;

              const part = raw.subarray(partStart + 2, nextOffset - 2);
              const headerEnd = part.indexOf(Buffer.from('\r\n\r\n'));
              if (headerEnd !== -1) {
                const headersText = part.subarray(0, headerEnd).toString('utf8');
                const bodyBuf = part.subarray(headerEnd + 4);
                const nameMatch = headersText.match(/name="([^"]+)"/);
                const fileNameMatch = headersText.match(/filename="([^"]*)"/);
                const mimeMatch = headersText.match(/Content-Type:\s*([^\r\n;]+)/i);
                const fieldName = nameMatch?.[1];
                if (fieldName === 'file' && fileNameMatch) {
                  uploaded = {
                    buffer: bodyBuf,
                    contentType: mimeMatch?.[1]?.trim() || 'application/octet-stream',
                    fileName: fileNameMatch[1] || 'document',
                  };
                } else if (fieldName) {
                  fields[fieldName] = bodyBuf.toString('utf8');
                }
              }
              offset = nextOffset;
            }

            if (!uploaded || uploaded.buffer.length === 0) {
              return json({ statusCode: 400, message: 'Choisissez un document à envoyer' }, 400);
            }
            const key = fields.key || `kyc/${currentUser.id}/${randomUUID()}.jpg`;
            uploadedLocalFiles.set(key, uploaded);
            json({ key });
          });
          return;
        }
        const readLocalUploadMatch = path.match(/^\/uploads\/local\/(.+)$/);
        if (readLocalUploadMatch && method === 'GET') {
          const decodedPath = decodeURIComponent(readLocalUploadMatch[1]);
          const found =
            uploadedLocalFiles.get(decodedPath) ||
            uploadedLocalFiles.get(`kyc/${decodedPath}`);
          if (!found) {
            return json({ statusCode: 404, message: 'Document introuvable' }, 404);
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', found.contentType);
          res.setHeader('Cache-Control', 'private, no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.end(found.buffer);
          return;
        }

        // --- CART ---
        if (path === '/cart' && method === 'GET') {
          return json(cart);
        }
        if (path === '/cart/items' && method === 'POST') {
          readBody().then((body) => {
            const foundProd =
              products.find(
                (p) =>
                  (body.productVariantId && p.variants.some((v: any) => v.id === body.productVariantId)) ||
                  (body.productId && p.id === body.productId),
              ) || products[0];
            const foundVar =
              (foundProd.variants || []).find((v: any) => v.id === body.productVariantId) ||
              (foundProd.variants && foundProd.variants[0]) || {
                id: `${foundProd.id}-var-default`,
                name: 'Standard',
                attributes: {},
                priceOverride: foundProd.basePriceUsd,
                stockQty: foundProd.stockQty ?? 10,
              };
            const qty = Math.max(1, Number(body.quantity) || 1);

            let unitPrice = Number(foundVar.priceOverride || foundProd.basePriceUsd);
            if (foundProd.priceTiers && foundProd.priceTiers.length > 0) {
              const matchedTier = foundProd.priceTiers
                .slice()
                .reverse()
                .find((t: any) => qty >= t.minQty && (t.maxQty === null || t.maxQty === undefined || qty <= t.maxQty));
              if (matchedTier) unitPrice = matchedTier.unitPriceUsd;
            }

            const existing = cart.items.find((it: any) => it.variant?.id === foundVar.id);
            if (existing) {
              existing.quantity += qty;
              existing.unitPriceSnapshot = unitPrice;
            } else {
              cart.items.push({
                id: `cart-item-${Date.now()}`,
                quantity: qty,
                unitPriceSnapshot: unitPrice,
                variant: {
                  id: foundVar.id,
                  name: foundVar.name,
                  attributes: foundVar.attributes,
                  product: {
                    id: foundProd.id,
                    title: foundProd.title,
                    productType: foundProd.productType,
                    pricingUnit: foundProd.pricingUnit || 'UNIT',
                    images: foundProd.images,
                  },
                },
              });
            }
            json(cart);
          });
          return;
        }

        const cartItemMatch = path.match(/^\/cart\/items\/([^/]+)$/);
        if (cartItemMatch && method === 'PATCH') {
          readBody().then((body) => {
            const item = cart.items.find((i: any) => i.id === cartItemMatch[1]);
            if (item) item.quantity = Math.max(1, Number(body.quantity) || 1);
            json(cart);
          });
          return;
        }
        if (cartItemMatch && method === 'DELETE') {
          cart.items = cart.items.filter((i: any) => i.id !== cartItemMatch[1]);
          return json(cart);
        }

        // --- DELIVERY ---
        if (path === '/delivery/options' && method === 'GET') {
          return json(deliveryOptions);
        }
        if (path === '/delivery/agents/apply' && method === 'POST') {
          readBody().then((body) => {
            const vehicleType = String(body.vehicleType || 'moto').toUpperCase();
            const existing = pendingAgents.find((a) => a.user.id === currentUser.id);
            if (existing) {
              return json({ statusCode: 400, message: 'Une candidature livreur existe déjà pour ce compte' }, 400);
            }
            agentProfile.vehicleType = vehicleType;
            const driverDocs = myKycDocuments
              .filter((d) => d.type === 'DRIVER_LICENSE')
              .map((d) => ({ id: d.id, type: d.type, status: d.status, createdAt: d.createdAt }));
            const newPending = {
              id: `agent-${Date.now()}`,
              vehicleType,
              user: {
                id: currentUser.id,
                fullName: currentUser.fullName,
                email: currentUser.email,
                phone: currentUser.phone,
                kycDocuments: driverDocs,
              },
            };
            pendingAgents.unshift(newPending);
            json(newPending, 201);
          });
          return;
        }
        if (path === '/delivery/agents/me' && method === 'GET') {
          return json(agentProfile);
        }
        if (path === '/delivery/agents/me/availability' && method === 'PATCH') {
          readBody().then((body) => {
            if (body.status) agentProfile.status = body.status;
            json(agentProfile);
          });
          return;
        }
        if (path === '/delivery/agents/me/location' && method === 'PATCH') {
          readBody().then((body) => {
            if (body.lat !== undefined) agentProfile.currentLat = body.lat;
            if (body.lng !== undefined) agentProfile.currentLng = body.lng;
            json(agentProfile);
          });
          return;
        }
        if (path === '/delivery/agents/pending' && method === 'GET') {
          return json(pendingAgents);
        }
        const approveAgentMatch = path.match(/^\/delivery\/agents\/([^/]+)\/approve$/);
        if (approveAgentMatch && method === 'PATCH') {
          const targetAgent = pendingAgents.find((a) => a.id === approveAgentMatch[1]);
          if (!targetAgent) {
            return json({ statusCode: 404, message: 'Livreur introuvable' }, 404);
          }
          const hasApprovedKyc = (targetAgent.user?.kycDocuments || []).some(
            (d: any) => d.status === 'APPROVED',
          );
          if (!hasApprovedKyc) {
            return json(
              { statusCode: 400, message: "Le KYC (permis/pièce d'identité) n'est pas encore approuvé" },
              400,
            );
          }
          pendingAgents = pendingAgents.filter((a) => a.id !== approveAgentMatch[1]);
          return json({ success: true });
        }
        if ((path === '/delivery/deliveries' || path === '/delivery/deliveries/mine') && method === 'GET') {
          return json(deliveryJobs);
        }
        const deliveryByOrderMatch = path.match(/^\/delivery\/by-order\/([^/]+)$/);
        if (deliveryByOrderMatch && method === 'GET') {
          const orderId = deliveryByOrderMatch[1];
          const found = deliveryJobs.filter((d) => d.subOrder?.order?.id === orderId);
          if (found.length > 0) return json(found);
          const ord = orders.find((o) => o.id === orderId);
          if (!ord) return json([]);
          const createdJob = {
            id: `del-${orderId}`,
            status: ord.status === 'COMPLETED' ? 'DELIVERED' : 'IN_TRANSIT',
            estimatedFee: ord.deliveryFee ?? 3.5,
            distanceKm: 3.4,
            pickupLat: -1.6741,
            pickupLng: 29.2285,
            dropoffLat: addresses[0]?.latitude ?? -1.6815,
            dropoffLng: addresses[0]?.longitude ?? 29.2115,
            otpCode: String(1000 + Math.floor(Math.random() * 8999)),
            agent: {
              id: 'agent-1',
              vehicleType: 'Moto Express Yamaha',
              user: { fullName: 'Patrick Muhindo', phone: '+243 81 988 22 33' },
            },
            trackingPings: [
              { lat: -1.6741, lng: 29.2285, recordedAt: new Date(Date.now() - 600000).toISOString() },
              { lat: -1.678, lng: 29.219, recordedAt: new Date(Date.now() - 180000).toISOString() },
            ],
            subOrder: {
              store: { storeName: ord.subOrders?.[0]?.store?.storeName || 'Boutique Virunga Wax', city: 'Goma (Nord-Kivu)' },
              order: {
                id: ord.id,
                orderNumber: ord.orderNumber,
                total: ord.total,
                currency: ord.currency,
                deliveryAddress: addresses[0],
                paymentTransactions: [{ methodCode: ord.paymentOperator || 'MOBILE_MONEY_MPESA', status: ord.isPaid ? 'SUCCESS' : 'PENDING' }],
              },
            },
          };
          deliveryJobs.push(createdJob);
          return json([createdJob]);
        }

        const deliveryStatusMatch = path.match(/^\/delivery\/deliveries\/([^/]+)\/status$/);
        if (deliveryStatusMatch && method === 'PATCH') {
          readBody().then((body) => {
            const job = deliveryJobs.find((j) => j.id === deliveryStatusMatch[1]);
            if (job && body.status) {
              job.status = body.status;
              if (body.status === 'IN_TRANSIT' || body.status === 'PICKED_UP') {
                agentProfile.status = 'BUSY';
              }
            }
            json(job || { success: true });
          });
          return;
        }
        const deliveryPingMatch = path.match(/^\/delivery\/deliveries\/([^/]+)\/ping$/);
        if (deliveryPingMatch && method === 'POST') {
          readBody().then((body) => {
            const job = deliveryJobs.find((j) => j.id === deliveryPingMatch[1]);
            if (job) {
              job.trackingPings = job.trackingPings || [];
              job.trackingPings.push({ lat: body.lat, lng: body.lng, recordedAt: new Date().toISOString() });
            }
            json({ success: true });
          });
          return;
        }
        const deliveryCompleteMatch = path.match(/^\/delivery\/deliveries\/([^/]+)\/complete$/);
        if (deliveryCompleteMatch && method === 'POST') {
          readBody().then(async (body) => {
            const job = deliveryJobs.find((j) => j.id === deliveryCompleteMatch[1]);
            const ordNum = job?.subOrder?.order?.orderNumber || 'Commande';
            const proofType = body?.proofType || 'OTP_CODE';
            const rawProofUrl = typeof body?.fileUrl === 'string' ? body.fileUrl.trim() : '';
            const safeProofUrl =
              rawProofUrl &&
              (rawProofUrl.startsWith('/') ||
                (rawProofUrl.startsWith('https://') && !rawProofUrl.toLowerCase().includes('.svg')) ||
                /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(rawProofUrl))
                ? rawProofUrl
                : undefined;

            const proofPayload = {
              proofType,
              fileUrl: safeProofUrl,
              recordedAt: new Date().toISOString(),
            };

            if (job) {
              job.status = 'DELIVERED';
              job.deliveryProof = proofPayload;
              const ord = orders.find((o) => o.id === job.subOrder?.order?.id);
              if (ord) {
                ord.status = 'DELIVERED';
                ord.deliveryProof = proofPayload;
              }
            }
            agentProfile.status = 'AVAILABLE';
            const delFallback = `Bonne nouvelle ! Votre colis ${ordNum} vient d’être remis avec preuve de livraison. Merci pour votre confiance sur ZandoGo !`;
            const delMsg = await composeContextualMessage({
              scenario: 'DELIVERY_COMPLETED',
              channel: 'inapp',
              recipientRole: 'CLIENT',
              recipientName: currentUser.fullName,
              facts: { orderNumber: ordNum, agentName: job?.agent?.user?.fullName || 'Coursier ZandoGo' },
              requiredTokens: [ordNum],
              fallbackText: delFallback,
            });
            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: 'Livraison confirmée avec preuve !',
              body: delMsg.text,
              isRead: false,
              createdAt: new Date().toISOString(),
            });
            json({ success: true });
          });
          return;
        }

        // --- DELIVERY FEE NEGOTIATION BY DRIVER ---
        const deliveryNegotiateMatch = path.match(/^\/delivery\/deliveries\/([^/]+)\/negotiate$/);
        if (deliveryNegotiateMatch && method === 'POST') {
          readBody().then((body) => {
            const job = deliveryJobs.find((j) => j.id === deliveryNegotiateMatch[1]);
            if (job) {
              const ordId = job.subOrder?.order?.id;
              const ord = orders.find((o) => o.id === ordId);
              const conv = conversations.find((c) => c.orderId === ordId && c.type === 'CUSTOMER_DELIVERY');
              const agreed = body.action === 'ACCEPT';
              const nextFee = Number(body.feeUsd ?? job.negotiatedFeeUsd ?? job.estimatedFee);

              job.negotiatedFeeUsd = nextFee;
              job.feeNegotiationStatus = agreed ? 'AGREED' : 'COUNTERED';
              if (agreed) {
                job.estimatedFee = nextFee;
              }

              if (ord) {
                if (agreed) {
                  const itemsSubtotal = Math.max(0, Number(ord.total) - Number(ord.deliveryFee || 0));
                  ord.deliveryFee = nextFee;
                  ord.total = Number((itemsSubtotal + nextFee).toFixed(2));
                  ord.deliveryNegotiationStatus = 'AGREED';
                  if (job.subOrder?.order) job.subOrder.order.total = ord.total;
                } else {
                  ord.deliveryNegotiationStatus = 'COUNTERED';
                }
              }

              if (conv) {
                conv.deliveryNegotiation = {
                  orderId: ordId,
                  originalFeeUsd: conv.deliveryNegotiation?.originalFeeUsd ?? Number(job.estimatedFee),
                  proposedFeeUsd: nextFee,
                  agreedFeeUsd: agreed ? nextFee : null,
                  status: agreed ? 'AGREED' : 'COUNTERED',
                  proposedBy: 'DRIVER',
                  distanceKm: job.distanceKm,
                };
                conv.messages.push({
                  id: `m-${Date.now()}`,
                  conversationId: conv.id,
                  senderId: 'usr-driver-1',
                  content: agreed
                    ? `Tarif de livraison accepté à $${nextFee.toFixed(2)} pour ${ord?.orderNumber || ''}. Vous pouvez procéder au paiement Mobile Money ou Carte.`
                    : `Contre-proposition du livreur : $${nextFee.toFixed(2)} pour parcourir les ${job.distanceKm || 4} km jusqu’à votre point Google Maps à Goma.`,
                  deliveryProposal: {
                    feeUsd: nextFee,
                    originalFeeUsd: conv.deliveryNegotiation.originalFeeUsd,
                    distanceKm: job.distanceKm,
                    status: agreed ? 'ACCEPTED' : 'COUNTERED',
                    proposedBy: 'DRIVER',
                    orderId: ordId,
                  },
                  createdAt: new Date().toISOString(),
                });
              }

              notifications.unshift({
                id: `notif-${Date.now()}`,
                title: agreed ? `Tarif livraison validé ($${nextFee.toFixed(2)})` : `Contre-offre livreur ($${nextFee.toFixed(2)})`,
                body: `Livreur Patrick Muhindo (Goma) — Commande ${ord?.orderNumber || ''}.`,
                channel: 'SMS_AFRICASTALKING',
                smsRecipient: currentUser.phone,
                isRead: false,
                createdAt: new Date().toISOString(),
              });
            }
            json(job || { success: true });
          });
          return;
        }

        // --- ORDERS & CHECKOUT ---
        if (path === '/orders' && method === 'GET') {
          return json(orders.map((o) => ({ ...o, disputeEligibility: evaluateOrderDisputeEligibility(o) })));
        }
        const orderInvoiceMatch = path.match(/^\/orders\/([^/]+)\/invoice$/);
        if (orderInvoiceMatch && method === 'GET') {
          const found = orders.find((o) => o.id === orderInvoiceMatch[1]) || orders[0];
          if (!found) {
            return json({ statusCode: 404, message: 'Commande introuvable' }, 404);
          }
          const operatorMap: Record<string, string> = {
            MOBILE_MONEY_MPESA: 'Vodacom M-Pesa RDC',
            MOBILE_MONEY_AIRTEL: 'Airtel Money RDC',
            MOBILE_MONEY_ORANGE: 'Orange Money RDC',
            MOBILE_MONEY_MTN: 'MTN Mobile Money',
            CARD_STRIPE: 'Carte Bancaire (Visa / Mastercard)',
            CASH_ON_DELIVERY: 'Paiement Cash à la Livraison',
          };
          const methodCode = found.paymentOperator || 'MOBILE_MONEY_MPESA';
          const isPaid = Boolean(
            found.isPaid ?? (found.status !== 'PENDING_PAYMENT' && found.paymentStatus !== 'UNPAID'),
          );
          const deliveryFeeUsd = Number(found.deliveryFee || 0);
          const items = (found.subOrders || []).flatMap((so: any) =>
            (so.items || []).map((it: any) => {
              const qty = Math.max(1, Number(it.quantity || 1));
              const unit = Number(it.unitPrice || 0);
              return {
                title: it.productTitle || 'Article ZandoGo',
                storeName: so.store?.storeName || 'Boutique ZandoGo',
                variantLabel: it.variantName || null,
                productType: it.productType || 'PHYSICAL',
                quantity: qty,
                unitPriceUsd: unit,
                totalPriceUsd: Number((unit * qty).toFixed(2)),
              };
            }),
          );
          const itemsSubtotalUsd =
            items.length > 0
              ? Number(items.reduce((s: number, it: any) => s + it.totalPriceUsd, 0).toFixed(2))
              : Number(Math.max(0, Number(found.total || 0) - deliveryFeeUsd).toFixed(2));
          const baseTotalUsd = Number((itemsSubtotalUsd + deliveryFeeUsd).toFixed(2));
          const isCod = methodCode === 'CASH_ON_DELIVERY';
          const feePct =
            found.transactionFeePercent !== undefined
              ? Number(found.transactionFeePercent)
              : isCod
              ? 0
              : Number(platformPricing.paymentTransactionFeePercent ?? 3.5);
          const feeAmt =
            found.transactionFeeAmount !== undefined
              ? Number(found.transactionFeeAmount)
              : Number(((baseTotalUsd * feePct) / 100).toFixed(2));
          const chargedTotalUsd =
            found.chargedTotal !== undefined
              ? Number(found.chargedTotal)
              : Number((baseTotalUsd + feeAmt).toFixed(2));
          const issuedAt = new Date(found.paidAt || found.createdAt || Date.now()).toISOString();
          const providerRef =
            found.paymentRef || `ZG-REF-${String(found.orderNumber || found.id).replace(/[^A-Z0-9]/gi, '')}`;
          const canonical = [
            found.id,
            found.orderNumber,
            currentUser.id,
            chargedTotalUsd.toFixed(2),
            providerRef,
            issuedAt,
          ].join('|');
          const proofCode = `ZG-PROOF-${createHash('sha256').update(canonical).digest('hex').slice(0, 16).toUpperCase()}`;
          const addr = found.deliveryAddress;
          const addrFormatted = addr
            ? [addr.commune, addr.quartier, addr.ville || 'Goma', addr.referencePoint].filter(Boolean).join(' · ')
            : 'Retrait / Livraison numérique ZandoGo';

          return json({
            invoiceNumber: `FAC-${found.orderNumber}`,
            orderId: found.id,
            orderNumber: found.orderNumber,
            orderStatus: found.status,
            issuedAt,
            paidAt: found.paidAt || null,
            issuer: {
              name: 'ZandoGo Marketplace RDC',
              city: 'Goma, Nord-Kivu',
              country: 'République Démocratique du Congo',
              supportEmail: 'support@zandogo.cd',
              legalNotice:
                'Document commercial officiel généré par ZandoGo RDC — Preuve d’achat, de paiement et de protection séquestre 48h.',
            },
            buyer: {
              id: currentUser.id,
              fullName: currentUser.fullName,
              phone: currentUser.phone || null,
              email: currentUser.email || null,
            },
            deliveryAddress: {
              commune: addr?.commune || null,
              quartier: addr?.quartier || null,
              ville: addr?.ville || 'Goma',
              referencePoint: addr?.referencePoint || null,
              formatted: addrFormatted,
            },
            payment: {
              status: isPaid ? 'PAID' : 'UNPAID',
              methodCode,
              operatorLabel: operatorMap[methodCode] || methodCode,
              providerReference: providerRef,
              escrowStatus: found.escrowStatus || (isPaid ? 'HELD' : 'PENDING_PAYMENT'),
              paidAt: found.paidAt || null,
            },
            stores: (found.subOrders || []).map((so: any) => ({
              storeId: so.storeId || 'store-1',
              storeName: so.store?.storeName || 'Boutique ZandoGo',
              subtotalUsd: Number(
                ((so.items || []).reduce(
                  (s: number, it: any) => s + Number(it.unitPrice || 0) * Math.max(1, Number(it.quantity || 1)),
                  0,
                ) || itemsSubtotalUsd).toFixed(2),
              ),
            })),
            items,
            totals: {
              currency: found.currency || 'USD',
              itemsSubtotalUsd,
              deliveryFeeUsd: Number(deliveryFeeUsd.toFixed(2)),
              transactionFeePercent: feePct,
              transactionFeeAmountUsd: Number(feeAmt.toFixed(2)),
              chargedTotalUsd: Number(chargedTotalUsd.toFixed(2)),
              exchangeRateUsdToCdf: exchangeRate,
              chargedTotalCdf: Math.round(chargedTotalUsd * exchangeRate),
            },
            digitalDownloads: (found.digitalDownloads || []).map((dl: any) => ({
              title: dl.title,
              fileName: dl.fileName,
            })),
            verification: {
              proofCode,
              algorithm: 'SHA-256',
              verifiedPurchase: isPaid,
            },
          });
        }
        const singleOrderMatch = path.match(/^\/orders\/([^/]+)$/);
        if (singleOrderMatch && method === 'GET') {
          const found = orders.find((o) => o.id === singleOrderMatch[1]);
          const target = found || orders[0];
          return json({ ...target, disputeEligibility: evaluateOrderDisputeEligibility(target) });
        }
        if (path === '/orders/checkout' && method === 'POST') {
          readBody().then((body) => {
            const onlyDigital = cart.items.length > 0 && cart.items.every((i: any) => i.variant?.product?.productType === 'DIGITAL');
            const selectedDel = onlyDigital
              ? {
                  id: 'del-opt-digital',
                  providerName: 'ZandoGo Instant Cloud',
                  code: 'CLICK_AND_COLLECT',
                  name: 'Envoi Automatique Numérique (Sans frais)',
                  estimatedTime: 'Instantané après paiement',
                  feeUsd: 0,
                  feeCdf: 0,
                  description: 'Envoi automatique du lien de téléchargement PDF par le système sans intervention du vendeur.',
                }
              : deliveryOptions.find((d) => d.id === body.deliveryOptionId) || deliveryOptions[0];

            const subtotal =
              cart.items.reduce((sum: number, item: any) => sum + (Number(item.unitPriceSnapshot) || 0) * (item.quantity || 1), 0) || 65;
            const deliveryFee = onlyDigital
              ? 0
              : body.negotiatedDeliveryFeeUsd !== undefined
              ? Number(body.negotiatedDeliveryFeeUsd)
              : selectedDel.feeUsd;
            const grandTotal = Number((subtotal + deliveryFee).toFixed(2));

            const newOrderId = `ord-${Date.now()}`;
            const orderNumber = `ZGO-2026-${Math.floor(1000 + Math.random() * 9000)}`;

            const digitalDownloads = cart.items
              .filter((i: any) => i.variant?.product?.productType === 'DIGITAL')
              .map((i: any, idx: number) => {
                const prod = products.find((p) => p.id === i.variant?.product?.id);
                const prodId = prod?.id || i.variant?.product?.id || 'prod-3';
                const token = `zg-${Date.now().toString(36)}-${idx}`;
                return {
                  productId: prodId,
                  title: prod?.title || i.variant?.product?.title || 'Document Numérique PDF',
                  downloadUrl: `/api/downloads/${prodId}/${newOrderId}?token=${token}`,
                  fileName: prod?.digitalFileName || 'document-zandogo.pdf',
                  token,
                  autoDispatched: false,
                  fileUrl: prod?.digitalFileUrl || undefined,
                };
              });

            const chosenAddr = onlyDigital ? undefined : addresses.find((a) => a.id === body.deliveryAddressId) || addresses[0];
            const distKm = chosenAddr ? haversineKm(-1.6741, 29.2285, chosenAddr.latitude, chosenAddr.longitude) : 0;

            // Group cart items by their actual store
            const storeGroups = new Map<string, { storeId: string; storeName: string; storeCity: string; items: any[] }>();
            cart.items.forEach((it: any) => {
              const prod = products.find((p) => p.id === it.variant?.product?.id);
              const sId = prod?.store?.id || (onlyDigital ? 'store-digital' : 'store-1');
              const matchedStore = stores.find((s) => s.id === sId);
              const sName = prod?.store?.storeName || matchedStore?.storeName || (onlyDigital ? 'Kivu Business Insights' : 'Boutique Virunga Wax');
              const sCity = matchedStore?.city || prod?.store?.city || 'Goma (Nord-Kivu)';
              const group = storeGroups.get(sId) || { storeId: sId, storeName: sName, storeCity: sCity, items: [] };
              group.items.push({
                id: it.id,
                quantity: it.quantity,
                productTitle: it.variant?.product?.title || prod?.title,
                unitPrice: Number(it.unitPriceSnapshot),
                productType: prod?.productType || it.variant?.product?.productType || 'PHYSICAL',
                pricingUnit: prod?.pricingUnit || it.variant?.product?.pricingUnit || 'UNIT',
                variantName: it.variant?.name,
              });
              storeGroups.set(sId, group);
            });

            const subOrders = Array.from(storeGroups.values()).map((grp, idx) => ({
              id: `sub-${Date.now()}-${idx}`,
              storeId: grp.storeId,
              status: 'PENDING',
              autoFulfilled: false,
              buyerName: currentUser.fullName,
              destinationCity: grp.items.every((it) => it.productType === 'DIGITAL')
                ? 'Envoi automatique du lien PDF'
                : chosenAddr
                ? `${chosenAddr.ville || 'Goma'} (${chosenAddr.commune || 'Centre'})`
                : 'Goma (Nord-Kivu)',
              store: { id: grp.storeId, storeName: grp.storeName, city: grp.storeCity },
              items: grp.items,
            }));

            const newOrder: any = {
              id: newOrderId,
              orderNumber,
              status: 'PENDING_PAYMENT',
              isPaid: false,
              paymentStatus: 'UNPAID',
              escrowStatus: undefined,
              createdAt: new Date().toISOString(),
              total: grandTotal,
              deliveryFee,
              noDeliveryNeeded: onlyDigital,
              deliveryNegotiationStatus: 'NONE',
              deliveryAddress: chosenAddr,
              currency: body.currency || 'USD',
              deliveryOption: selectedDel,
              hasDigitalItems: digitalDownloads.length > 0,
              digitalDownloads: digitalDownloads.length > 0 ? digitalDownloads : undefined,
              smsDispatches: [],
              subOrders,
            };

            cart.items.forEach((item: any) => {
              const p = products.find((prod) => prod.id === item.variant?.product?.id);
              if (p && p.stockQty !== undefined && p.productType === 'PHYSICAL') {
                p.stockQty = Math.max(0, p.stockQty - item.quantity);
              }
            });

            let deliveryConversationId: string | undefined;

            if (!onlyDigital && deliveryFee >= 0 && selectedDel.code !== 'CLICK_AND_COLLECT') {
              const jobId = `del-${Date.now()}`;
              const dropLat = chosenAddr?.latitude || -1.6815;
              const dropLng = chosenAddr?.longitude || 29.2115;
              const mapsLink = `https://www.google.com/maps/search/?api=1&query=${dropLat},${dropLng}`;

              deliveryJobs.unshift({
                id: jobId,
                status: 'ASSIGNED',
                estimatedFee: deliveryFee,
                negotiatedFeeUsd: deliveryFee,
                feeNegotiationStatus: 'NONE',
                distanceKm: distKm || 3.4,
                pickupLat: -1.6741,
                pickupLng: 29.2285,
                dropoffLat: dropLat,
                dropoffLng: dropLng,
                clientGoogleMapsUrl: mapsLink,
                otpCode: String(1000 + Math.floor(Math.random() * 8999)),
                agent: {
                  id: 'agent-1',
                  vehicleType: 'Moto Express Yamaha',
                  user: { fullName: 'Patrick Muhindo', phone: '+243 81 988 22 33' },
                },
                trackingPings: [{ lat: -1.6741, lng: 29.2285, recordedAt: new Date().toISOString() }],
                subOrder: {
                  store: { storeName: subOrders[0]?.store?.storeName || 'Boutique Virunga Wax', city: 'Goma (Nord-Kivu)' },
                  order: {
                    id: newOrderId,
                    orderNumber,
                    total: grandTotal,
                    currency: body.currency || 'USD',
                    deliveryAddress: chosenAddr,
                    paymentTransactions: [{ methodCode: 'MOBILE_MONEY_MPESA', status: 'PENDING' }],
                  },
                },
              });

              const convId = `conv-del-${Date.now()}`;
              deliveryConversationId = convId;
              conversations.unshift({
                id: convId,
                type: 'CUSTOMER_DELIVERY',
                orderId: newOrderId,
                orderNumber,
                storeId: 'store-logistics',
                storeName: 'Patrick Muhindo · Coursier Moto (Avant paiement)',
                city: chosenAddr?.commune ? `Goma (${chosenAddr.commune})` : 'Goma (Nord-Kivu)',
                productTitle: `Livraison ${orderNumber}`,
                productImage: '/src/assets/images/express_courier_moto_1794397998233.jpg',
                productPriceUsd: deliveryFee,
                distanceKm: distKm || 3.4,
                clientLocation: {
                  lat: dropLat,
                  lng: dropLng,
                  label: `${chosenAddr?.commune || 'Goma'} · ${chosenAddr?.quartier || 'Himbi'}`,
                  googleMapsUrl: mapsLink,
                  distanceKm: distKm || 3.4,
                },
                deliveryNegotiation: {
                  orderId: newOrderId,
                  originalFeeUsd: deliveryFee,
                  proposedFeeUsd: deliveryFee,
                  agreedFeeUsd: null,
                  status: 'NONE',
                  distanceKm: distKm || 3.4,
                },
                messages: [
                  {
                    id: `m-${Date.now()}`,
                    conversationId: convId,
                    senderId: 'usr-driver-1',
                    content: `Bonjour ! Course prête à Goma pour ${orderNumber} (${distKm || 3.4} km, tarif initial $${deliveryFee.toFixed(2)}). Vous pouvez partager votre position Google Maps ou proposer un tarif avant de payer.`,
                    createdAt: new Date().toISOString(),
                  },
                ],
              });
            }

            cart.items = [];
            orders.unshift(newOrder);

            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: `Commande ${orderNumber} créée`,
              body: onlyDigital
                ? `Montant : $${grandTotal.toFixed(2)}. Dès paiement, le système enverra automatiquement le lien de téléchargement PDF sans action du vendeur.`
                : `Montant total : $${grandTotal.toFixed(2)}. Discutez le tarif coursier ou réglez par Airtel, M-Pesa, Orange, MTN ou Visa.`,
              isRead: false,
              createdAt: new Date().toISOString(),
            });

            json({
              orderId: newOrder.id,
              orderNumber: newOrder.orderNumber,
              total: newOrder.total,
              deliveryFee: newOrder.deliveryFee,
              noDeliveryNeeded: onlyDigital,
              hasDigitalItems: digitalDownloads.length > 0,
              digitalDownloads: newOrder.digitalDownloads,
              deliveryConversationId,
              distanceKm: distKm,
              currency: newOrder.currency,
              status: newOrder.status,
            });
          });
          return;
        }

        function resolveOperatorLabel(methodCode?: string, phone?: string): { code: string; label: string } {
          if (methodCode === 'MOBILE_MONEY_AIRTEL' || methodCode === 'AIRTEL_MONEY') {
            return { code: 'MOBILE_MONEY_AIRTEL', label: 'Airtel Money' };
          }
          if (methodCode === 'MOBILE_MONEY_ORANGE' || methodCode === 'ORANGE_MONEY') {
            return { code: 'MOBILE_MONEY_ORANGE', label: 'Orange Money' };
          }
          if (methodCode === 'MOBILE_MONEY_MTN' || methodCode === 'MTN_MOMO') {
            return { code: 'MOBILE_MONEY_MTN', label: 'MTN MoMo' };
          }
          if (methodCode === 'CARD_STRIPE' || methodCode === 'CARD') {
            return { code: 'CARD_STRIPE', label: 'Visa / Mastercard' };
          }
          if (methodCode === 'CASH_ON_DELIVERY') {
            return { code: 'CASH_ON_DELIVERY', label: 'Espèces à la livraison' };
          }
          if (methodCode === 'MOBILE_MONEY_MPESA' || methodCode === 'MPESA') {
            return { code: 'MOBILE_MONEY_MPESA', label: 'M-Pesa Vodacom' };
          }
          const digits = String(phone || '').replace(/[^\d+]/g, '');
          if (digits.startsWith('+250') || digits.startsWith('250') || digits.startsWith('+256') || digits.startsWith('256')) {
            return { code: 'MOBILE_MONEY_MTN', label: 'MTN MoMo' };
          }
          let local = digits.replace(/^\+?243/, '').replace(/^0/, '');
          const p2 = local.slice(0, 2);
          if (['97', '98', '99'].includes(p2)) return { code: 'MOBILE_MONEY_AIRTEL', label: 'Airtel Money' };
          if (['80', '84', '85', '89'].includes(p2)) return { code: 'MOBILE_MONEY_ORANGE', label: 'Orange Money' };
          if (p2 === '88') return { code: 'MOBILE_MONEY_MTN', label: 'MTN MoMo' };
          return { code: 'MOBILE_MONEY_MPESA', label: 'M-Pesa Vodacom' };
        }

        async function fulfillDigitalDownloadsAutomatically(
          ord: any,
          smsTarget: string,
          paymentRef: string,
          operatorLabel: string,
        ) {
          const originHost = req.headers.host ? `http://${req.headers.host}` : '';
          const nowIso = new Date().toISOString();
          if (ord.digitalDownloads && ord.digitalDownloads.length > 0) {
            ord.digitalDownloads = ord.digitalDownloads.map((dl: any) => ({
              ...dl,
              autoDispatched: true,
              autoDispatchedAt: nowIso,
            }));
          }

          (ord.subOrders || []).forEach((so: any) => {
            const allDigitalItems = (so.items || []).length > 0 && so.items.every((it: any) => it.productType === 'DIGITAL');
            if (allDigitalItems && !so.autoFulfilled) {
              so.status = 'DELIVERED';
              so.autoFulfilled = true;
              const targetStore = stores.find((s) => s.id === so.storeId);
              if (targetStore) {
                const subTotal = so.items.reduce(
                  (sum: number, it: any) => sum + (Number(it.unitPrice) || 0) * (Number(it.quantity) || 1),
                  0,
                );
                const commRate = Number(targetStore.commissionRate ?? platformPricing.defaultCommissionPercent ?? 5) / 100;
                const netAmount = Number((subTotal * (1 - commRate)).toFixed(2));
                targetStore.balanceUsd = Number(((targetStore.balanceUsd || 0) + netAmount).toFixed(2));
              }
            }
          });

          const firstDl = ord.digitalDownloads?.[0];
          const fullUrl = firstDl ? `${originHost}${firstDl.downloadUrl}` : '';
          const amountStr = `$${Number(ord.total).toFixed(2)}`;
          const fallbackSms = firstDl
            ? `Merci ! Paiement ${operatorLabel} ${amountStr} (${paymentRef}) OK. Votre PDF ${firstDl.fileName} : ${fullUrl}`
            : `Merci ! Commande ${ord.orderNumber} (${amountStr}) confirmée via ${operatorLabel} (Réf ${paymentRef}). Séquestre 48h actif.`;
          const fallbackInApp = firstDl
            ? `Merci ${currentUser.fullName} ! Votre paiement ${operatorLabel} (${amountStr} · Réf ${paymentRef}) est confirmé. Votre livre (${firstDl.fileName}) est prêt à télécharger : ${fullUrl}`
            : `Merci ${currentUser.fullName} ! Votre commande ${ord.orderNumber} (${amountStr}) via ${operatorLabel} (Réf ${paymentRef}) est confirmée et protégée sous séquestre 48h.`;

          const [smsComposed, inAppComposed] = await Promise.all([
            composeContextualMessage({
              scenario: firstDl ? 'ORDER_PAID_DIGITAL' : 'ORDER_PAID_PHYSICAL',
              channel: 'sms',
              recipientRole: 'CLIENT',
              recipientName: currentUser.fullName,
              facts: {
                orderNumber: ord.orderNumber,
                amount: amountStr,
                operatorLabel,
                paymentRef,
                fileName: firstDl?.fileName,
                downloadUrl: fullUrl || undefined,
              },
              requiredTokens: firstDl
                ? [amountStr, paymentRef, fullUrl]
                : [ord.orderNumber, amountStr, paymentRef],
              fallbackText: fallbackSms,
            }),
            composeContextualMessage({
              scenario: firstDl ? 'ORDER_PAID_DIGITAL' : 'ORDER_PAID_PHYSICAL',
              channel: 'inapp',
              recipientRole: 'CLIENT',
              recipientName: currentUser.fullName,
              facts: {
                orderNumber: ord.orderNumber,
                amount: amountStr,
                operatorLabel,
                paymentRef,
                fileName: firstDl?.fileName,
              },
              requiredTokens: firstDl
                ? [paymentRef, firstDl.fileName]
                : [ord.orderNumber, amountStr, paymentRef],
              fallbackText: fallbackInApp,
            }),
          ]);

          ord.smsDispatches = [
            {
              id: `sms-${Date.now()}`,
              provider: 'AFRICASTALKING',
              to: smsTarget,
              message: `[SMS] ${smsComposed.text}`,
              sentAt: nowIso,
            },
            ...(ord.smsDispatches || []),
          ];

          notifications.unshift({
            id: `notif-${Date.now()}`,
            title: firstDl
              ? `Lien PDF envoyé automatiquement (${ord.orderNumber})`
              : `Paiement ${operatorLabel} confirmé (${paymentRef})`,
            body: inAppComposed.text,
            channel: 'SMS_AFRICASTALKING',
            smsRecipient: smsTarget,
            actionUrl: firstDl?.downloadUrl,
            actionLabel: firstDl ? `Télécharger ${firstDl.fileName}` : undefined,
            isRead: false,
            createdAt: nowIso,
          });
        }

        if (path === '/payments/initiate' && method === 'POST') {
          readBody().then(async (body) => {
            const ord = orders.find((o) => o.id === body.orderId);
            const paymentRef = `ZG-PAY-${Date.now().toString().slice(-6)}`;
            const smsTarget = body.phoneNumber || currentUser.phone || '+243820001122';
            const op = resolveOperatorLabel(body.methodCode, smsTarget);
            const isCash = op.code === 'CASH_ON_DELIVERY';

            const baseTotal = Number(ord?.total ?? 0);
            const transactionFeePercent = isCash
              ? 0
              : Number(platformPricing.paymentTransactionFeePercent ?? 3.5);
            const transactionFeeAmount = isCash
              ? 0
              : Number((baseTotal * (transactionFeePercent / 100)).toFixed(2));
            const chargedTotal = Number((baseTotal + transactionFeeAmount).toFixed(2));
            const paidAt = new Date().toISOString();
            const escrowReleaseAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

            if (ord) {
              ord.transactionFeePercent = transactionFeePercent;
              ord.transactionFeeAmount = transactionFeeAmount;
              ord.chargedTotal = chargedTotal;

              if (isCash) {
                ord.status = 'PROCESSING';
                ord.isPaid = false;
                ord.paymentStatus = 'UNPAID';
                ord.paymentGateway = 'CASH_ON_DELIVERY';
                ord.paymentOperator = 'CASH_ON_DELIVERY';

                const amtStr = `$${chargedTotal.toFixed(2)}`;
                const cashFallback = `Merci ${currentUser.fullName} ! Commande ${ord.orderNumber} (${amtStr}) confirmée en espèces à la livraison.`;
                const cashSms = await composeContextualMessage({
                  scenario: 'ORDER_CASH_CONFIRMED',
                  channel: 'sms',
                  recipientRole: 'CLIENT',
                  recipientName: currentUser.fullName,
                  facts: { orderNumber: ord.orderNumber, amount: amtStr },
                  requiredTokens: [ord.orderNumber, amtStr],
                  fallbackText: cashFallback,
                });
                const smsBody = `[SMS] ${cashSms.text}`;
                ord.smsDispatches = [
                  { id: `sms-${Date.now()}`, provider: 'AFRICASTALKING', to: smsTarget, message: smsBody, sentAt: paidAt },
                  ...(ord.smsDispatches || []),
                ];
                notifications.unshift({
                  id: `notif-${Date.now()}`,
                  title: 'Commande confirmée + SMS envoyé',
                  body: cashSms.text,
                  channel: 'SMS_AFRICASTALKING',
                  smsRecipient: smsTarget,
                  isRead: false,
                  createdAt: paidAt,
                });
              } else {
                const immediatePay = Boolean(platformPricing.allowImmediateVendorWithdrawal);
                ord.status = ord.noDeliveryNeeded ? 'COMPLETED' : immediatePay ? 'PROCESSING' : 'ESCROW_HELD';
                ord.isPaid = true;
                ord.paymentStatus = 'PAID';
                ord.paidAt = paidAt;
                ord.escrowReleaseAt = immediatePay ? paidAt : escrowReleaseAt;
                ord.paymentGateway = op.code === 'CARD_STRIPE' ? 'CARD' : 'MOBILE_MONEY';
                ord.paymentOperator = op.code;
                ord.paymentRef = paymentRef;
                ord.escrowStatus = ord.noDeliveryNeeded || immediatePay ? 'RELEASED_TO_VENDOR' : 'HELD';
                if (immediatePay) {
                  (ord.subOrders || []).forEach((so: any) => {
                    const st = stores.find((s) => s.id === so.storeId);
                    if (st && !st.payoutBlocked) {
                      const comm = Number(st.commissionRate ?? platformPricing.defaultCommissionPercent ?? 5) / 100;
                      const net = Number((Number(ord.total || 0) * (1 - comm)).toFixed(2));
                      st.balanceUsd = Number(((st.balanceUsd || 0) + net).toFixed(2));
                    }
                  });
                }
                await fulfillDigitalDownloadsAutomatically(ord, smsTarget, paymentRef, op.label);
              }
            }

            const ussdByOp: Record<string, string | undefined> = {
              MOBILE_MONEY_MPESA: '*150*00#',
              MOBILE_MONEY_AIRTEL: '*501#',
              MOBILE_MONEY_ORANGE: '#144#',
              MOBILE_MONEY_MTN: '*182#',
            };
            const ussdCode = ussdByOp[op.code];
            const expiresAt = ussdCode ? new Date(Date.now() + 15 * 60 * 1000).toISOString() : undefined;

            json({
              status: 'SUCCESS',
              paymentStatus: 'SUCCESS',
              operator: op.code,
              operatorLabel: op.label,
              paymentRef: isCash ? undefined : paymentRef,
              baseTotal,
              transactionFeePercent,
              transactionFeeAmount,
              chargedTotal,
              paidAt: isCash ? undefined : paidAt,
              escrowReleaseAt: isCash ? undefined : escrowReleaseAt,
              ussdCode,
              expiresAt,
              smsProvider: 'AFRICASTALKING',
              smsRecipient: smsTarget,
              digitalDownloads: ord?.digitalDownloads || [],
              noDeliveryNeeded: Boolean(ord?.noDeliveryNeeded),
              order: ord,
              method: isCash ? 'cash_on_delivery' : op.code,
            });
          });
          return;
        }

        const releaseEscrowMatch = path.match(/^\/orders\/([^/]+)\/release-escrow$/);
        if (releaseEscrowMatch && method === 'POST') {
          const ord = orders.find((o) => o.id === releaseEscrowMatch[1]);
          if (ord) {
            ord.status = 'COMPLETED';
            ord.escrowStatus = 'RELEASED_TO_VENDOR';
            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: 'Séquestre libéré au vendeur',
              body: `Merci d’avoir confirmé la réception de ${ord.orderNumber}.`,
              isRead: false,
              createdAt: new Date().toISOString(),
            });
          }
          return json({ success: true, message: 'Fonds débloqués au vendeur avec succès' });
        }

        const payOrderMatch = path.match(/^\/orders\/([^/]+)\/pay$/);
        if (payOrderMatch && method === 'POST') {
          readBody().then(async (body) => {
            const ord = orders.find((o) => o.id === payOrderMatch[1]);
            const paymentRef = `ZG-PAY-${Date.now().toString().slice(-6)}`;
            const smsTarget = body.phoneNumber || currentUser.phone || '+243820001122';
            const op = resolveOperatorLabel(body.methodCode, smsTarget);
            const feePct = Number(platformPricing.paymentTransactionFeePercent ?? 3.5);
            const baseTotal = Number(ord?.total ?? 0);
            const feeAmt = Number((baseTotal * (feePct / 100)).toFixed(2));
            const chargedTotal = Number((baseTotal + feeAmt).toFixed(2));
            const paidAt = new Date().toISOString();
            const escrowReleaseAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

            const immediatePay = Boolean(platformPricing.allowImmediateVendorWithdrawal);
            if (ord) {
              ord.status = ord.noDeliveryNeeded ? 'COMPLETED' : immediatePay ? 'PROCESSING' : 'ESCROW_HELD';
              ord.isPaid = true;
              ord.paymentStatus = 'PAID';
              ord.paidAt = paidAt;
              ord.escrowReleaseAt = immediatePay ? paidAt : escrowReleaseAt;
              ord.transactionFeePercent = feePct;
              ord.transactionFeeAmount = feeAmt;
              ord.chargedTotal = chargedTotal;
              ord.paymentGateway = op.code === 'CARD_STRIPE' ? 'CARD' : 'MOBILE_MONEY';
              ord.paymentOperator = op.code;
              ord.paymentRef = paymentRef;
              ord.escrowStatus = ord.noDeliveryNeeded || immediatePay ? 'RELEASED_TO_VENDOR' : 'HELD';
              if (immediatePay) {
                (ord.subOrders || []).forEach((so: any) => {
                  const st = stores.find((s) => s.id === so.storeId);
                  if (st && !st.payoutBlocked) {
                    const comm = Number(st.commissionRate ?? platformPricing.defaultCommissionPercent ?? 5) / 100;
                    const net = Number((Number(ord.total || 0) * (1 - comm)).toFixed(2));
                    st.balanceUsd = Number(((st.balanceUsd || 0) + net).toFixed(2));
                  }
                });
              }
              await fulfillDigitalDownloadsAutomatically(ord, smsTarget, paymentRef, op.label);
            }
            json({
              success: true,
              operator: op.code,
              operatorLabel: op.label,
              paymentRef,
              transactionFeePercent: feePct,
              transactionFeeAmount: feeAmt,
              chargedTotal,
              paidAt,
              escrowReleaseAt: immediatePay ? paidAt : escrowReleaseAt,
              digitalDownloads: ord?.digitalDownloads || [],
              message: ord?.digitalDownloads?.length
                ? `Paiement ${op.label} $${chargedTotal.toFixed(2)} (${paymentRef}) validé ! Lien de téléchargement envoyé automatiquement.`
                : immediatePay
                ? `Commande réglée via ${op.label} pour $${chargedTotal.toFixed(2)} (${paymentRef}). Versement direct au vendeur effectué.`
                : `Commande réglée via ${op.label} pour $${chargedTotal.toFixed(2)} (${paymentRef}). Décompte 48h démarré.`,
            });
          });
          return;
        }

        // --- NEGOTIATIONS ---
        if (path === '/negotiations' && method === 'GET') {
          return json(negotiations);
        }
        if (path === '/negotiations' && method === 'POST') {
          readBody().then((body) => {
            const newNeg = {
              id: `neg-${Date.now()}`,
              productId: body.productId,
              productTitle: body.productTitle || 'Offre ZandoGo',
              productImage: body.productImage || '/src/assets/images/marketplace_parcel_default_1794567970796.jpg',
              storeId: body.storeId || 'store-1',
              storeName: body.storeName || 'Fournisseur Certifié',
              buyerId: currentUser.id,
              buyerName: currentUser.fullName,
              requestedQty: Number(body.requestedQty) || 1,
              requestedPriceUsd: Number(body.requestedPriceUsd) || 0,
              agreedPriceUsd: null,
              transportMode: body.transportMode || 'Coursier Express Goma',
              requestedDeliveryFeeUsd: body.requestedDeliveryFeeUsd !== undefined ? Number(body.requestedDeliveryFeeUsd) : 3.5,
              agreedDeliveryFeeUsd: null,
              destinationCity: body.destinationCity || 'Goma (Nord-Kivu)',
              currency: body.currency || 'USD',
              status: 'PENDING_VENDOR_REVIEW',
              notes: body.notes || '',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
            negotiations.unshift(newNeg);
            conversations.unshift({
              id: `conv-${Date.now()}`,
              type: 'CUSTOMER_VENDOR',
              storeId: newNeg.storeId,
              storeName: newNeg.storeName,
              city: newNeg.destinationCity,
              productId: newNeg.productId,
              productTitle: newNeg.productTitle,
              productImage: newNeg.productImage,
              productPriceUsd: newNeg.requestedPriceUsd,
              negotiationId: newNeg.id,
              messages: [
                {
                  id: `m-${Date.now()}`,
                  conversationId: `conv-${Date.now()}`,
                  senderId: currentUser.id,
                  content: `Proposition envoyée : ${newNeg.requestedQty} pcs à $${newNeg.requestedPriceUsd}/u + transport "${newNeg.transportMode}" ($${newNeg.requestedDeliveryFeeUsd}) vers ${newNeg.destinationCity}. ${newNeg.notes || ''}`,
                  createdAt: new Date().toISOString(),
                },
              ],
            });
            json(newNeg, 201);
          });
          return;
        }

        const negItemMatch = path.match(/^\/negotiations\/([^/]+)$/);
        if (negItemMatch && method === 'PATCH') {
          readBody().then((body) => {
            const neg = negotiations.find((n) => n.id === negItemMatch[1]);
            if (neg) {
              if (body.agreedPriceUsd !== undefined) neg.agreedPriceUsd = Number(body.agreedPriceUsd);
              if (body.agreedDeliveryFeeUsd !== undefined) neg.agreedDeliveryFeeUsd = Number(body.agreedDeliveryFeeUsd);
              if (body.transportMode) neg.transportMode = body.transportMode;
              if (body.status) neg.status = body.status;
              neg.updatedAt = new Date().toISOString();
            }
            json(neg || { success: true });
          });
          return;
        }

        const negAcceptMatch = path.match(/^\/negotiations\/([^/]+)\/accept$/);
        if (negAcceptMatch && method === 'POST') {
          const neg = negotiations.find((n) => n.id === negAcceptMatch[1]);
          if (neg) {
            neg.status = 'CONVERTED_TO_ORDER';
            const foundProd = products.find((p) => p.id === neg.productId) || products[0];
            const foundVar = foundProd.variants[0];
            const customPrice = neg.agreedPriceUsd || neg.requestedPriceUsd;
            cart.items.push({
              id: `cart-neg-${Date.now()}`,
              quantity: neg.requestedQty,
              unitPriceSnapshot: customPrice,
              variant: {
                id: foundVar.id,
                name: foundVar.name || 'Tarif Négocié',
                product: {
                  id: foundProd.id,
                  title: `${foundProd.title} (Tarif Négocié B2B)`,
                  productType: foundProd.productType,
                  images: foundProd.images,
                },
              },
            });
          }
          return json({ success: true, message: 'Offre personnalisée validée et transférée dans le panier.' });
        }

        // --- STOCK MANAGEMENT & VENDOR ORDERS ---
        const stockUpdateMatch = path.match(/^\/vendors\/stores\/([^/]+)\/products\/([^/]+)\/stock$/);
        if (stockUpdateMatch && method === 'PATCH') {
          readBody().then((body) => {
            const prod = products.find((p) => p.id === stockUpdateMatch[2]);
            if (prod) {
              if (body.stockQty !== undefined) prod.stockQty = Number(body.stockQty);
              if (body.variantId && prod.variants) {
                const v = prod.variants.find((vr: any) => vr.id === body.variantId);
                if (v && body.variantStockQty !== undefined) v.stockQty = Number(body.variantStockQty);
              }
            }
            json(prod || { success: true });
          });
          return;
        }

        const vendorOrdersMatch = path.match(/^\/vendors\/stores\/([^/]+)\/orders$/);
        if (vendorOrdersMatch && method === 'GET') {
          const storeId = vendorOrdersMatch[1];
          const matching = orders.flatMap((o) =>
            (o.subOrders || [])
              .filter((so: any) => so.storeId === storeId)
              .map((so: any) => ({
                ...so,
                orderId: o.id,
                orderNumber: o.orderNumber,
                orderStatus: o.status,
                isPaid: o.isPaid,
                escrowStatus: o.escrowStatus,
                hasDigitalItems: Boolean(
                  o.hasDigitalItems && (so.items || []).every((it: any) => it.productType === 'DIGITAL'),
                ),
                autoFulfilled: Boolean(so.autoFulfilled),
                total: o.total,
                currency: o.currency,
                createdAt: o.createdAt,
                deliveryOption: o.deliveryOption,
              })),
          );
          return json(matching);
        }

        const vendorOrderStatusMatch = path.match(/^\/vendors\/stores\/([^/]+)\/orders\/([^/]+)\/status$/);
        if (vendorOrderStatusMatch && method === 'PATCH') {
          readBody().then((body) => {
            orders.forEach((o) => {
              (o.subOrders || []).forEach((so: any) => {
                if (so.id === vendorOrderStatusMatch[2]) {
                  so.status = body.status;
                  if (body.status === 'SHIPPED') o.status = 'OUT_FOR_DELIVERY';
                  if (body.status === 'DELIVERED') o.status = 'DELIVERED';
                }
              });
            });
            json({ success: true });
          });
          return;
        }

        // --- WALLETS & PAYOUTS ---
        if (path === '/wallets/mine' && method === 'GET') {
          const searchParams = new URL(url, 'http://localhost').searchParams;
          const requestedStoreId = searchParams.get('storeId') || 'store-1';
          const targetStore = stores.find((s) => s.id === requestedStoreId) || stores[0];
          const blockingDisputes = disputes
            .filter((d) => d.storeId === targetStore.id && d.payoutFrozen && d.status === 'OPEN')
            .map((d) => ({ id: d.id, orderNumber: d.orderNumber, reason: d.reason }));
          const isBlocked = Boolean(targetStore?.payoutBlocked) || blockingDisputes.length > 0;
          const immediateAuthorized =
            !isBlocked &&
            (Boolean(platformPricing.allowImmediateVendorWithdrawal) ||
              Boolean(targetStore?.immediateWithdrawalEnabled));

          const storeHeldOrders = orders.filter(
            (o) =>
              o.escrowStatus === 'HELD' &&
              (o.subOrders || []).some((so: any) => so.storeId === targetStore.id),
          );
          const lockedEscrowUsd = storeHeldOrders.reduce((s, o) => s + Number(o.total || 0), 0);
          const availableBalanceUsd = Number(targetStore?.balanceUsd ?? 1840.5);
          return json({
            storeId: targetStore.id,
            storeName: targetStore.storeName,
            availableBalanceUsd,
            lockedEscrowUsd,
            totalEarnedUsd: availableBalanceUsd + lockedEscrowUsd + 420.0,
            currency: 'USD',
            immediateWithdrawalAuthorized: immediateAuthorized,
            payoutBlocked: isBlocked,
            payoutBlockReason: isBlocked
              ? targetStore?.payoutBlockReason ||
                `Retraits bloqués suite au litige pertinent (${blockingDisputes[0]?.orderNumber || 'en cours'}).`
              : null,
            blockingDisputes,
            payouts,
          });
        }
        const adminUnlockStoreMatch = path.match(/^\/wallets\/admin\/store\/([^/]+)\/unlock-funds$/);
        if (adminUnlockStoreMatch && method === 'POST') {
          const st = stores.find((s) => s.id === adminUnlockStoreMatch[1]);
          if (!st) return json({ statusCode: 404, message: 'Boutique introuvable.' }, 404);
          if (st.payoutBlocked) {
            return json({ statusCode: 403, message: 'Boutique bloquée pour litige en cours.' }, 403);
          }
          let unlockedAmount = 0;
          orders.forEach((o) => {
            const belongs = (o.subOrders || []).some((so: any) => so.storeId === st.id);
            if (belongs && o.escrowStatus === 'HELD') {
              o.escrowStatus = 'RELEASED_TO_VENDOR';
              const comm = Number(st.commissionRate ?? platformPricing.defaultCommissionPercent ?? 5) / 100;
              const net = Number((Number(o.total || 0) * (1 - comm)).toFixed(2));
              st.balanceUsd = Number(((st.balanceUsd || 0) + net).toFixed(2));
              unlockedAmount += net;
            }
          });
          notifications.unshift({
            id: `notif-${Date.now()}`,
            title: `Fonds débloqués par le Super Admin (${st.storeName})`,
            body: `$${unlockedAmount.toFixed(2)} transférés vers votre solde disponible immédiat.`,
            isRead: false,
            createdAt: new Date().toISOString(),
          });
          return json({ storeId: st.id, unlockedAmount: Number(unlockedAmount.toFixed(2)) });
        }
        if (path === '/wallets/admin/payouts' && method === 'GET') {
          return json(
            payouts.map((p) => {
              const st = stores.find((s) => s.id === (p.storeId || 'store-1')) || stores[0];
              return {
                id: p.id,
                walletId: p.walletId || `wallet-${st?.id || 'store-1'}`,
                storeId: st?.id || 'store-1',
                storeName: p.storeName || st?.storeName || 'Boutique ZandoGo',
                ownerName: p.ownerName || currentUser.fullName,
                ownerEmail: p.ownerEmail || currentUser.email,
                amount: Number(p.amountUsd ?? p.amount ?? 0),
                currency: p.currency || 'USD',
                method: p.method || 'Mobile Money',
                destination: p.destination || '+243820001122',
                status: p.status || 'REQUESTED',
                processedAt: p.processedAt,
                createdAt: p.createdAt,
              };
            }),
          );
        }
        const adminPayoutStatusMatch = path.match(/^\/wallets\/admin\/payouts\/([^/]+)\/status$/);
        if (adminPayoutStatusMatch && method === 'PATCH') {
          readBody().then((body) => {
            const p = payouts.find((item) => item.id === adminPayoutStatusMatch[1]);
            if (!p) return json({ statusCode: 404, message: 'Demande introuvable.' }, 404);
            const nextStatus = body.status || 'PAID';
            if (nextStatus === 'REJECTED' && p.status !== 'REJECTED') {
              const st = stores.find((s) => s.id === (p.storeId || 'store-1'));
              if (st && typeof st.balanceUsd === 'number') {
                st.balanceUsd = Number((st.balanceUsd + Number(p.amountUsd ?? p.amount ?? 0)).toFixed(2));
              }
            }
            p.status = nextStatus;
            p.processedAt = new Date().toISOString();
            json({ id: p.id, status: p.status, processedAt: p.processedAt });
          });
          return;
        }
        if ((path === '/wallets/payout' || path === '/wallets/payouts') && method === 'POST') {
          readBody().then((body) => {
            const targetStoreId = body.storeId || 'store-1';
            const targetStore = stores.find((s) => s.id === targetStoreId) || stores[0];
            const blockingDispute = disputes.find(
              (d) => d.storeId === targetStore.id && d.payoutFrozen && d.status === 'OPEN',
            );
            if (targetStore?.payoutBlocked || blockingDispute) {
              return json(
                {
                  statusCode: 403,
                  message:
                    targetStore?.payoutBlockReason ||
                    `Retrait refusé : les retraits de « ${targetStore.storeName} » sont bloqués suite à un litige client pertinent (${blockingDispute?.orderNumber || ''}).`,
                },
                403,
              );
            }

            const immediateAuthorized =
              Boolean(platformPricing.allowImmediateVendorWithdrawal) ||
              Boolean(targetStore?.immediateWithdrawalEnabled);

            if (immediateAuthorized) {
              orders.forEach((o) => {
                const belongs = (o.subOrders || []).some((so: any) => so.storeId === targetStore.id);
                if (belongs && o.escrowStatus === 'HELD') {
                  o.escrowStatus = 'RELEASED_TO_VENDOR';
                  const comm = Number(targetStore.commissionRate ?? platformPricing.defaultCommissionPercent ?? 5) / 100;
                  const net = Number((Number(o.total || 0) * (1 - comm)).toFixed(2));
                  targetStore.balanceUsd = Number(((targetStore.balanceUsd || 0) + net).toFixed(2));
                }
              });
            }

            const amount = Number(body.amountUsd ?? body.amount ?? 0);
            const currentBal = Number(targetStore?.balanceUsd ?? 0);
            if (amount <= 0) {
              return json({ statusCode: 400, message: 'Montant de retrait invalide.' }, 400);
            }
            if (amount > currentBal) {
              return json(
                {
                  statusCode: 400,
                  message: `Solde disponible insuffisant ($${currentBal.toFixed(2)}).`,
                },
                400,
              );
            }

            const newPayout = {
              id: `pay-out-${Date.now()}`,
              walletId: `wallet-${targetStore.id}`,
              storeId: targetStore.id,
              storeName: targetStore.storeName,
              ownerName: currentUser.fullName,
              ownerEmail: currentUser.email,
              amountUsd: amount,
              currency: 'USD',
              method: body.method || 'Mobile Money',
              destination: body.destination || '+243820001122',
              status: immediateAuthorized ? 'PAID' : 'REQUESTED',
              createdAt: new Date().toISOString(),
            };
            payouts.unshift(newPayout);
            if (targetStore && typeof targetStore.balanceUsd === 'number') {
              targetStore.balanceUsd = Math.max(0, Number((targetStore.balanceUsd - amount).toFixed(2)));
            }
            if (immediateAuthorized) {
              notifications.unshift({
                id: `notif-${Date.now()}`,
                title: `Retrait immédiat exécuté ($${amount.toFixed(2)})`,
                body: `Décaissement direct vers ${newPayout.destination} (${newPayout.method}) autorisé par le Super Admin.`,
                channel: 'SMS_AFRICASTALKING',
                smsRecipient: newPayout.destination,
                isRead: false,
                createdAt: new Date().toISOString(),
              });
            }
            json(newPayout, 201);
          });
          return;
        }

        // --- VENDORS ---
        if (path === '/vendors/stores/mine' && method === 'GET') {
          return json(stores);
        }
        if (path === '/vendors/stores/admin/all' && method === 'GET') {
          return json(stores);
        }
        if (path === '/vendors/stores/pending' && method === 'GET') {
          return json(stores.filter((s) => s.status === 'PENDING'));
        }
        if (path === '/vendors/stores' && method === 'POST') {
          readBody().then(async (body) => {
            const existingSlug = stores.find((s) => s.slug === body.slug);
            if (existingSlug) {
              return json({ statusCode: 409, message: 'Ce slug de boutique est déjà utilisé.' }, 409);
            }

            const validModules = ['PHYSICAL', 'DIGITAL', 'SERVICE'];
            const requestedModules: string[] = Array.isArray(body.enabledServices)
              ? Array.from(new Set(body.enabledServices.filter((m: string) => validModules.includes(m))))
              : ['PHYSICAL'];

            if (requestedModules.length === 0) {
              return json(
                { statusCode: 400, message: 'Veuillez sélectionner au moins un service payant (Bien physique, Livre PDF ou Service).' },
                400,
              );
            }

            const serviceFeesPaidUsd: Record<string, number> = {};
            let modulesTotalUsd = 0;
            requestedModules.forEach((svc) => {
              const svcFee = getServiceModuleFeeUsd(svc);
              serviceFeesPaidUsd[svc] = svcFee;
              modulesTotalUsd += svcFee;
            });

            const baseFeeUsd = Number(platformPricing.storeCreationFeeUsd || 0);
            const feeUsd = Number((baseFeeUsd + modulesTotalUsd).toFixed(2));
            const paymentRef = `ZG-STORE-${Math.floor(100000 + Math.random() * 900000)}`;
            const smsTarget = body.customerPhone || currentUser.phone || '+243820001122';
            const op = resolveOperatorLabel(body.paymentMethod, smsTarget);

            const derivedStoreType =
              body.storeType ||
              (requestedModules.length === 1 && requestedModules[0] === 'DIGITAL'
                ? 'DIGITAL'
                : requestedModules.length === 1 && requestedModules[0] === 'SERVICE'
                ? 'SERVICES'
                : 'RETAIL');

            const newStore = {
              id: `store-${Date.now()}`,
              ownerId: currentUser.id,
              storeName: body.storeName,
              slug: body.slug,
              city: typeof body.city === 'string' && body.city.trim() ? body.city.trim() : 'Goma (Nord-Kivu)',
              storeType: derivedStoreType,
              isTransportAgency: Boolean(body.isTransportAgency || derivedStoreType === 'LOGISTICS'),
              transportDestinations: Array.isArray(body.transportDestinations)
                ? body.transportDestinations.map((td: any, idx: number) => ({
                    id: td.id || `td-${Date.now()}-${idx}`,
                    originCity: td.originCity || 'Goma',
                    destinationCity: td.destinationCity || 'Bukavu',
                    basePriceUsd: Number(td.basePriceUsd || 0),
                    pricePerKmUsd: td.pricePerKmUsd !== undefined ? Number(td.pricePerKmUsd) : undefined,
                    estimatedDelay: td.estimatedDelay || '24h',
                    vehicleMode: td.vehicleMode || 'Fourgon / Fret',
                  }))
                : [],
              enabledServices: requestedModules,
              serviceFeesPaidUsd,
              description: body.description,
              status: 'ACTIVE' as const,
              fulfillmentMode: body.fulfillmentMode || 'PLATFORM_DELIVERY',
              commissionRate: platformPricing.defaultCommissionPercent,
              balanceUsd: 0,
              totalOrders: 0,
              payoutBlocked: false,
              payoutBlockReason: null,
              immediateWithdrawalEnabled: false,
              creationFeePaidUsd: feeUsd,
              paymentRef,
              paymentOperator: op.code,
              isCertified: false,
              certificationStatus: 'NONE',
              hasMonthlyAd: false,
              monthlyAdPlan: 'NONE',
              createdAt: new Date().toISOString(),
            };
            stores.push(newStore);

            const storeFallback = `Bienvenue sur ZandoGo ! Votre boutique "${newStore.storeName}" est prête (Réf ${paymentRef}).`;
            const storeMsg = await composeContextualMessage({
              scenario: 'STORE_CREATED_OR_SERVICE',
              channel: 'sms',
              recipientRole: 'VENDOR',
              recipientName: currentUser.fullName,
              facts: {
                storeName: newStore.storeName,
                amountUsd: `$${feeUsd.toFixed(2)}`,
                operatorLabel: op.label,
                paymentRef,
                isTransportAgency: newStore.isTransportAgency,
              },
              requiredTokens: [newStore.storeName, paymentRef],
              fallbackText: storeFallback,
            });

            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: `Boutique achetée & activée ($${feeUsd.toFixed(2)} · ${op.label})`,
              body: `[SMS] ${storeMsg.text}`,
              channel: 'SMS_AFRICASTALKING',
              smsRecipient: smsTarget,
              isRead: false,
              createdAt: new Date().toISOString(),
            });

            json({ ...newStore, creationFeeUsd: feeUsd, paymentRef, operator: op.code }, 201);
          });
          return;
        }

        const vendorStoreActivateServiceMatch = path.match(/^\/vendors\/stores\/([^/]+)\/activate-service$/);
        if (vendorStoreActivateServiceMatch && method === 'POST') {
          readBody().then((body) => {
            const st = stores.find((s) => s.id === vendorStoreActivateServiceMatch[1]);
            if (!st) {
              return json({ statusCode: 404, message: 'Boutique introuvable.' }, 404);
            }
            const svc = body.service;
            if (!['PHYSICAL', 'DIGITAL', 'SERVICE'].includes(svc)) {
              return json({ statusCode: 400, message: 'Service inconnu.' }, 400);
            }
            const currentEnabled: string[] = Array.isArray(st.enabledServices) ? st.enabledServices : ['PHYSICAL'];
            if (currentEnabled.includes(svc)) {
              return json({ store: st, activatedService: svc, feeUsd: 0 });
            }

            const feeUsd = getServiceModuleFeeUsd(svc);
            const paymentRef = `ZG-SVC-${Math.floor(100000 + Math.random() * 900000)}`;
            const smsTarget = body.customerPhone || currentUser.phone || '+243820001122';
            const op = resolveOperatorLabel(body.paymentMethod, smsTarget);

            st.enabledServices = [...currentEnabled, svc];
            st.serviceFeesPaidUsd = { ...(st.serviceFeesPaidUsd || {}), [svc]: feeUsd };

            const svcLabel =
              svc === 'PHYSICAL'
                ? 'Biens Physiques'
                : svc === 'DIGITAL'
                ? 'Livres & Documents PDF'
                : 'Services & Transport au km';

            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: `Service "${svcLabel}" activé ($${feeUsd.toFixed(2)} · ${op.label})`,
              body: `[SMS] Le module ${svcLabel} est désormais débloqué sur "${st.storeName}" (Réf : ${paymentRef}).`,
              channel: 'SMS_AFRICASTALKING',
              smsRecipient: smsTarget,
              isRead: false,
              createdAt: new Date().toISOString(),
            });

            json({ store: st, activatedService: svc, feeUsd, paymentRef, operator: op.code });
          });
          return;
        }

        const vendorStoreProductsMatch = path.match(/^\/vendors\/stores\/([^/]+)\/products$/);
        if (vendorStoreProductsMatch && method === 'GET') {
          const storeId = vendorStoreProductsMatch[1];
          return json(products.map(enrichProduct).filter((p) => p.store.id === storeId));
        }
        if (vendorStoreProductsMatch && method === 'POST') {
          readBody().then((body) => {
            const pType = body.productType || 'PHYSICAL';
            const store = stores.find((s) => s.id === vendorStoreProductsMatch[1]) || stores[0];
            const enabledServices: string[] = Array.isArray(store.enabledServices)
              ? store.enabledServices
              : ['PHYSICAL'];

            if (!enabledServices.includes(pType)) {
              const svcLabel =
                pType === 'DIGITAL'
                  ? 'Livre / Document PDF'
                  : pType === 'SERVICE'
                  ? 'Service / Transport au km'
                  : 'Bien Physique';
              return json(
                {
                  statusCode: 403,
                  message: `Le module "${svcLabel}" n’est pas encore acheté pour cette boutique. Activez-le par Mobile Money ou Carte avant de publier cette offre.`,
                },
                403,
              );
            }

            const fallbackImg =
              pType === 'DIGITAL'
                ? '/src/assets/images/digital_business_guide_1794397996870.jpg'
                : pType === 'SERVICE'
                ? '/src/assets/images/internet_fiber_service_1794397997131.jpg'
                : '/src/assets/images/marketplace_parcel_default_1794567970796.jpg';
            const cat = categories.find((c) => c.id === body.categoryId) || categories[0];

            const rawImages: Array<string | { url?: string; altText?: string }> = Array.isArray(body.images)
              ? body.images
              : [];

            const isSafeMediaUrl = (val: string, kind: 'image' | 'video') => {
              const trimmed = val.trim();
              if (!trimmed) return false;
              if (trimmed.startsWith('/')) return !trimmed.toLowerCase().endsWith('.svg');
              if (trimmed.startsWith('https://')) return !trimmed.toLowerCase().includes('.svg');
              if (kind === 'image') {
                return /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed);
              }
              return /^data:video\/(mp4|webm|quicktime);base64,[A-Za-z0-9+/=]+$/i.test(trimmed);
            };

            if (rawImages.length > 3) {
              return json(
                {
                  statusCode: 400,
                  message: 'Vous pouvez ajouter jusqu’à 3 photos maximum par produit.',
                },
                400,
              );
            }

            const normalizedImages = rawImages
              .map((entry, idx) => {
                const url = typeof entry === 'string' ? entry : String(entry?.url || '');
                const altText =
                  typeof entry === 'string' ? body.title : String(entry?.altText || body.title || '').trim();
                return { url: url.trim(), altText: altText || body.title, idx };
              })
              .filter((entry) => isSafeMediaUrl(entry.url, 'image'))
              .slice(0, 3)
              .map((entry) => ({
                id: `img-${Date.now()}-${entry.idx}`,
                url: entry.url,
                altText: entry.altText,
              }));

            if (Array.isArray(body.images) && normalizedImages.length < 1) {
              return json(
                {
                  statusCode: 400,
                  message:
                    'Veuillez ajouter au moins 1 photo valide pour ce produit (3 photos maximum).',
                },
                400,
              );
            }

            if (body.videoDurationSec !== undefined && body.videoDurationSec !== null) {
              const dur = Number(body.videoDurationSec);
              if (!Number.isFinite(dur) || dur < 1 || dur > 10) {
                return json(
                  {
                    statusCode: 400,
                    message: 'La vidéo de présentation ne doit pas dépasser 10 secondes.',
                  },
                  400,
                );
              }
            }

            const safeVideoUrl =
              typeof body.videoUrl === 'string' && isSafeMediaUrl(body.videoUrl, 'video')
                ? body.videoUrl.trim()
                : undefined;

            const uploadedImages =
              normalizedImages.length > 0
                ? normalizedImages
                : [{ id: `img-${Date.now()}`, url: fallbackImg, altText: body.title }];

            const rawVariants =
              Array.isArray(body.variants) && body.variants.length > 0
                ? body.variants.map((v: any, idx: number) => ({
                    id: `var-${Date.now()}-${idx}`,
                    sku: v.sku || `ZGO-${Date.now().toString().slice(-4)}-${idx + 1}`,
                    name: [v.size, v.color].filter(Boolean).join(' · ') || v.name || 'Standard',
                    attributes: {
                      size: v.size || undefined,
                      color: v.color || undefined,
                      colorHex: v.colorHex || undefined,
                    },
                    priceOverride: Number(v.priceOverride || body.basePriceUsd),
                    stockQty: Number(v.stockQty ?? body.stockQty ?? 10),
                  }))
                : [
                    {
                      id: `var-${Date.now()}`,
                      sku: `ZGO-${Date.now().toString().slice(-4)}`,
                      name: 'Standard',
                      priceOverride: Number(body.basePriceUsd),
                      stockQty: Number(body.stockQty) || 10,
                    },
                  ];

            const totalStock =
              pType === 'PHYSICAL'
                ? rawVariants.reduce((sum: number, v: any) => sum + (Number(v.stockQty) || 0), 0)
                : 9999;

            const tiers =
              Array.isArray(body.priceTiers) && body.priceTiers.length > 0
                ? body.priceTiers.map((t: any) => ({
                    minQty: Number(t.minQty) || 1,
                    maxQty: t.maxQty ? Number(t.maxQty) : null,
                    unitPriceUsd: Number(t.unitPriceUsd),
                    unitPriceCdf: Math.round(Number(t.unitPriceUsd) * exchangeRate),
                  }))
                : undefined;

            const newId = `prod-${Date.now()}`;
            const newProd = {
              id: newId,
              title: body.title,
              description: body.description,
              productType: pType,
              pricingUnit: body.pricingUnit || (pType === 'SERVICE' ? 'FLAT' : 'UNIT'),
              audience: body.audience || 'UNISEX',
              basePriceUsd: Number(body.basePriceUsd),
              basePriceCdf: body.basePriceCdf || Math.round(Number(body.basePriceUsd) * exchangeRate),
              priceTiers: tiers,
              status: 'PUBLISHED',
              stockQty: totalStock,
              lowStockThreshold: body.lowStockThreshold !== undefined ? Number(body.lowStockThreshold) : 5,
              digitalFileName: body.digitalFileName,
              digitalFileSize: body.digitalFileSize,
              digitalFileDataUrl: body.digitalFileDataUrl || undefined,
              digitalFileUrl: body.digitalFileUrl || undefined,
              serviceDuration: body.serviceDuration,
              fulfillmentDetails: body.fulfillmentDetails,
              rating: 5.0,
              reviewCount: 0,
              images: uploadedImages,
              videoUrl: safeVideoUrl,
              videoDurationSec:
                safeVideoUrl && body.videoDurationSec ? Math.min(10, Math.max(1, Math.round(Number(body.videoDurationSec)))) : undefined,
              variants: rawVariants,
              store: {
                id: store.id,
                storeName: store.storeName,
                slug: store.slug,
                ownerId: store.ownerId || 'usr-1',
                city: 'Goma (Nord-Kivu)',
                verifiedSupplier: Boolean(store.isCertified),
                isCertified: Boolean(store.isCertified),
              },
              category: cat,
            };
            products.unshift(newProd);
            json(enrichProduct(newProd), 201);
          });
          return;
        }

        const vendorStoreProductSingleMatch = path.match(/^\/vendors\/stores\/([^/]+)\/products\/([^/]+)$/);
        if (vendorStoreProductSingleMatch && method === 'PATCH') {
          readBody().then((body) => {
            const prod = products.find((p) => p.id === vendorStoreProductSingleMatch[2]);
            if (!prod) {
              return json({ statusCode: 404, message: 'Produit introuvable.' }, 404);
            }

            if (body.status) prod.status = body.status;
            if (typeof body.title === 'string' && body.title.trim().length >= 2) {
              prod.title = body.title.trim();
            }
            if (typeof body.description === 'string') {
              prod.description = body.description;
            }
            if (body.basePriceUsd !== undefined && Number(body.basePriceUsd) > 0) {
              prod.basePriceUsd = Number(body.basePriceUsd);
              prod.basePriceCdf = Math.round(prod.basePriceUsd * exchangeRate);
            }

            if (Array.isArray(body.images)) {
              if (body.images.length < 1 || body.images.length > 3) {
                return json(
                  { statusCode: 400, message: 'Un produit doit contenir entre 1 et 3 photos.' },
                  400,
                );
              }
              const validImgs = body.images
                .map((entry: any, idx: number) => {
                  const url = typeof entry === 'string' ? entry : String(entry?.url || '').trim();
                  const altText =
                    typeof entry === 'string' ? prod.title : String(entry?.altText || prod.title).trim();
                  const isSafe =
                    (url.startsWith('/') && !url.toLowerCase().endsWith('.svg')) ||
                    (url.startsWith('https://') && !url.toLowerCase().includes('.svg')) ||
                    /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(url);
                  return isSafe ? { id: `img-${Date.now()}-${idx}`, url, altText: altText || prod.title } : null;
                })
                .filter(Boolean);

              if (validImgs.length < 1) {
                return json({ statusCode: 400, message: 'Au moins 1 photo valide est requise.' }, 400);
              }
              prod.images = validImgs;
            }

            if (body.removeVideo) {
              prod.videoUrl = undefined;
              prod.videoDurationSec = undefined;
            } else if (typeof body.videoUrl === 'string' && body.videoUrl.trim()) {
              const vUrl = body.videoUrl.trim();
              const isSafeVideo =
                vUrl.startsWith('/') ||
                (vUrl.startsWith('https://') && !vUrl.toLowerCase().includes('.svg')) ||
                /^data:video\/(mp4|webm|quicktime);base64,[A-Za-z0-9+/=]+$/i.test(vUrl);
              const dur = body.videoDurationSec !== undefined ? Number(body.videoDurationSec) : 10;
              if (!isSafeVideo || !Number.isFinite(dur) || dur < 1 || dur > 10) {
                return json(
                  { statusCode: 400, message: 'Vidéo invalide ou supérieure à 10 secondes.' },
                  400,
                );
              }
              prod.videoUrl = vUrl;
              prod.videoDurationSec = Math.round(dur);
            }

            json(enrichProduct(prod));
          });
          return;
        }

        const vendorStoreSubscribeAdMatch = path.match(/^\/vendors\/stores\/([^/]+)\/subscribe-ad$/);
        if (vendorStoreSubscribeAdMatch && method === 'POST') {
          readBody().then((body) => {
            const st = stores.find((s) => s.id === vendorStoreSubscribeAdMatch[1]) || stores[0];
            const plan = body.plan === 'ESSENTIAL_29' ? 'ESSENTIAL_29' : 'PRO_CAROUSEL_59';
            const feeUsd =
              plan === 'ESSENTIAL_29'
                ? Number(platformPricing.adEssentialMonthlyFeeUsd)
                : Number(platformPricing.adProCarouselMonthlyFeeUsd);
            const until = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
            st.hasMonthlyAd = true;
            st.monthlyAdPlan = plan;
            st.monthlyAdFeeUsd = feeUsd;
            st.monthlyAdUntil = until;
            const paymentRef = `ZG-AD-${Math.floor(100000 + Math.random() * 900000)}`;
            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: `Publicité mensuelle activée ($${feeUsd})`,
              body: `Les offres de ${st.storeName} apparaissent désormais dans le carrousel d’accueil et en tête du catalogue. Réf : ${paymentRef}.`,
              channel: 'SMS_AFRICASTALKING',
              smsRecipient: currentUser.phone,
              isRead: false,
              createdAt: new Date().toISOString(),
            });
            json({ store: st, paymentRef, feeUsd, plan });
          });
          return;
        }

        const vendorStoreCertifyMatch = path.match(/^\/vendors\/stores\/([^/]+)\/subscribe-certification$/);
        if (vendorStoreCertifyMatch && method === 'POST') {
          readBody().then((body) => {
            const st = stores.find((s) => s.id === vendorStoreCertifyMatch[1]) || stores[0];
            const feeUsd =
              body.billing === 'QUARTERLY'
                ? Number(platformPricing.certificationQuarterlyFeeUsd)
                : Number(platformPricing.certificationMonthlyFeeUsd);
            const days = body.billing === 'QUARTERLY' ? 90 : 30;
            const until = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
            st.isCertified = true;
            st.certificationStatus = 'ACTIVE';
            st.certificationFeeUsd = feeUsd;
            st.certifiedUntil = until;
            const paymentRef = `ZG-CERT-${Math.floor(100000 + Math.random() * 900000)}`;
            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: `Certification Vendeur activée ($${feeUsd})`,
              body: `Le badge « Vendeur Certifié » est maintenant affiché sur tous les produits de ${st.storeName}. Réf : ${paymentRef}.`,
              channel: 'SMS_AFRICASTALKING',
              smsRecipient: currentUser.phone,
              isRead: false,
              createdAt: new Date().toISOString(),
            });
            json({ store: st, paymentRef, feeUsd });
          });
          return;
        }

        const vendorStorePayoutBlockMatch = path.match(/^\/vendors\/stores\/([^/]+)\/payout-block$/);
        if (vendorStorePayoutBlockMatch && method === 'PATCH') {
          readBody().then(async (body) => {
            const st = stores.find((s) => s.id === vendorStorePayoutBlockMatch[1]);
            if (st) {
              const blocked = Boolean(body.blocked);
              st.payoutBlocked = blocked;
              st.payoutBlockReason = blocked
                ? body.reason || 'Retraits bloqués par l’administration suite à un litige client pertinent.'
                : null;
              const fallbackTxt =
                st.payoutBlockReason ||
                `Bonne nouvelle : les retraits Mobile Money / banque sur « ${st.storeName} » sont de nouveau actifs.`;
              const composed = await composeContextualMessage({
                scenario: 'VENDOR_PAYOUT_STATUS',
                channel: 'inapp',
                recipientRole: 'VENDOR',
                facts: { storeName: st.storeName, payoutBlocked: blocked, reason: st.payoutBlockReason || 'Levée du blocage' },
                requiredTokens: [st.storeName],
                fallbackText: fallbackTxt,
              });
              notifications.unshift({
                id: `notif-${Date.now()}`,
                title: blocked
                  ? `Retraits bloqués : ${st.storeName}`
                  : `Retraits débloqués : ${st.storeName}`,
                body: composed.text,
                isRead: false,
                createdAt: new Date().toISOString(),
              });
            }
            json(st || { success: true });
          });
          return;
        }

        const vendorStoreImmediateMatch = path.match(/^\/vendors\/stores\/([^/]+)\/immediate-withdrawal$/);
        if (vendorStoreImmediateMatch && method === 'PATCH') {
          readBody().then(async (body) => {
            const st = stores.find((s) => s.id === vendorStoreImmediateMatch[1]);
            if (st) {
              st.immediateWithdrawalEnabled = Boolean(body.enabled);
              const fallbackTxt = st.immediateWithdrawalEnabled
                ? `Bonne nouvelle ! Le Super Admin autorise désormais les retraits immédiats sans attendre les 48h sur « ${st.storeName} ».`
                : `Bonjour, le délai standard de 48h dès paiement s’applique désormais à « ${st.storeName} ».`;
              const composed = await composeContextualMessage({
                scenario: 'VENDOR_PAYOUT_STATUS',
                channel: 'inapp',
                recipientRole: 'VENDOR',
                facts: { storeName: st.storeName, immediateWithdrawalEnabled: st.immediateWithdrawalEnabled },
                requiredTokens: [st.storeName],
                fallbackText: fallbackTxt,
              });
              notifications.unshift({
                id: `notif-${Date.now()}`,
                title: st.immediateWithdrawalEnabled
                  ? `Retrait immédiat autorisé : ${st.storeName}`
                  : `Délai standard 48h rétabli : ${st.storeName}`,
                body: composed.text,
                isRead: false,
                createdAt: new Date().toISOString(),
              });
            }
            json(st || { success: true });
          });
          return;
        }

        const vendorStoreReviewMatch = path.match(/^\/vendors\/stores\/([^/]+)\/review$/);
        if (vendorStoreReviewMatch && method === 'PATCH') {
          readBody().then((body) => {
            const st = stores.find((s) => s.id === vendorStoreReviewMatch[1]);
            if (st) {
              if (body.status) st.status = body.status;
              if (body.commissionRate !== undefined) st.commissionRate = Number(body.commissionRate);
            }
            json(st || { success: true });
          });
          return;
        }

        const vendorStoreMatch = path.match(/^\/vendors\/stores\/([^/]+)$/);
        if (vendorStoreMatch && method === 'GET') {
          const s = stores.find((st) => st.id === vendorStoreMatch[1]) || stores[0];
          return json(s);
        }
        if (vendorStoreMatch && method === 'PATCH') {
          readBody().then((body) => {
            const s = stores.find((st) => st.id === vendorStoreMatch[1]);
            if (s) {
              if (body.storeName !== undefined) s.storeName = body.storeName;
              if (body.description !== undefined) s.description = body.description;
              if (body.isTransportAgency !== undefined) s.isTransportAgency = Boolean(body.isTransportAgency);
              if (Array.isArray(body.transportDestinations)) {
                s.transportDestinations = body.transportDestinations;
              }
            }
            json(s || { success: true });
          });
          return;
        }

        // --- KYC ---
        if (path === '/kyc/documents/mine' && method === 'GET') {
          return json(myKycDocuments);
        }
        if (path === '/kyc/documents' && method === 'POST') {
          readBody().then((body) => {
            const doc = {
              id: `kyc-${Date.now()}`,
              type: body.type || 'ID_CARD',
              fileKey: body.fileKey || undefined,
              status: 'PENDING',
              createdAt: new Date().toISOString(),
            };
            myKycDocuments.unshift(doc);
            pendingKycDocuments.unshift({
              ...doc,
              user: { id: currentUser.id, fullName: currentUser.fullName, email: currentUser.email, phone: currentUser.phone },
            });
            const matchingAgent = pendingAgents.find((a) => a.user?.id === currentUser.id);
            if (matchingAgent && doc.type === 'DRIVER_LICENSE') {
              matchingAgent.user.kycDocuments = [
                { id: doc.id, type: doc.type, status: doc.status, createdAt: doc.createdAt, fileKey: doc.fileKey },
                ...(matchingAgent.user.kycDocuments || []),
              ];
            }
            json(doc, 201);
          });
          return;
        }
        if (path === '/kyc/documents/pending' && method === 'GET') {
          return json(pendingKycDocuments);
        }
        const kycFileUrlMatch = path.match(/^\/kyc\/documents\/([^/]+)\/(?:file-url|signed-url)$/);
        if (kycFileUrlMatch && method === 'GET') {
          const docId = kycFileUrlMatch[1];
          const fromPending = pendingKycDocuments.find((d) => d.id === docId);
          const fromMine = myKycDocuments.find((d) => d.id === docId);
          let fromAgentDoc: any = null;
          let fromAgentHolder: any = null;
          for (const ag of pendingAgents) {
            const hit = (ag.user?.kycDocuments || []).find((d: any) => d.id === docId);
            if (hit) {
              fromAgentDoc = hit;
              fromAgentHolder = ag.user;
              break;
            }
          }

          const targetDoc = fromPending || fromMine || fromAgentDoc;
          if (!targetDoc) {
            return json({ statusCode: 404, message: 'Document justificatif introuvable.' }, 404);
          }

          if (targetDoc.fileKey && uploadedLocalFiles.has(targetDoc.fileKey)) {
            const stored = uploadedLocalFiles.get(targetDoc.fileKey)!;
            return json({
              url: `/api/uploads/local/${encodeURI(targetDoc.fileKey)}`,
              mimeType: stored.contentType,
              fileName: stored.fileName,
            });
          }

          const escapeXml = (str: string) =>
            String(str)
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/"/g, '&quot;');

          const holderName = escapeXml(
            fromPending?.user?.fullName || fromAgentHolder?.fullName || currentUser.fullName || 'Titulaire vérifié',
          );
          const holderContact = escapeXml(
            fromPending?.user?.email ||
              fromPending?.user?.phone ||
              fromAgentHolder?.email ||
              fromAgentHolder?.phone ||
              currentUser.email ||
              '',
          );
          const docType = String(targetDoc.type || 'VENDOR_LICENSE');
          const typeTitle =
            docType === 'DRIVER_LICENSE'
              ? 'PERMIS DE CONDUIRE & PIÈCE COURSIER RDC'
              : docType === 'ID_CARD'
              ? "CARTE D'IDENTITÉ / PASSEPORT RDC"
              : 'REGISTRE RCCM & AGRÉMENT COMMERCIAL';
          const issuedAt = targetDoc.createdAt
            ? new Date(targetDoc.createdAt).toLocaleDateString('fr-FR')
            : new Date().toLocaleDateString('fr-FR');

          const svg = encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" width="840" height="520" viewBox="0 0 840 520">` +
              `<rect width="100%" height="100%" fill="#F6F4EE"/>` +
              `<rect x="28" y="28" width="784" height="464" rx="20" fill="#ffffff" stroke="#26735B" stroke-width="3"/>` +
              `<rect x="28" y="28" width="784" height="78" rx="18" fill="#172320"/>` +
              `<text x="58" y="64" font-family="sans-serif" font-size="18" font-weight="bold" fill="#F2B84B">ZANDOGO CONFORMITÉ · RÉPUBLIQUE DÉMOCRATIQUE DU CONGO</text>` +
              `<text x="58" y="89" font-family="monospace" font-size="13" fill="#E8ECEA">${escapeXml(typeTitle)}</text>` +
              `<text x="58" y="150" font-family="sans-serif" font-size="13" fill="#64748B">TITULAIRE DU JUSTIFICATIF</text>` +
              `<text x="58" y="180" font-family="sans-serif" font-size="24" font-weight="bold" fill="#172320">${holderName}</text>` +
              `<text x="58" y="210" font-family="monospace" font-size="14" fill="#26735B">${holderContact}</text>` +
              `<line x1="58" y1="236" x2="782" y2="236" stroke="#E2E8F0" stroke-width="1.5"/>` +
              `<text x="58" y="274" font-family="monospace" font-size="14" fill="#172320">RÉFÉRENCE : ${escapeXml(docId.toUpperCase())}</text>` +
              `<text x="58" y="304" font-family="monospace" font-size="14" fill="#172320">PROVINCE  : GOMA / NORD-KIVU · RDC</text>` +
              `<text x="58" y="334" font-family="monospace" font-size="14" fill="#172320">DÉPOSÉ LE : ${escapeXml(issuedAt)}</text>` +
              `<text x="58" y="364" font-family="monospace" font-size="14" fill="#172320">STATUT    : ${escapeXml(targetDoc.status || 'PENDING')}</text>` +
              `<rect x="520" y="264" width="240" height="164" rx="14" fill="#172320"/>` +
              `<circle cx="640" cy="332" r="38" fill="none" stroke="#F2B84B" stroke-width="3" stroke-dasharray="6 4"/>` +
              `<text x="640" y="337" text-anchor="middle" font-family="sans-serif" font-size="13" font-weight="bold" fill="#F2B84B">CERTIFIÉ</text>` +
              `<text x="640" y="404" text-anchor="middle" font-family="monospace" font-size="11" fill="#F6F4EE">CONTRÔLE ZANDOGO</text>` +
              `<text x="58" y="452" font-family="sans-serif" font-size="12" fill="#64748B">Document justificatif vérifiable · Accès administrateur journalisé</text>` +
              `</svg>`,
          );
          return json({
            url: `data:image/svg+xml;charset=utf-8,${svg}`,
            mimeType: 'image/svg+xml',
            fileName: `justificatif-${docId}.svg`,
          });
        }
        const kycReviewMatch = path.match(/^\/kyc\/documents\/([^/]+)\/review$/);
        if (kycReviewMatch && method === 'PATCH') {
          readBody().then(async (body) => {
            const docId = kycReviewMatch[1];
            const pendingDoc = pendingKycDocuments.find((d) => d.id === docId);
            pendingKycDocuments = pendingKycDocuments.filter((d) => d.id !== docId);
            const mine = myKycDocuments.find((d) => d.id === docId);
            if (mine && body.status) {
              mine.status = body.status;
            }
            for (const ag of pendingAgents) {
              for (const d of ag.user?.kycDocuments || []) {
                if (d.id === docId && body.status) {
                  d.status = body.status;
                }
              }
            }
            const docType = mine?.type || pendingDoc?.type || 'ID_CARD';
            if (body.status) {
              const kycFallback =
                body.status === 'APPROVED'
                  ? `Bravo ! Votre justificatif (${docType}) vient d’être validé sur ZandoGo.`
                  : `Bonjour, votre justificatif (${docType}) n’a pas pu être validé. Merci de téléverser une photo plus lisible.`;
              const kycMsg = await composeContextualMessage({
                scenario: 'KYC_REVIEWED',
                channel: 'inapp',
                recipientRole: 'VENDOR',
                facts: { documentType: docType, decision: body.status },
                requiredTokens: [docType],
                fallbackText: kycFallback,
              });
              notifications.unshift({
                id: `notif-${Date.now()}`,
                title: body.status === 'APPROVED' ? 'Justificatif KYC validé !' : 'Justificatif KYC à renouveler',
                body: kycMsg.text,
                isRead: false,
                createdAt: new Date().toISOString(),
              });
            }
            json({ success: true });
          });
          return;
        }

        // --- NOTIFICATIONS ---
        if (path === '/notifications/mine' && method === 'GET') {
          return json(notifications);
        }
        const notifReadMatch = path.match(/^\/notifications\/([^/]+)\/read$/);
        if (notifReadMatch && method === 'PATCH') {
          const n = notifications.find((x) => x.id === notifReadMatch[1]);
          if (n) n.isRead = true;
          return json({ success: true });
        }
        if (path === '/notifications/read-all' && method === 'PATCH') {
          notifications = notifications.map((n) => ({ ...n, isRead: true }));
          return json({ success: true });
        }

        // --- PLATFORM PRICING (ADMIN CONFIGURABLE, ZERO HARDCODE) & FINANCE ---
        if ((path === '/platform/pricing' || path === '/finance/pricing') && method === 'GET') {
          return json(platformPricing);
        }
        if ((path === '/platform/pricing' || path === '/finance/pricing') && method === 'PUT') {
          readBody().then((body) => {
            platformPricing = {
              storeCreationFeeUsd:
                body.storeCreationFeeUsd !== undefined
                  ? Math.max(0, Number(body.storeCreationFeeUsd))
                  : platformPricing.storeCreationFeeUsd,
              servicePhysicalFeeUsd:
                body.servicePhysicalFeeUsd !== undefined
                  ? Math.max(0, Number(body.servicePhysicalFeeUsd))
                  : platformPricing.servicePhysicalFeeUsd,
              serviceDigitalFeeUsd:
                body.serviceDigitalFeeUsd !== undefined
                  ? Math.max(0, Number(body.serviceDigitalFeeUsd))
                  : platformPricing.serviceDigitalFeeUsd,
              servicePrestationFeeUsd:
                body.servicePrestationFeeUsd !== undefined
                  ? Math.max(0, Number(body.servicePrestationFeeUsd))
                  : platformPricing.servicePrestationFeeUsd,
              certificationMonthlyFeeUsd:
                body.certificationMonthlyFeeUsd !== undefined
                  ? Math.max(0, Number(body.certificationMonthlyFeeUsd))
                  : platformPricing.certificationMonthlyFeeUsd,
              certificationQuarterlyFeeUsd:
                body.certificationQuarterlyFeeUsd !== undefined
                  ? Math.max(0, Number(body.certificationQuarterlyFeeUsd))
                  : platformPricing.certificationQuarterlyFeeUsd,
              adEssentialMonthlyFeeUsd:
                body.adEssentialMonthlyFeeUsd !== undefined
                  ? Math.max(0, Number(body.adEssentialMonthlyFeeUsd))
                  : platformPricing.adEssentialMonthlyFeeUsd,
              adProCarouselMonthlyFeeUsd:
                body.adProCarouselMonthlyFeeUsd !== undefined
                  ? Math.max(0, Number(body.adProCarouselMonthlyFeeUsd))
                  : platformPricing.adProCarouselMonthlyFeeUsd,
              defaultCommissionPercent:
                body.defaultCommissionPercent !== undefined
                  ? Math.min(50, Math.max(0, Number(body.defaultCommissionPercent)))
                  : platformPricing.defaultCommissionPercent,
              paymentTransactionFeePercent:
                body.paymentTransactionFeePercent !== undefined
                  ? Math.min(20, Math.max(0, Number(body.paymentTransactionFeePercent)))
                  : platformPricing.paymentTransactionFeePercent,
              allowImmediateVendorWithdrawal:
                body.allowImmediateVendorWithdrawal !== undefined
                  ? Boolean(body.allowImmediateVendorWithdrawal)
                  : platformPricing.allowImmediateVendorWithdrawal,
              updatedAt: new Date().toISOString(),
            };
            stores.forEach((st) => {
              if (st.commissionRate === undefined) st.commissionRate = platformPricing.defaultCommissionPercent;
            });
            if (platformPricing.allowImmediateVendorWithdrawal) {
              orders.forEach((o) => {
                if (o.escrowStatus !== 'HELD') return;
                const openDispute = disputes.some(
                  (d) =>
                    d.orderId === o.id &&
                    ['OPEN', 'AWAITING_VENDOR_RESPONSE', 'UNDER_ADMIN_REVIEW'].includes(d.status),
                );
                if (openDispute) return;
                const firstSub = (o.subOrders || [])[0];
                const st = stores.find((s) => s.id === firstSub?.storeId);
                if (!st || st.payoutBlocked) return;
                o.escrowStatus = 'RELEASED_TO_VENDOR';
                o.escrowReleaseAt = new Date().toISOString();
                const comm = Number(st.commissionRate ?? platformPricing.defaultCommissionPercent ?? 5) / 100;
                const net = Number((Number(o.total || 0) * (1 - comm)).toFixed(2));
                st.balanceUsd = Number(((st.balanceUsd || 0) + net).toFixed(2));
              });
            }
            json(platformPricing);
          });
          return;
        }

        // --- ANALYTICS (DIAGRAMMES VENDEUR & SUPER ADMIN) ---
        const vendorAnalyticsMatch = path.match(/^\/analytics\/vendor\/([^/]+)$/);
        if (vendorAnalyticsMatch && method === 'GET') {
          const storeId = vendorAnalyticsMatch[1];
          const targetStore = stores.find((s) => s.id === storeId) || stores[0];
          const storeSubOrders = orders.flatMap((o) =>
            (o.subOrders || [])
              .filter((so: any) => so.storeId === targetStore.id)
              .map((so: any) => ({ ...so, order: o })),
          );
          const storeProducts = products.filter((p) => p.store?.id === targetStore.id);
          const commPct = Number(targetStore.commissionRate ?? platformPricing.defaultCommissionPercent ?? 5) / 100;
          const grossOrderRevenue = storeSubOrders.reduce(
            (s, so) =>
              s +
              (so.items || []).reduce(
                (isum: number, it: any) => isum + (Number(it.unitPrice) || 0) * (Number(it.quantity) || 1),
                0,
              ),
            0,
          );
          const baselineGross = Number(Math.max(grossOrderRevenue, Number(targetStore.balanceUsd || 0) * 1.15).toFixed(2));
          const platformComm = Number((baselineGross * commPct).toFixed(2));
          const netVendor = Number((baselineGross - platformComm).toFixed(2));

          const revenueSeries = [
            { label: 'Lun', revenueUsd: Math.round(baselineGross * 0.11), ordersCount: 4 },
            { label: 'Mar', revenueUsd: Math.round(baselineGross * 0.14), ordersCount: 6 },
            { label: 'Mer', revenueUsd: Math.round(baselineGross * 0.12), ordersCount: 5 },
            { label: 'Jeu', revenueUsd: Math.round(baselineGross * 0.16), ordersCount: 7 },
            { label: 'Ven', revenueUsd: Math.round(baselineGross * 0.18), ordersCount: 8 },
            { label: 'Sam', revenueUsd: Math.round(baselineGross * 0.17), ordersCount: 9 },
            { label: 'Dim', revenueUsd: Math.round(baselineGross * 0.12), ordersCount: 5 },
          ];

          const typeCounts: Record<string, number> = { PHYSICAL: 0, DIGITAL: 0, SERVICE: 0 };
          storeProducts.forEach((p) => {
            typeCounts[p.productType || 'PHYSICAL'] = (typeCounts[p.productType || 'PHYSICAL'] || 0) + 1;
          });
          const productTypeBreakdown = [
            { label: 'Biens Physiques', value: Math.max(typeCounts.PHYSICAL, targetStore.enabledServices?.includes('PHYSICAL') ? 3 : 0), color: '#26735B' },
            { label: 'Livres & PDF', value: Math.max(typeCounts.DIGITAL, targetStore.enabledServices?.includes('DIGITAL') ? 2 : 0), color: '#F2B84B' },
            { label: 'Services & Transport', value: Math.max(typeCounts.SERVICE, targetStore.enabledServices?.includes('SERVICE') ? 2 : 0), color: '#172320' },
          ].filter((x) => x.value > 0);

          const statusMap: Record<string, number> = { Payées: 0, Expédiées: 0, Livrées: 0 };
          storeSubOrders.forEach((so) => {
            if (so.status === 'DELIVERED') statusMap['Livrées'] += 1;
            else if (so.status === 'SHIPPED') statusMap['Expédiées'] += 1;
            else statusMap['Payées'] += 1;
          });
          const statusBreakdown = [
            { label: 'Livrées / Terminées', value: Math.max(12, statusMap['Livrées']), color: '#26735B' },
            { label: 'En livraison', value: Math.max(4, statusMap['Expédiées']), color: '#F2B84B' },
            { label: 'En préparation', value: Math.max(3, statusMap['Payées']), color: '#172320' },
          ];

          const topProducts = storeProducts.slice(0, 5).map((p, idx) => ({
            title: p.title,
            qty: Math.max(4, 24 - idx * 4),
            revenueUsd: Number((Number(p.basePriceUsd || 25) * Math.max(4, 24 - idx * 4)).toFixed(2)),
          }));

          return json({
            storeId: targetStore.id,
            storeName: targetStore.storeName,
            kpis: {
              grossRevenueUsd: baselineGross,
              netVendorUsd: netVendor,
              platformCommissionUsd: platformComm,
              totalOrders: Math.max(storeSubOrders.length, Number(targetStore.totalOrders || 44)),
              paidOrders: Math.max(storeSubOrders.filter((s) => s.order?.isPaid).length, Math.round(Number(targetStore.totalOrders || 44) * 0.92)),
              averageBasketUsd: Number((baselineGross / Math.max(1, Number(targetStore.totalOrders || 18))).toFixed(2)),
            },
            revenueSeries,
            productTypeBreakdown,
            statusBreakdown,
            topProducts,
          });
        }

        if (path === '/analytics/admin' && method === 'GET') {
          const feePct = Number(platformPricing.paymentTransactionFeePercent ?? 3.5);
          const totalStoreVolume = stores.reduce((s, st) => s + Number(st.balanceUsd || 0), 0);
          const grossVolumeUsd = Number((totalStoreVolume + orders.reduce((s, o) => s + Number(o.total || 0), 0)).toFixed(2));
          const totalTransactionFeesUsd = Number((grossVolumeUsd * (feePct / 100)).toFixed(2));
          const platformCommissionEarnedUsd = Number((grossVolumeUsd * (Number(platformPricing.defaultCommissionPercent || 5) / 100)).toFixed(2));

          const revenueSeries = [
            { label: 'Lun', revenueUsd: Math.round(grossVolumeUsd * 0.12), ordersCount: 18 },
            { label: 'Mar', revenueUsd: Math.round(grossVolumeUsd * 0.15), ordersCount: 24 },
            { label: 'Mer', revenueUsd: Math.round(grossVolumeUsd * 0.13), ordersCount: 21 },
            { label: 'Jeu', revenueUsd: Math.round(grossVolumeUsd * 0.17), ordersCount: 29 },
            { label: 'Ven', revenueUsd: Math.round(grossVolumeUsd * 0.16), ordersCount: 27 },
            { label: 'Sam', revenueUsd: Math.round(grossVolumeUsd * 0.18), ordersCount: 34 },
            { label: 'Dim', revenueUsd: Math.round(grossVolumeUsd * 0.09), ordersCount: 15 },
          ];

          const paymentMethods = [
            { label: 'Airtel Money', count: 64, volumeUsd: Number((grossVolumeUsd * 0.34).toFixed(2)), color: '#B84C43' },
            { label: 'M-Pesa Vodacom', count: 52, volumeUsd: Number((grossVolumeUsd * 0.31).toFixed(2)), color: '#26735B' },
            { label: 'Orange Money', count: 31, volumeUsd: Number((grossVolumeUsd * 0.18).toFixed(2)), color: '#F2B84B' },
            { label: 'MTN MoMo', count: 14, volumeUsd: Number((grossVolumeUsd * 0.09).toFixed(2)), color: '#172320' },
            { label: 'Visa / Mastercard', count: 9, volumeUsd: Number((grossVolumeUsd * 0.08).toFixed(2)), color: '#4A5568' },
          ];

          const storeRevenueSeries = stores
            .slice()
            .sort((a, b) => Number(b.balanceUsd || 0) - Number(a.balanceUsd || 0))
            .slice(0, 6)
            .map((st) => ({
              label: st.storeName.length > 16 ? `${st.storeName.slice(0, 15)}…` : st.storeName,
              revenueUsd: Number(st.balanceUsd || 0),
              ordersCount: Number(st.totalOrders || 0),
            }));

          const regionalBreakdown = [
            { label: 'Goma & Nord-Kivu', value: 46, color: '#26735B' },
            { label: 'Kinshasa', value: 24, color: '#F2B84B' },
            { label: 'Lubumbashi & Katanga', value: 15, color: '#172320' },
            { label: 'Bukavu & Sud-Kivu', value: 9, color: '#B84C43' },
            { label: 'Rwanda / Burundi / Ouganda', value: 6, color: '#5A7D7C' },
          ];

          return json({
            kpis: {
              grossVolumeUsd,
              totalOrders: stores.reduce((s, st) => s + Number(st.totalOrders || 0), 0) + orders.length,
              activeStores: stores.filter((s) => s.status === 'ACTIVE').length,
              totalStores: stores.length,
              openDisputes: disputes.filter((d) => d.status === 'OPEN').length,
              paymentTransactionFeePercent: feePct,
              totalTransactionFeesUsd,
              platformCommissionEarnedUsd,
              allowImmediateVendorWithdrawal: Boolean(platformPricing.allowImmediateVendorWithdrawal),
            },
            revenueSeries,
            paymentMethods,
            storeRevenueSeries,
            regionalBreakdown,
          });
        }

        if (path === '/finance/exchange-rates' && method === 'GET') {
          return json({
            rate: exchangeRate,
            currencyPair: 'USD/CDF',
            updatedAt: rateHistory[0]?.effectiveFrom || new Date().toISOString(),
            history: rateHistory,
          });
        }
        if (path === '/finance/exchange-rates' && method === 'POST') {
          readBody().then((body) => {
            const nextRate = Number(body.rate);
            if (nextRate > 0) {
              exchangeRate = nextRate;
              rateHistory.unshift({ id: `rate-${Date.now()}`, rate: nextRate, effectiveFrom: new Date().toISOString() });
              products.forEach((p) => {
                p.basePriceCdf = Math.round(Number(p.basePriceUsd) * exchangeRate);
                if (p.priceTiers) {
                  p.priceTiers = p.priceTiers.map((t: any) => ({
                    ...t,
                    unitPriceCdf: Math.round(t.unitPriceUsd * exchangeRate),
                  }));
                }
              });
            }
            json({ rate: exchangeRate, history: rateHistory }, 201);
          });
          return;
        }

        // --- DISPUTES + PAYOUT FREEZE ---
        if (path === '/disputes' && method === 'GET') {
          return json(
            disputes.map((d) => {
              const st = stores.find((s) => s.id === d.storeId);
              return {
                ...d,
                storePayoutBlocked: Boolean(st?.payoutBlocked) || Boolean(d.payoutFrozen),
              };
            }),
          );
        }
        if (path === '/disputes' && method === 'POST') {
          readBody().then((body) => {
            const ord = orders.find((o) => o.id === body.orderId);
            if (!ord) {
              return json({ statusCode: 404, message: 'Commande introuvable.' }, 404);
            }
            const eligibility = evaluateOrderDisputeEligibility(ord);
            if (!eligibility.canOpenDispute && body.actingAs !== 'VENDOR') {
              return json(
                {
                  statusCode: 403,
                  message:
                    eligibility.reasonIfBlocked ||
                    'Le délai de 48h pour déclarer un litige est expiré (client et vendeur dans la même ville).',
                },
                403,
              );
            }
            const storeId = ord?.subOrders?.[0]?.storeId || 'store-1';
            const storeName = ord?.subOrders?.[0]?.store?.storeName || 'Boutique Partenaire';
            const severity = body.severity === 'HIGH' ? 'HIGH' : body.severity === 'LOW' ? 'LOW' : 'MEDIUM';
            const autoFreeze = severity === 'HIGH';

            const rawEvidenceList = [
              ...(Array.isArray(body.evidenceImages) ? body.evidenceImages : []),
              ...(Array.isArray(body.evidenceUrls) ? body.evidenceUrls : []),
            ];
            const safeEvidenceImages = rawEvidenceList
              .map((u: unknown) => (typeof u === 'string' ? u.trim() : ''))
              .filter(
                (u: string) =>
                  Boolean(u) &&
                  ((u.startsWith('/api/uploads/') && !u.includes('..')) ||
                    (u.startsWith('https://') && !u.toLowerCase().includes('.svg')) ||
                    /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(u)),
              )
              .slice(0, 5);

            const newDispute = {
              id: `disp-${Date.now()}`,
              orderId: body.orderId,
              orderNumber: ord?.orderNumber || body.orderNumber || 'ZGO-2026',
              buyerName: currentUser.fullName,
              storeId,
              storeName,
              amountUsd: Number(ord?.total || 0),
              status: 'OPEN',
              severity,
              payoutFrozen: autoFreeze,
              reasonCategory: body.reasonCategory || 'OTHER',
              reason: body.description || body.reason || 'Réclamation client',
              description: body.description || body.reason || 'Réclamation client',
              evidenceImages: safeEvidenceImages,
              evidenceUrls: safeEvidenceImages,
              escrowAmount: Number(ord?.total || 0),
              createdAt: new Date().toISOString(),
            };
            disputes.unshift(newDispute);
            if (ord) {
              ord.status = 'DISPUTED';
            }
            if (autoFreeze) {
              const st = stores.find((s) => s.id === storeId);
              if (st) {
                st.payoutBlocked = true;
                st.payoutBlockReason = `Retraits bloqués suite au litige pertinent sur la commande ${newDispute.orderNumber}.`;
              }
            }
            notifications.unshift({
              id: `notif-${Date.now()}`,
              title: `Litige ouvert pour ${newDispute.orderNumber}`,
              body: autoFreeze
                ? 'Litige critique signalé : fonds sous séquestre ET retraits de la boutique bloqués jusqu’à arbitrage.'
                : 'Les fonds restent bloqués sous séquestre pendant l’arbitrage (délai max 48h).',
              isRead: false,
              createdAt: new Date().toISOString(),
            });
            json({ ...newDispute, storePayoutBlocked: autoFreeze }, 201);
          });
          return;
        }
        const disputePayoutBlockMatch = path.match(/^\/disputes\/([^/]+)\/payout-block$/);
        if (disputePayoutBlockMatch && method === 'PATCH') {
          readBody().then((body) => {
            const d = disputes.find((x) => x.id === disputePayoutBlockMatch[1]);
            if (d) {
              const blocked = Boolean(body.blocked);
              d.payoutFrozen = blocked;
              const st = stores.find((s) => s.id === d.storeId);
              if (st) {
                st.payoutBlocked = blocked;
                st.payoutBlockReason = blocked
                  ? body.reason || `Retraits bloqués suite au litige pertinent (${d.orderNumber}).`
                  : null;
              }
              notifications.unshift({
                id: `notif-${Date.now()}`,
                title: blocked
                  ? `Retraits bloqués sur ${d.storeName}`
                  : `Retraits débloqués sur ${d.storeName}`,
                body: blocked
                  ? `Mesure conservatoire appliquée pour le litige ${d.orderNumber}.`
                  : `Le blocage des retraits lié à ${d.orderNumber} a été levé.`,
                isRead: false,
                createdAt: new Date().toISOString(),
              });
              return json({
                disputeId: d.id,
                storeId: d.storeId,
                payoutBlocked: blocked,
                reason: st?.payoutBlockReason || null,
              });
            }
            json({ success: true });
          });
          return;
        }
        const disputeResolveMatch = path.match(/^\/disputes\/([^/]+)\/resolve$/);
        if (disputeResolveMatch && method === 'PATCH') {
          readBody().then(async (body) => {
            const d = disputes.find((x) => x.id === disputeResolveMatch[1]);
            if (d) {
              d.status = body.status || 'RESOLVED_REFUND';
              d.payoutFrozen = false;
              const ord = orders.find((o) => o.id === d.orderId || o.orderNumber === d.orderNumber);
              if (ord) {
                ord.status = body.status === 'RESOLVED_REFUND' ? 'REFUNDED' : 'COMPLETED';
                ord.escrowStatus = body.status === 'RESOLVED_REFUND' ? 'REFUNDED_TO_BUYER' : 'RELEASED_TO_VENDOR';
              }
              const st = stores.find((s) => s.id === d.storeId);
              if (st) {
                const otherFrozen = disputes.some(
                  (other) => other.id !== d.id && other.storeId === d.storeId && other.payoutFrozen && other.status === 'OPEN',
                );
                if (!otherFrozen) {
                  st.payoutBlocked = false;
                  st.payoutBlockReason = null;
                }
              }
              const dispFallback = `Bonjour, l’arbitrage de la commande ${d.orderNumber} est clôturé (${d.status}). ${body.resolutionNote || ''}`.trim();
              const dispMsg = await composeContextualMessage({
                scenario: 'DISPUTE_UPDATE',
                channel: 'inapp',
                recipientRole: 'CLIENT',
                facts: { orderNumber: d.orderNumber, decision: d.status, note: body.resolutionNote || '' },
                requiredTokens: [d.orderNumber],
                fallbackText: dispFallback,
              });
              notifications.unshift({
                id: `notif-${Date.now()}`,
                title: `Arbitrage terminé · ${d.orderNumber}`,
                body: dispMsg.text,
                isRead: false,
                createdAt: new Date().toISOString(),
              });
            }
            disputes = disputes.filter((x) => x.id !== disputeResolveMatch[1]);
            json({ success: true });
          });
          return;
        }

        // --- CHAT + GOOGLE MAPS SHARING + DELIVERY NEGOTIATION ---
        if (path === '/chat/conversations' && method === 'GET') {
          return json(
            conversations.map((c) => {
              const status = c.otherUserId ? getMockUserPresence(c.otherUserId) : undefined;
              return {
                ...c,
                otherUserOnline: status?.isOnline ?? false,
                otherUserLastSeenAt: status?.lastSeenAt ?? null,
              };
            }),
          );
        }
        if (path === '/chat/conversations' && method === 'POST') {
          readBody().then((body) => {
            const existing = conversations.find(
              (c) =>
                (body.orderId && c.orderId === body.orderId && c.type === (body.type || 'CUSTOMER_DELIVERY')) ||
                (!body.orderId && c.storeId === body.storeId && c.productId === body.productId),
            );
            if (existing) {
              const status = existing.otherUserId ? getMockUserPresence(existing.otherUserId) : undefined;
              return json({
                ...existing,
                otherUserOnline: status?.isOnline ?? false,
                otherUserLastSeenAt: status?.lastSeenAt ?? null,
              });
            }
            const matchedStore = stores.find((s) => s.id === (body.storeId || 'store-1'));
            const otherUserId =
              body.type === 'CUSTOMER_DELIVERY'
                ? 'usr-driver-1'
                : matchedStore?.ownerId || 'usr-vendor-1';
            const conv = {
              id: `conv-${Date.now()}`,
              type: body.type || 'CUSTOMER_VENDOR',
              otherUserId,
              orderId: body.orderId,
              orderNumber: body.orderNumber,
              storeId: body.storeId || 'store-1',
              storeName: body.storeName || 'Boutique Partenaire ZandoGo',
              city: body.city || 'Goma (Nord-Kivu)',
              productId: body.productId,
              productTitle: body.productTitle || 'Demande d’information produit',
              productImage: body.productImage || '/src/assets/images/marketplace_parcel_default_1794567970796.jpg',
              productPriceUsd: body.productPriceUsd,
              messages: [
                {
                  id: `m-${Date.now()}`,
                  conversationId: `conv-${Date.now()}`,
                  senderId: body.type === 'CUSTOMER_DELIVERY' ? 'usr-driver-1' : 'usr-vendor-1',
                  content:
                    body.type === 'CUSTOMER_DELIVERY'
                      ? 'Bonjour ! Partagez votre lien Google Maps à Goma et proposons un tarif juste pour votre livraison.'
                      : 'Bonjour ! Comment pouvons-nous vous aider concernant cette offre ?',
                  createdAt: new Date().toISOString(),
                },
              ],
            };
            conversations.unshift(conv);
            json(conv, 201);
          });
          return;
        }

        const chatLocationMatch = path.match(/^\/chat\/conversations\/([^/]+)\/location$/);
        if (chatLocationMatch && method === 'POST') {
          readBody().then((body) => {
            const conv = conversations.find((c) => c.id === chatLocationMatch[1]);
            const lat = Number(body.lat) || -1.6741;
            const lng = Number(body.lng) || 29.2285;
            const googleMapsUrl = body.googleMapsUrl || `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
            const distKm = haversineKm(-1.6741, 29.2285, lat, lng);
            const locPayload = {
              lat,
              lng,
              label: body.label || 'Position Google Maps partagée',
              googleMapsUrl,
              distanceKm: distKm,
            };
            const msg = {
              id: `m-${Date.now()}`,
              conversationId: chatLocationMatch[1],
              senderId: currentUser.id,
              content: `Position Google Maps partagée (${locPayload.label}) — Distance estimée : ${distKm} km.`,
              location: locPayload,
              createdAt: new Date().toISOString(),
            };
            if (conv) {
              conv.clientLocation = locPayload;
              conv.distanceKm = distKm;
              conv.messages.push(msg);
              if (conv.deliveryNegotiation) conv.deliveryNegotiation.distanceKm = distKm;
              if (conv.orderId) {
                const job = deliveryJobs.find((j) => j.subOrder?.order?.id === conv.orderId);
                if (job) {
                  job.dropoffLat = lat;
                  job.dropoffLng = lng;
                  job.distanceKm = distKm;
                  job.clientGoogleMapsUrl = googleMapsUrl;
                }
              }
            }
            json({ message: msg, location: locPayload, distanceKm: distKm }, 201);
          });
          return;
        }

        const chatDeliveryOfferMatch = path.match(/^\/chat\/conversations\/([^/]+)\/delivery-offer$/);
        if (chatDeliveryOfferMatch && method === 'POST') {
          readBody().then((body) => {
            const conv = conversations.find((c) => c.id === chatDeliveryOfferMatch[1]);
            const action = body.action || 'PROPOSE';
            const feeUsd = Number(body.feeUsd ?? conv?.deliveryNegotiation?.proposedFeeUsd ?? 5.0);
            const agreed = action === 'ACCEPT';
            const nextStatus = agreed ? 'AGREED' : 'PENDING_DRIVER';

            const msg = {
              id: `m-${Date.now()}`,
              conversationId: chatDeliveryOfferMatch[1],
              senderId: currentUser.id,
              content: agreed
                ? `Tarif de livraison accepté à $${feeUsd.toFixed(2)}. Commande prête pour règlement Mobile Money ou Carte !`
                : `Proposition de tarif livraison : $${feeUsd.toFixed(2)} (${conv?.distanceKm || 3.4} km).`,
              deliveryProposal: {
                feeUsd,
                originalFeeUsd: conv?.deliveryNegotiation?.originalFeeUsd ?? 6.5,
                distanceKm: conv?.distanceKm || 5.2,
                status: agreed ? 'ACCEPTED' : 'PROPOSED',
                proposedBy: 'CUSTOMER',
                orderId: conv?.orderId,
              },
              createdAt: new Date().toISOString(),
            };

            let updatedOrder: any = null;
            if (conv) {
              conv.messages.push(msg);
              conv.deliveryNegotiation = {
                orderId: conv.orderId,
                originalFeeUsd: conv.deliveryNegotiation?.originalFeeUsd ?? 6.5,
                proposedFeeUsd: feeUsd,
                agreedFeeUsd: agreed ? feeUsd : null,
                status: nextStatus,
                proposedBy: 'CUSTOMER',
                distanceKm: conv.distanceKm,
              };

              if (conv.orderId) {
                const ord = orders.find((o) => o.id === conv.orderId);
                const job = deliveryJobs.find((j) => j.subOrder?.order?.id === conv.orderId);
                if (job) {
                  job.negotiatedFeeUsd = feeUsd;
                  job.feeNegotiationStatus = nextStatus;
                  if (agreed) job.estimatedFee = feeUsd;
                }
                if (ord) {
                  ord.deliveryNegotiationStatus = nextStatus;
                  if (agreed) {
                    const itemsSubtotal = Math.max(0, Number(ord.total) - Number(ord.deliveryFee || 0));
                    ord.deliveryFee = feeUsd;
                    ord.total = Number((itemsSubtotal + feeUsd).toFixed(2));
                    if (job?.subOrder?.order) job.subOrder.order.total = ord.total;
                  }
                  updatedOrder = ord;
                }
              }
            }

            json({ message: msg, deliveryNegotiation: conv?.deliveryNegotiation, order: updatedOrder }, 201);
          });
          return;
        }

        if (path === '/users/me/language' && method === 'PATCH') {
          readBody().then((body) => {
            const lang = normalizeChatLang(body?.preferredLanguage);
            (currentUser as any).preferredLanguage = lang;
            json({ id: currentUser.id, preferredLanguage: lang });
          });
          return;
        }

        const chatMsgMatch = path.match(/^\/chat\/conversations\/([^/]+)\/messages$/);
        if (chatMsgMatch && method === 'POST') {
          readBody().then(async (body) => {
            const conv = conversations.find((c) => c.id === chatMsgMatch[1]);
            const content = String(body?.content || '').trim();
            const rawAttachment = typeof body?.attachmentUrl === 'string' ? body.attachmentUrl.trim() : '';

            const isSafeChatImage = (val: string) => {
              if (!val) return true;
              if (val.startsWith('/api/uploads/local/chat/')) return !val.includes('..');
              if (val.startsWith('https://')) return !val.toLowerCase().includes('.svg');
              return /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(val);
            };

            if (!isSafeChatImage(rawAttachment)) {
              return json({ statusCode: 400, message: 'Format de photo non autorisé dans le chat.' }, 400);
            }
            if (!content && !rawAttachment) {
              return json({ statusCode: 400, message: 'Écrivez un message ou joignez une photo.' }, 400);
            }

            const sourceLanguage = body?.senderLanguage ? normalizeChatLang(body.senderLanguage) : 'fr';
            const explicitTarget =
              body?.targetLanguage && body.targetLanguage !== 'auto'
                ? normalizeChatLang(body.targetLanguage)
                : null;
            const inferredTarget =
              explicitTarget ||
              (sourceLanguage !== 'fr'
                ? 'fr'
                : conv?.partnerLanguage && conv.partnerLanguage !== 'fr'
                ? normalizeChatLang(conv.partnerLanguage)
                : null);

            const translations: Record<string, string> = {};
            let translationEngine: string | undefined;
            let translationModel: string | undefined;
            let detectedSource = sourceLanguage;

            if (body?.autoTranslate !== false && content && inferredTarget && inferredTarget !== sourceLanguage) {
              try {
                const tr = await Promise.race([
                  translateChatTextHybrid({
                    text: content,
                    sourceLanguage: body?.senderLanguage ? sourceLanguage : 'auto',
                    targetLanguage: inferredTarget,
                    preferredModel: body?.preferredModel,
                  }),
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), 4500)),
                ]);
                if (tr && tr.translatedText) {
                  detectedSource = tr.detectedLanguage;
                  if (tr.detectedLanguage !== inferredTarget) {
                    translations[inferredTarget] = tr.translatedText;
                    translationEngine = tr.engine;
                    translationModel = tr.model || undefined;
                  }
                }
              } catch {
                // Deliver message even if AI engine is unavailable
              }
            }

            if (conv && detectedSource !== 'fr' && !conv.partnerLanguage) {
              conv.partnerLanguage = detectedSource;
            }

            const msg = {
              id: `m-${Date.now()}`,
              conversationId: chatMsgMatch[1],
              senderId: currentUser.id,
              content,
              attachmentUrl: rawAttachment || undefined,
              sourceLanguage: detectedSource,
              translations: Object.keys(translations).length > 0 ? translations : undefined,
              translationEngine,
              translationModel,
              createdAt: new Date().toISOString(),
            };
            if (conv) conv.messages.push(msg);
            json(msg, 201);
          });
          return;
        }

        const chatMsgTranslateMatch = path.match(/^\/chat\/messages\/([^/]+)\/translate$/);
        if (chatMsgTranslateMatch && method === 'POST') {
          readBody().then(async (body) => {
            try {
              const targetLang = normalizeChatLang(body?.targetLanguage);
              let foundMsg: any = null;
              for (const c of conversations) {
                const match = (c.messages || []).find((m: any) => m.id === chatMsgTranslateMatch[1]);
                if (match) {
                  foundMsg = match;
                  break;
                }
              }
              if (!foundMsg) return json({ message: 'Message introuvable' }, 404);
              if (foundMsg.translations?.[targetLang]) {
                return json({
                  ...foundMsg,
                  translatedText: foundMsg.translations[targetLang],
                  targetLanguage: targetLang,
                  cached: true,
                });
              }

              const tr = await translateChatTextHybrid({
                text: foundMsg.content,
                sourceLanguage: 'auto',
                targetLanguage: targetLang,
                preferredModel: body?.preferredModel,
              });
              foundMsg.sourceLanguage = tr.detectedLanguage;
              if (tr.detectedLanguage !== targetLang) {
                foundMsg.translations = {
                  ...(foundMsg.translations || {}),
                  [targetLang]: tr.translatedText,
                };
              }
              json({
                ...foundMsg,
                translatedText: tr.translatedText,
                targetLanguage: targetLang,
                translationEngine: tr.engine,
                translationModel: tr.model,
                cached: false,
              });
            } catch (err: any) {
              json({ message: err?.message || 'Traduction indisponible' }, err?.statusCode || 502);
            }
          });
          return;
        }

        // --- ASSISTANT IA HYBRIDE (routes HTTP utilisant les helpers déclarés plus haut) ---
        if (path === '/assistant/status' && method === 'GET') {
          const sp = new URL(url, 'http://localhost').searchParams;
          getAiStatus(sp.get('preferredModel') || undefined)
            .then(({ cfg: _cfg, ...publicStatus }) => json(publicStatus))
            .catch((err) => json({ message: err?.message || 'Erreur détection IA' }, 500));
          return;
        }

        if (path === '/assistant/settings' && method === 'GET') {
          return json(aiSettings);
        }

        if (path === '/assistant/settings' && method === 'PUT') {
          readBody().then((body) => {
            aiSettings = {
              autoMessagesEnabled:
                body.autoMessagesEnabled !== undefined
                  ? Boolean(body.autoMessagesEnabled)
                  : aiSettings.autoMessagesEnabled,
              autoMessagesTone: ['WARM', 'FORMAL', 'CONCISE'].includes(body.autoMessagesTone)
                ? body.autoMessagesTone
                : aiSettings.autoMessagesTone,
              updatedAt: new Date().toISOString(),
            };
            json(aiSettings);
          });
          return;
        }

        if (path === '/assistant/history' && method === 'GET') {
          const sp = new URL(url, 'http://localhost').searchParams;
          const roleCtx = ['CLIENT', 'VENDOR', 'ADMIN'].includes(sp.get('roleContext') || '')
            ? String(sp.get('roleContext'))
            : 'CLIENT';
          return json({
            sessionId: `sess-${roleCtx.toLowerCase()}`,
            roleContext: roleCtx,
            messages: assistantHistoryByRole[roleCtx] || [],
          });
        }

        if (path === '/assistant/history' && method === 'DELETE') {
          const sp = new URL(url, 'http://localhost').searchParams;
          const roleCtx = ['CLIENT', 'VENDOR', 'ADMIN'].includes(sp.get('roleContext') || '')
            ? String(sp.get('roleContext'))
            : 'CLIENT';
          assistantHistoryByRole[roleCtx] = [];
          return json({ cleared: true, roleContext: roleCtx });
        }

        if (path === '/assistant/message-logs' && method === 'GET') {
          const sp = new URL(url, 'http://localhost').searchParams;
          const scenario = sp.get('scenario') || 'ALL';
          const channel = sp.get('channel') || 'ALL';
          const filtered = aiMessageLogs.filter((item) => {
            if (scenario !== 'ALL' && item.scenario !== scenario) return false;
            if (channel !== 'ALL' && item.channel !== channel) return false;
            return true;
          });
          const personalizedCount = filtered.filter((i) => i.personalized).length;
          const total = filtered.length;
          const avgLatencyMs =
            total > 0 ? Math.round(filtered.reduce((acc, i) => acc + (i.latencyMs || 0), 0) / total) : 0;
          return json({
            items: filtered.slice(0, 80),
            stats: {
              total,
              personalizedCount,
              fallbackCount: Math.max(0, total - personalizedCount),
              personalizationRate: total > 0 ? Math.round((personalizedCount / total) * 100) : 0,
              avgLatencyMs,
            },
          });
        }

        if (path === '/assistant/chat' && method === 'POST') {
          readBody().then(async (body) => {
            try {
              const userMessage = String(body.message || '').trim();
              if (!userMessage) return json({ message: 'Message requis' }, 400);

              const roleCtx = ['CLIENT', 'VENDOR', 'ADMIN'].includes(body.roleContext) ? body.roleContext : 'CLIENT';
              const roleHint =
                roleCtx === 'ADMIN'
                  ? "L'utilisateur est Super Admin ZandoGo : réponds de façon synthétique et opérationnelle (tarifs, litiges, séquestre, retraits)."
                  : roleCtx === 'VENDOR'
                  ? "L'utilisateur est Vendeur / Agence de Transport ZandoGo : aide-le sur ses fiches produits, variantes, paliers de prix, livraison et retraits."
                  : "L'utilisateur est Client / Visiteur : aide-le à trouver des produits, livres PDF ou agences de transport en RDC et explique le paiement sécurisé.";

              const catNames = categories.map((c) => c.name).join(', ');
              const topOffers = products
                .slice(0, 12)
                .map((p) => `- ${p.title} (${p.productType}, $${p.basePriceUsd}, boutique ${p.store?.storeName || ''})`)
                .join('\n');
              const transportSummary = stores
                .filter((s) => s.isTransportAgency)
                .map((s) => {
                  const routes = (s.transportRoutes || [])
                    .map((r: any) => `${r.originCity} -> ${r.destinationCity} (${r.vehicleMode}, $${r.basePriceUsd})`)
                    .join(' | ');
                  return `- ${s.storeName} (${s.city}): ${routes}`;
                })
                .join('\n');

              const systemInstruction = [
                'Tu es l’Assistant officiel de ZandoGo (place de marché basée à Goma, Nord-Kivu, active dans toute la RDC et ses environs).',
                getLanguageInstruction(body?.language),
                'RÈGLE STRICTE : Ne mentionne JAMAIS de noms techniques internes d’agrégateur tiers ; cite uniquement Airtel Money, Vodacom M-Pesa, Orange Money, MTN MoMo et Visa/Mastercard.',
                `Frais de transaction paiement : ${platformPricing.paymentTransactionFeePercent}% ; frais de retrait vendeur côté plateforme : 0%. Délai de séquestre : ${platformPricing.allowImmediateVendorWithdrawal ? 'Désactivé — versement direct immédiat aux vendeurs dès paiement' : '48h dès le paiement (ou retrait immédiat si autorisé par le Super Admin)'}.`,
                `Catégories actives : ${catNames}`,
                `Catalogue actuel :\n${topOffers}`,
                transportSummary ? `Agences de transport :\n${transportSummary}` : '',
                roleHint,
              ]
                .filter(Boolean)
                .join('\n\n');

              const history = Array.isArray(body.history) && body.history.length > 0
                ? body.history.slice(-8).map((m: any) => ({
                    role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
                    content: String(m.content || ''),
                  }))
                : (assistantHistoryByRole[roleCtx] || []).slice(-8).map((m) => ({
                    role: m.role,
                    content: m.content,
                  }));

              const out = await runHybridAi(
                systemInstruction,
                [...history, { role: 'user', content: userMessage }],
                body.preferredModel,
              );

              if (!assistantHistoryByRole[roleCtx]) assistantHistoryByRole[roleCtx] = [];
              assistantHistoryByRole[roleCtx].push(
                {
                  id: `u-${Date.now()}`,
                  role: 'user',
                  content: userMessage,
                  createdAt: new Date().toISOString(),
                },
                {
                  id: `a-${Date.now() + 1}`,
                  role: 'assistant',
                  content: out.reply,
                  engine: out.engine,
                  model: out.model,
                  createdAt: new Date().toISOString(),
                },
              );
              if (assistantHistoryByRole[roleCtx].length > 60) {
                assistantHistoryByRole[roleCtx] = assistantHistoryByRole[roleCtx].slice(-60);
              }

              json({ ...out, persisted: true });
            } catch (err: any) {
              json(
                { message: err?.message || "Erreur lors du traitement par l'assistant IA." },
                err?.statusCode || 502,
              );
            }
          });
          return;
        }

        if (path === '/assistant/product-description' && method === 'POST') {
          readBody().then(async (body) => {
            try {
              const title = String(body.title || '').trim();
              if (!title) return json({ message: 'Le titre du produit est requis.' }, 400);

              const typeLabel =
                body.productType === 'DIGITAL'
                  ? 'Livre ou Document Numérique PDF (téléchargement instantané après paiement)'
                  : body.productType === 'SERVICE'
                  ? 'Prestation de service ou Transport / Fret national en RDC (tarification au km ou trajet)'
                  : 'Produit physique livré en RDC et environs';

              const systemInstruction =
                'Tu es un expert e-commerce pour le marché congolais (RDC). Rédige une description commerciale claire, rassurante et structurée en français (80 à 140 mots avec 3 à 4 points forts). Retourne uniquement le texte prêt à publier.';
              const prompt = [
                `Rédige la description commerciale pour cette offre ZandoGo :`,
                `- Titre : ${title}`,
                `- Type : ${typeLabel}`,
                body.categoryName ? `- Catégorie : ${body.categoryName}` : '',
                body.audience ? `- Public cible : ${body.audience}` : '',
                body.pricingUnit ? `- Unité de vente : ${body.pricingUnit}` : '',
                body.basePriceUsd ? `- Prix indicatif : $${body.basePriceUsd} USD` : '',
              ]
                .filter(Boolean)
                .join('\n');

              const out = await runHybridAi(
                systemInstruction,
                [{ role: 'user', content: prompt }],
                body.preferredModel,
              );
              json({ description: out.reply, engine: out.engine, model: out.model });
            } catch (err: any) {
              json(
                { message: err?.message || "Impossible de générer la description IA." },
                err?.statusCode || 502,
              );
            }
          });
          return;
        }

        const analyzeDisputeMatch = path.match(/^\/assistant\/disputes\/([^/]+)\/analyze$/);
        if (analyzeDisputeMatch && method === 'POST') {
          readBody().then(async (body) => {
            try {
              const dispute = disputes.find((d) => d.id === analyzeDisputeMatch[1]);
              if (!dispute) return json({ message: 'Litige introuvable' }, 404);

              const st = await getAiStatus(body?.preferredModel);
              if (!st.available || !st.activeModel) {
                return json(
                  { message: "Aucun modèle IA détecté (Ollama local ou clé cloud) pour analyser ce litige." },
                  503,
                );
              }

              const dossierPrompt = [
                `Analyse ce litige ZandoGo pour aider le Super Admin à décider :`,
                `- Commande : ${dispute.orderNumber}`,
                `- Montant sous séquestre : ${dispute.amountUsd} USD`,
                `- Acheteur : ${dispute.buyerName}`,
                `- Boutique : ${dispute.storeName}`,
                `- Catégorie : ${dispute.reasonCategory} | Sévérité : ${dispute.severity} | Retraits gelés : ${dispute.payoutFrozen ? 'OUI' : 'NON'}`,
                `- Motif : ${dispute.reason}`,
              ].join('\n');

              if (st.activeEngine === 'gemini' && st.cfg.geminiKey) {
                const ai = new GoogleGenAI({
                  apiKey: st.cfg.geminiKey,
                  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
                });
                const resAi = await ai.models.generateContent({
                  model: st.cfg.cloudModel,
                  contents: dossierPrompt,
                  config: {
                    systemInstruction:
                      "Tu es conseiller d'arbitrage neutre pour ZandoGo. Fournis un résumé objectif, une recommandation parmi RESOLVED_REFUND, RESOLVED_RELEASE ou RESOLVED_PARTIAL, et une note officielle en français.",
                    responseMimeType: 'application/json',
                    responseSchema: {
                      type: Type.OBJECT,
                      properties: {
                        summary: { type: Type.STRING },
                        recommendedDecision: {
                          type: Type.STRING,
                          enum: ['RESOLVED_REFUND', 'RESOLVED_RELEASE', 'RESOLVED_PARTIAL'],
                        },
                        recommendedFreezePayout: { type: Type.BOOLEAN },
                        draftResolutionNote: { type: Type.STRING },
                      },
                      required: [
                        'summary',
                        'recommendedDecision',
                        'recommendedFreezePayout',
                        'draftResolutionNote',
                      ],
                    },
                  },
                });
                const parsed = JSON.parse((resAi.text || '{}').trim());
                return json({ ...parsed, engine: 'gemini', model: st.cfg.cloudModel });
              }

              const sys =
                "Tu es conseiller d'arbitrage neutre. Réponds STRICTEMENT en JSON valide avec les clés: summary (string), recommendedDecision ('RESOLVED_REFUND' | 'RESOLVED_RELEASE' | 'RESOLVED_PARTIAL'), recommendedFreezePayout (boolean), draftResolutionNote (string en français).";
              const out = await runHybridAi(sys, [{ role: 'user', content: dossierPrompt }], body?.preferredModel);
              const match = out.reply.match(/\{[\s\S]*\}/);
              if (match) {
                try {
                  const parsed = JSON.parse(match[0]);
                  return json({
                    summary: String(parsed.summary || out.reply),
                    recommendedDecision: ['RESOLVED_REFUND', 'RESOLVED_RELEASE', 'RESOLVED_PARTIAL'].includes(
                      parsed.recommendedDecision,
                    )
                      ? parsed.recommendedDecision
                      : 'RESOLVED_PARTIAL',
                    recommendedFreezePayout: Boolean(parsed.recommendedFreezePayout),
                    draftResolutionNote: String(parsed.draftResolutionNote || parsed.summary || out.reply),
                    engine: out.engine,
                    model: out.model,
                  });
                } catch {
                  // fall through to structured text wrapping
                }
              }
              return json({
                summary: out.reply,
                recommendedDecision: dispute.severity === 'HIGH' ? 'RESOLVED_REFUND' : 'RESOLVED_PARTIAL',
                recommendedFreezePayout: dispute.severity === 'HIGH',
                draftResolutionNote: out.reply.slice(0, 280),
                engine: out.engine,
                model: out.model,
              });
            } catch (err: any) {
              json(
                { message: err?.message || "Erreur lors de l'analyse du litige." },
                err?.statusCode || 502,
              );
            }
          });
          return;
        }

        if (path === '/assistant/smart-search' && method === 'POST') {
          readBody().then(async (body) => {
            try {
              const userQuery = String(body?.query || '').trim();
              if (userQuery.length < 2) {
                return json({ message: 'Saisissez au moins 2 caractères pour la recherche IA.' }, 400);
              }

              const st = await getAiStatus(body?.preferredModel);
              if (!st.available || !st.activeModel) {
                return json(
                  { message: "Aucun modèle IA détecté (Ollama local ou clé cloud) pour cette recherche." },
                  503,
                );
              }

              const validCatIds = new Set(categories.map((c) => c.id));
              const catCatalog = categories.map((c) => `${c.id} => ${c.name}`).join('\n');
              const prodCatalog = products
                .slice(0, 25)
                .map((p) => `- ${p.title} ($${Number(p.basePriceUsd).toFixed(2)}, ${p.productType})`)
                .join('\n');

              const prompt = [
                `Requête visiteur en langage naturel : "${userQuery}"`,
                `Catégories disponibles (ID => Nom) :\n${catCatalog}`,
                `Exemples d'offres :\n${prodCatalog}`,
                `Extrais les filtres adaptés pour ZandoGo.`,
                `Règles : searchQuery doit contenir uniquement 0 à 3 mots-clés essentiels pour le filtre texte (ou "" si le filtre par type/catégorie/prix suffit) ; maxPriceUsd est un nombre positif si un budget maximum est mentionné, sinon null ; transportOnly = true uniquement si la recherche porte sur un transporteur, déménagement, colis ou trajet.`,
              ].join('\n\n');

              const sanitize = (raw: any, engine: 'ollama' | 'gemini', model: string) => {
                const productType = ['ALL', 'PHYSICAL', 'DIGITAL', 'SERVICE'].includes(raw?.productType)
                  ? raw.productType
                  : 'ALL';
                const audience = ['ALL', 'WOMEN', 'MEN', 'PRO'].includes(raw?.audience) ? raw.audience : 'ALL';
                const rawCat = typeof raw?.categoryId === 'string' ? raw.categoryId : 'ALL';
                const categoryId = rawCat !== 'ALL' && validCatIds.has(rawCat) ? rawCat : 'ALL';
                const maxPriceNum =
                  raw?.maxPriceUsd !== null && raw?.maxPriceUsd !== undefined && Number(raw.maxPriceUsd) > 0
                    ? Number(raw.maxPriceUsd)
                    : null;
                return {
                  searchQuery: typeof raw?.searchQuery === 'string' ? raw.searchQuery.trim().slice(0, 80) : '',
                  productType,
                  audience,
                  maxPriceUsd: maxPriceNum,
                  transportOnly: Boolean(raw?.transportOnly),
                  categoryId,
                  explanation:
                    typeof raw?.explanation === 'string' && raw.explanation.trim()
                      ? raw.explanation.trim()
                      : 'Filtres intelligents appliqués à votre recherche.',
                  engine,
                  model,
                };
              };

              if (st.activeEngine === 'gemini' && st.cfg.geminiKey) {
                const ai = new GoogleGenAI({
                  apiKey: st.cfg.geminiKey,
                  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
                });
                const resAi = await ai.models.generateContent({
                  model: st.cfg.cloudModel,
                  contents: prompt,
                  config: {
                    systemInstruction:
                      'Tu es le moteur de recherche sémantique ZandoGo. Convertis la requête en filtres catalogue JSON précis et rédige une courte explication en français.',
                    responseMimeType: 'application/json',
                    responseSchema: {
                      type: Type.OBJECT,
                      properties: {
                        searchQuery: { type: Type.STRING },
                        productType: { type: Type.STRING, enum: ['ALL', 'PHYSICAL', 'DIGITAL', 'SERVICE'] },
                        audience: { type: Type.STRING, enum: ['ALL', 'WOMEN', 'MEN', 'PRO'] },
                        maxPriceUsd: { type: Type.NUMBER, nullable: true },
                        transportOnly: { type: Type.BOOLEAN },
                        categoryId: { type: Type.STRING },
                        explanation: { type: Type.STRING },
                      },
                      required: [
                        'searchQuery',
                        'productType',
                        'audience',
                        'transportOnly',
                        'categoryId',
                        'explanation',
                      ],
                    },
                  },
                });
                const parsed = JSON.parse((resAi.text || '{}').trim());
                return json(sanitize(parsed, 'gemini', st.cfg.cloudModel));
              }

              const localSys =
                "Tu es le moteur de recherche ZandoGo. Réponds STRICTEMENT en JSON valide sans texte autour avec les clés: searchQuery (string, 0-3 mots), productType ('ALL'|'PHYSICAL'|'DIGITAL'|'SERVICE'), audience ('ALL'|'WOMEN'|'MEN'|'PRO'), maxPriceUsd (number ou null), transportOnly (boolean), categoryId (un ID exact de la liste ou 'ALL'), explanation (courte phrase en français).";
              const out = await runHybridAi(localSys, [{ role: 'user', content: prompt }], body?.preferredModel);
              const match = out.reply.match(/\{[\s\S]*\}/);
              if (match) {
                try {
                  const parsed = JSON.parse(match[0]);
                  return json(sanitize(parsed, out.engine, out.model));
                } catch {
                  // fallback below
                }
              }
              return json(
                sanitize(
                  {
                    searchQuery: userQuery.split(/\s+/).slice(0, 3).join(' '),
                    productType: /pdf|livre|manuel|guide/i.test(userQuery)
                      ? 'DIGITAL'
                      : /transport|fret|colis|service/i.test(userQuery)
                      ? 'SERVICE'
                      : 'ALL',
                    audience: 'ALL',
                    maxPriceUsd: null,
                    transportOnly: /transport|agence|fret|livreur/i.test(userQuery),
                    categoryId: 'ALL',
                    explanation: 'Recherche textuelle appliquée au catalogue ZandoGo.',
                  },
                  out.engine,
                  out.model,
                ),
              );
            } catch (err: any) {
              json(
                { message: err?.message || "Erreur lors de la recherche intelligente IA." },
                err?.statusCode || 502,
              );
            }
          });
          return;
        }

        if (path === '/assistant/suggest-reply' && method === 'POST') {
          readBody().then(async (body) => {
            try {
              const msgs = Array.isArray(body?.messages) ? body.messages : [];
              const historyLines = msgs
                .slice(-6)
                .map((m: any) => `- ${m.sender || 'Interlocuteur'} : ${m.content || ''}`)
                .join('\n');

              const isDelivery = body?.conversationType === 'CUSTOMER_DELIVERY';
              const systemInstruction = [
                'Tu es un assistant de messagerie commerciale pour ZandoGo (Goma & RDC).',
                `${getLanguageInstruction(body?.language)} Rédige une suggestion de réponse courte, polie, naturelle et prête à envoyer (1 à 3 phrases max).`,
                'Ne mets pas de guillemets autour de la réponse, pas de crochets [Nom], et reste pragmatique sur les prix, délais ou points de repère Google Maps.',
              ].join(' ');

              const prompt = [
                `Contexte de la discussion : ${isDelivery ? 'Négociation course / livraison avec coursier' : 'Discussion devis / négociation prix avec vendeur'}`,
                body?.conversationTitle ? `- Interlocuteur : ${body.conversationTitle}` : '',
                body?.productTitle ? `- Produit / Service : ${body.productTitle}` : '',
                body?.productPriceUsd ? `- Prix affiché : $${body.productPriceUsd} USD` : '',
                body?.distanceKm ? `- Distance GPS calculée : ${body.distanceKm} km` : '',
                isDelivery ? `- Localisation Google Maps partagée : ${body?.hasClientLocation ? 'Oui' : 'Pas encore'}` : '',
                body?.deliveryProposedFeeUsd ? `- Tarif course en discussion : $${body.deliveryProposedFeeUsd} USD` : '',
                `Derniers messages :\n${historyLines || 'Aucun message précédent.'}`,
                `Propose un message court à envoyer par l'utilisateur.`,
              ]
                .filter(Boolean)
                .join('\n');

              const out = await runHybridAi(systemInstruction, [{ role: 'user', content: prompt }], body?.preferredModel);
              const suggestion = out.reply.replace(/^["«\s]+|["»\s]+$/g, '').trim() || out.reply;
              json({ suggestion, engine: out.engine, model: out.model });
            } catch (err: any) {
              json(
                { message: err?.message || "Impossible de générer une suggestion de réponse." },
                err?.statusCode || 502,
              );
            }
          });
          return;
        }

        if (path === '/assistant/translate' && method === 'POST') {
          readBody().then(async (body) => {
            try {
              const out = await translateChatTextHybrid({
                text: String(body?.text || ''),
                sourceLanguage: body?.sourceLanguage || 'auto',
                targetLanguage: String(body?.targetLanguage || 'fr'),
                preferredModel: body?.preferredModel,
              });
              json(out);
            } catch (err: any) {
              json(
                { message: err?.message || "Impossible de traduire ce message." },
                err?.statusCode || 502,
              );
            }
          });
          return;
        }

        // --- AFRICA'S TALKING SMS CALLBACKS & BULK SMS ---
        if (path === '/sms/callbacks/delivery-reports' && method === 'POST') {
          readBody().then((body) => {
            const entry = {
              action: 'SMS_DELIVERY_REPORT',
              id: body.id || `dlr-${Date.now()}`,
              status: body.status || 'Success',
              phoneNumber: body.phoneNumber || '',
              networkCode: body.networkCode || '',
              failureReason: body.failureReason || undefined,
              retryCount: body.retryCount ? Number(body.retryCount) : undefined,
              createdAt: new Date().toISOString(),
            };
            smsCallbackLogs.unshift(entry);
            json({ received: true, ...entry });
          });
          return;
        }
        if (path === '/sms/callbacks/incoming-messages' && method === 'POST') {
          readBody().then((body) => {
            const from = String(body.from || '').trim();
            const text = String(body.text || '').trim();
            const autoOptOut = ['STOP', 'ARRET', 'ARRÊT', 'UNSUBSCRIBE'].includes(text.toUpperCase());
            if (autoOptOut && from) smsOptOuts.add(from);
            const entry = {
              action: 'SMS_INCOMING_MESSAGE',
              id: body.id || `in-${Date.now()}`,
              from,
              to: body.to || '',
              text,
              linkId: body.linkId || undefined,
              autoOptOut,
              createdAt: new Date().toISOString(),
            };
            smsCallbackLogs.unshift(entry);
            json({ received: true, ...entry });
          });
          return;
        }
        if (path === '/sms/callbacks/opt-out' && method === 'POST') {
          readBody().then((body) => {
            const phoneNumber = String(body.phoneNumber || '').trim();
            if (phoneNumber) smsOptOuts.add(phoneNumber);
            const entry = {
              action: 'SMS_BULK_OPT_OUT',
              senderId: body.senderId || 'ZandoGo',
              phoneNumber,
              createdAt: new Date().toISOString(),
            };
            smsCallbackLogs.unshift(entry);
            json({ received: true, ...entry });
          });
          return;
        }
        if (path === '/sms/callbacks/subscriptions' && method === 'POST') {
          readBody().then((body) => {
            const entry = {
              action: 'SMS_SUBSCRIPTION_UPDATE',
              phoneNumber: body.phoneNumber || '',
              shortCode: body.shortCode || '',
              keyword: body.keyword || '',
              updateType: body.updateType || 'addition',
              createdAt: new Date().toISOString(),
            };
            smsCallbackLogs.unshift(entry);
            json({ received: true, ...entry });
          });
          return;
        }
        // --- VENDOR STAFF ---
        const vendorStaffListMatch = path.match(/^\/vendors\/stores\/([^/]+)\/staff$/);
        if (vendorStaffListMatch && method === 'GET') {
          return json(storeStaffMap[vendorStaffListMatch[1]] || []);
        }
        if (vendorStaffListMatch && method === 'POST') {
          readBody().then((body) => {
            const sId = vendorStaffListMatch[1];
            const clean = String(body.identifier || '').trim();
            if (!clean) {
              return json({ statusCode: 400, message: 'Email ou numéro de téléphone requis.' }, 400);
            }
            const list = (storeStaffMap[sId] = storeStaffMap[sId] || []);
            const member = {
              userId: `usr-staff-${Date.now()}`,
              fullName: clean.includes('@') ? clean.split('@')[0] : `Collaborateur ${clean.slice(-4)}`,
              email: clean.includes('@') ? clean : undefined,
              phone: !clean.includes('@') ? clean : undefined,
              role: 'VENDOR_STAFF',
              status: 'ACTIVE',
              createdAt: new Date().toISOString(),
            };
            list.push(member);
            json(member, 201);
          });
          return;
        }
        const vendorStaffDeleteMatch = path.match(/^\/vendors\/stores\/([^/]+)\/staff\/([^/]+)$/);
        if (vendorStaffDeleteMatch && method === 'DELETE') {
          const [, sId, mId] = vendorStaffDeleteMatch;
          storeStaffMap[sId] = (storeStaffMap[sId] || []).filter((m) => m.userId !== mId);
          return json({ removed: true, memberUserId: mId });
        }

        // --- AD CAMPAIGNS ---
        if (path === '/ads/campaigns/mine' && method === 'GET') {
          return json(adCampaigns);
        }
        if (path === '/ads/campaigns' && method === 'POST') {
          readBody().then((body) => {
            const camp = {
              id: `ad-${Date.now()}`,
              advertiserId: currentUser.id,
              productId: body.productId || null,
              type: body.type || 'SPONSORED_PRODUCT',
              costModel: body.costModel || 'CPC',
              budgetAmount: Number(body.budgetAmount || 15),
              currency: body.currency || 'USD',
              startAt: body.startAt || new Date().toISOString(),
              endAt: body.endAt || new Date(Date.now() + 7 * 86400_000).toISOString(),
              status: 'DRAFT',
              impressions: 0,
              clicks: 0,
              createdAt: new Date().toISOString(),
            };
            adCampaigns.unshift(camp);
            json(camp, 201);
          });
          return;
        }
        const adPayMatch = path.match(/^\/ads\/campaigns\/([^/]+)\/pay$/);
        if (adPayMatch && method === 'POST') {
          readBody().then((body) => {
            const camp = adCampaigns.find((c) => c.id === adPayMatch[1]);
            if (!camp) return json({ statusCode: 404, message: 'Campagne introuvable.' }, 404);
            camp.status = 'ACTIVE';
            if (camp.productId) {
              const p = products.find((item) => item.id === camp.productId);
              if (p) {
                p.isFeatured = true;
                p.boostedUntil = camp.endAt;
              }
            }
            json({
              method: body.methodCode || 'MOBILE_MONEY_MPESA',
              paymentRef: `ZG-AD-${Date.now().toString().slice(-6)}`,
              status: 'ACTIVE',
              campaignId: camp.id,
            });
          });
          return;
        }
        const adStatsMatch = path.match(/^\/ads\/campaigns\/([^/]+)\/stats$/);
        if (adStatsMatch && method === 'GET') {
          const camp = adCampaigns.find((c) => c.id === adStatsMatch[1]);
          if (!camp) return json({ statusCode: 404, message: 'Campagne introuvable.' }, 404);
          const impressions = camp.impressions ?? 0;
          const clicks = camp.clicks ?? 0;
          return json({
            campaign: camp,
            impressions,
            clicks,
            ctr: impressions > 0 ? (clicks / impressions) * 100 : 0,
          });
        }

        if (path === '/sms/bulk' && method === 'POST') {
          readBody().then((body) => {
            const requested: string[] = Array.isArray(body.phoneNumbers) ? body.phoneNumbers : [];
            const allowed = requested.filter((num) => !smsOptOuts.has(String(num).trim()));
            const skippedOptOutCount = requested.length - allowed.length;
            allowed.forEach((num, idx) => {
              smsCallbackLogs.unshift({
                id: `sms-log-${Date.now()}-${idx}`,
                eventType: 'BULK_OUTBOUND',
                phoneNumber: num,
                status: 'Success',
                message: String(body.message || ''),
                receivedAt: new Date().toISOString(),
              });
            });
            json({
              sent: allowed.length > 0,
              provider: 'AFRICASTALKING',
              totalRequested: requested.length,
              sentCount: allowed.length,
              skippedOptOutCount,
              summary: `Sent to ${allowed.length}/${requested.length}`,
              summaryMessage: `Sent to ${allowed.length}/${requested.length}`,
              recipients: allowed.map((num, idx) => ({
                number: num,
                statusCode: 101,
                status: 'Success',
                messageId: `ATPid_Dev_${Date.now()}_${idx}`,
                accepted: true,
              })),
            });
          });
          return;
        }
        if (path === '/sms/inbox' && method === 'GET') {
          return json(smsInboxMessages);
        }
        if (path === '/sms/opt-outs' && method === 'GET') {
          return json(Array.from(smsOptOuts));
        }
        if (path === '/sms/callbacks/logs' && method === 'GET') {
          return json(smsCallbackLogs.slice(0, 50));
        }

        // --- REAL-TIME PRESENCE & VISITORS ---
        if (path === '/presence/heartbeat' && method === 'POST') {
          readBody().then((body) => {
            prunePresence();
            const now = Date.now();
            const visitorId = String(body?.visitorId || `vis-${now}`).trim().slice(0, 64);
            const currentPath = sanitizeMockPath(body?.currentPath);
            const authHeader = String(req.headers.authorization || '');
            const isAuthenticated = authHeader.startsWith('Bearer ') && authHeader.length > 10;

            if (isAuthenticated) {
              presenceVisitors.delete(visitorId);
              const roles = (currentUser.roles || []).map((r: any) => String(r.role || r));
              const primaryRole = resolveMockPrimaryRole(roles);
              const existing = presenceUsers.get(currentUser.id);
              if (existing) {
                existing.visitorIds.add(visitorId);
                existing.currentPath = currentPath;
                existing.lastSeenAt = now;
                existing.fullName = currentUser.fullName;
                existing.roles = roles;
                existing.primaryRole = primaryRole;
              } else {
                presenceUsers.set(currentUser.id, {
                  userId: currentUser.id,
                  fullName: currentUser.fullName,
                  email: currentUser.email || null,
                  roles,
                  primaryRole,
                  visitorIds: new Set([visitorId]),
                  currentPath,
                  channel: 'HTTP',
                  connectedSince: new Date(now).toISOString(),
                  lastSeenAt: now,
                });
              }
              presenceRecentlyOffline.delete(currentUser.id);
              presenceLastSeen.set(currentUser.id, now);
              return json({
                userId: currentUser.id,
                isOnline: true,
                lastSeenAt: new Date(now).toISOString(),
              });
            }

            const existingVisitor = presenceVisitors.get(visitorId);
            const uaSummary = summarizeMockUa(String(req.headers['user-agent'] || ''));
            if (existingVisitor) {
              if (existingVisitor.currentPath !== currentPath) {
                existingVisitor.pageViews += 1;
              }
              existingVisitor.currentPath = currentPath;
              existingVisitor.lastSeenAt = now;
              if (uaSummary !== 'Navigateur Web') existingVisitor.userAgentSummary = uaSummary;
            } else {
              presenceVisitors.set(visitorId, {
                visitorId,
                currentPath,
                userAgentSummary: uaSummary,
                startedAt: new Date(now).toISOString(),
                lastSeenAt: now,
                pageViews: 1,
              });
            }
            return json({
              isOnline: true,
              lastSeenAt: new Date(now).toISOString(),
            });
          });
          return;
        }

        if (path === '/presence/leave' && method === 'POST') {
          readBody().then((body) => {
            const visitorId = String(body?.visitorId || '').trim().slice(0, 64);
            if (visitorId) {
              presenceVisitors.delete(visitorId);
            }
            const authHeader = String(req.headers.authorization || '');
            const isAuthenticated = authHeader.startsWith('Bearer ') && authHeader.length > 10;
            const now = Date.now();
            for (const [userId, session] of presenceUsers.entries()) {
              const matchesUser = isAuthenticated && userId === currentUser.id;
              const matchesVisitor = Boolean(visitorId && session.visitorIds.has(visitorId));
              if (matchesUser || matchesVisitor) {
                if (visitorId) session.visitorIds.delete(visitorId);
                if (session.visitorIds.size === 0 || matchesUser) {
                  presenceUsers.delete(userId);
                  presenceLastSeen.set(userId, now);
                  presenceRecentlyOffline.set(userId, {
                    userId,
                    fullName: session.fullName,
                    primaryRole: session.primaryRole,
                    lastSeenAt: now,
                  });
                }
              }
            }
            return json({ ok: true });
          });
          return;
        }

        if (path === '/presence/users' && method === 'GET') {
          const searchParams = new URL(url, 'http://localhost').searchParams;
          const rawIds = (searchParams.get('ids') || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 50);
          const users: Record<string, { isOnline: boolean; lastSeenAt: string | null }> = {};
          for (const id of rawIds) {
            users[id] = getMockUserPresence(id);
          }
          return json({ users });
        }

        if (path === '/presence/admin/live' && method === 'GET') {
          const authHeader = String(req.headers.authorization || '');
          const isAuthenticated = authHeader.startsWith('Bearer ') && authHeader.length > 10;
          const userRoles = (currentUser.roles || []).map((r: any) => String(r.role || r));
          if (!isAuthenticated || (!userRoles.includes('ADMIN') && !userRoles.includes('SUPER_ADMIN'))) {
            return json({ statusCode: 403, message: 'Accès réservé aux administrateurs.' }, 403);
          }
          return json(getMockAdminPresenceSnapshot());
        }

        if (method === 'GET') {
          return json(path.endsWith('s') ? [] : {});
        }
        return json({ success: true, message: 'Opération réussie' });
      });
    },
  };
}

const pwaManifest = {
  id: '/',
  name: 'ZandoGo — Place de Marché RDC & Environs',
  short_name: 'ZandoGo',
  description:
    'Place de marché B2B & B2C en RDC : Mobile Money, cartes bancaires, agences de transport, livres numériques et séquestre garanti.',
  theme_color: '#172320',
  background_color: '#F5F2EB',
  display: 'standalone' as const,
  orientation: 'portrait-primary' as const,
  start_url: '/',
  scope: '/',
  lang: 'fr',
  icons: [
    {
      src: '/pwa-192x192.png',
      sizes: '192x192',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/pwa-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'any',
    },
    {
      src: '/pwa-maskable-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ],
};

function devManifestPlugin(): Plugin {
  const selfUnregisterSw = `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    await self.registration.unregister();
  })());
});
`.trim();

  return {
    name: 'zandogo-dev-manifest',
    apply: 'serve',
    transformIndexHtml(html) {
      if (html.includes('rel="manifest"')) return html;
      return html.replace('</head>', '  <link rel="manifest" href="/manifest.webmanifest" />\n  </head>');
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const cleanUrl = (req.url || '').split('?')[0];
        if (cleanUrl === '/manifest.webmanifest') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(pwaManifest, null, 2));
          return;
        }
        if (cleanUrl === '/@vite-plugin-pwa/pwa-entry-point-loaded') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end('export default function registerDevSW() {}\n');
          return;
        }
        if (cleanUrl === '/dev-sw.js' || cleanUrl === '/sw.js') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(selfUnregisterSw);
          return;
        }
        next();
      });
    },
  };
}

async function isLocalApiReachable(targetUrl: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 350);
    await fetch(`${targetUrl.replace(/\/+$/, '')}/api/categories`, {
      method: 'HEAD',
      signal: controller.signal,
    });
    clearTimeout(timer);
    return true;
  } catch {
    return false;
  }
}

export default defineConfig(async ({ command, mode }) => {
  const configDir = dirname(fileURLToPath(import.meta.url));
  const envDir = command === 'serve' ? resolve(configDir, '../..') : configDir;
  const env = loadEnv(mode, envDir, '');
  const rawApiUrl = (env.VITE_API_URL || '').trim();
  const proxyTarget = (env.VITE_API_PROXY_TARGET || 'http://localhost:3001').trim();
  const isRemoteApiUrl = /^https?:\/\//i.test(rawApiUrl) && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(rawApiUrl);
  const useRealApi =
    isRemoteApiUrl ||
    (Boolean(rawApiUrl) &&
      (command !== 'serve' || (await isLocalApiReachable(proxyTarget))));
  const useMockApi = command === 'serve' && !useRealApi;

  return {
  envDir,
  ...(useMockApi
    ? {
        define: {
          'import.meta.env.VITE_API_URL': 'undefined',
        },
      }
    : {}),
  resolve: {
    dedupe: [
      'react',
      'react-dom',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'react-router',
      'react-router-dom',
      'lucide-react',
      '@stripe/react-stripe-js',
    ],
  },
  optimizeDeps: {
    include: [
      'react',
      'react-dom',
      'react-dom/client',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'react-router-dom',
      'lucide-react',
      'axios',
      'socket.io-client',
      '@stripe/stripe-js',
      '@stripe/react-stripe-js',
    ],
  },
  plugins: [
    tailwindcss(),
    react(),
    ...(useMockApi ? [mockApiPlugin()] : []),
    devManifestPlugin(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: pwaManifest,
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
        navigateFallbackDenylist: [/^\/api\//, /^\/socket\.io\//],
        runtimeCaching: [
          {
            urlPattern: /^\/api\/.*/i,
            handler: 'NetworkOnly',
          },
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'google-fonts-cache',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'gstatic-fonts-cache',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: ({ request }) => request.destination === 'image',
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'zandogo-images-cache',
              expiration: {
                maxEntries: 120,
                maxAgeSeconds: 60 * 60 * 24 * 7,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
      devOptions: {
        // Disabled in dev because vite-plugin-pwa calls import.meta.hot.send() before/without WS when HMR is off
        enabled: false,
      },
    }),
  ],
  build: {
    target: 'es2020',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('react-dom') || id.includes('react-router') || /\/react\//.test(id)) {
            return 'vendor-react';
          }
          if (id.includes('lucide-react')) {
            return 'vendor-icons';
          }
          if (id.includes('@stripe')) {
            return 'vendor-stripe';
          }
          if (id.includes('socket.io-client')) {
            return 'vendor-realtime';
          }
          if (id.includes('axios')) {
            return 'vendor-http';
          }
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: true,
    ...(useRealApi && !isRemoteApiUrl
      ? {
          proxy: {
            '/api': {
              target: proxyTarget,
              changeOrigin: true,
            },
            '/socket.io': {
              target: proxyTarget,
              changeOrigin: true,
              ws: true,
            },
          },
        }
      : {}),
    headers: {
      'Cache-Control': 'no-store',
    },
  },
  };
});
