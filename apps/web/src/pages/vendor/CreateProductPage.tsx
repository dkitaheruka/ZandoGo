import { FormEvent, useEffect, useState, type ChangeEvent } from 'react';
import { useNavigate, useParams, useSearchParams, Link } from 'react-router-dom';
import {
  Package,
  FileText,
  Sparkles,
  ArrowLeft,
  ImagePlus,
  Trash2,
  Plus,
  Palette,
  Layers,
  Route,
  Lock,
  CheckCircle2,
  Upload,
  ChevronLeft,
  ChevronRight,
  Video,
  Camera,
} from 'lucide-react';
import { VendorLayout } from '../../components/vendor/VendorLayout';
import { api, isRealApiMode } from '../../lib/api';
import {
  acceptAttribute,
  dataUrlToFile,
  formatCompressionSummary,
  formatFileSize,
  getFormatLabel,
  readCompressedImageDataUrl,
  readFileAsDataUrl,
  readVideoDurationSeconds,
  uploadFile,
  validateFile,
  type CompressedImageResult,
} from '../../lib/upload';
import type {
  AudienceSegment,
  PlatformPricing,
  PricingUnit,
  ProductType,
  StoreServiceModule,
  VendorStore,
} from '../../lib/types';

interface Category {
  id: string;
  name: string;
}

interface VariantDraft {
  id: string;
  size: string;
  color: string;
  colorHex: string;
  sku: string;
  stockQty: string;
  priceOverride: string;
}

interface PriceTierDraft {
  id: string;
  minQty: string;
  maxQty: string;
  unitPriceUsd: string;
}

const COLOR_PRESETS = [
  { name: 'Noir Ébène', hex: '#172320' },
  { name: 'Vert Sève', hex: '#26735B' },
  { name: 'Or Safran', hex: '#F2B84B' },
  { name: 'Rouge Wax', hex: '#B84C43' },
  { name: 'Bleu Roi', hex: '#1D4ED8' },
  { name: 'Beige Lin', hex: '#D6C7B2' },
  { name: 'Blanc Pur', hex: '#F8FAFC' },
];

type VariantProfile = 'SIMPLE' | 'CLOTHING' | 'SHOES' | 'ELECTRONICS';

const VARIANT_PROFILES: {
  key: VariantProfile;
  label: string;
  hint: string;
  sizeLabel: string;
  sizePlaceholder: string;
  quickPicks: string[];
}[] = [
  {
    key: 'SIMPLE',
    label: 'Sans taille (Appareils / Simple)',
    hint: 'Électroménager, téléphones simples, beauté, alimentation, accessoires…',
    sizeLabel: 'Taille (non requise)',
    sizePlaceholder: 'Laissez vide si non applicable',
    quickPicks: [],
  },
  {
    key: 'CLOTHING',
    label: 'Vêtements (XS → 3XL)',
    hint: 'Habits, pagnes, chemises, robes, vestes…',
    sizeLabel: 'Taille vêtement',
    sizePlaceholder: 'ex: M, XL, Unique',
    quickPicks: ['XS', 'S', 'M', 'L', 'XL', 'XXL', '3XL', 'Unique'],
  },
  {
    key: 'SHOES',
    label: 'Chaussures (Pointures 28 → 46)',
    hint: 'Baskets, souliers, sandales, bottes (pointures EU)',
    sizeLabel: 'Pointure (EU)',
    sizePlaceholder: 'ex: 41, 42, 38',
    quickPicks: ['28', '30', '32', '34', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45', '46'],
  },
  {
    key: 'ELECTRONICS',
    label: 'Appareils & Tech (Go, Pouces…)',
    hint: 'Smartphones, PC, TV, groupes, frigos (capacité optionnelle)',
    sizeLabel: 'Capacité / Format (optionnel)',
    sizePlaceholder: 'ex: 128 Go, 43", 200L (ou vide)',
    quickPicks: ['64 Go', '128 Go', '256 Go', '512 Go', '1 To', '32"', '43"', '55"'],
  },
];

function detectVariantProfileFromCategory(categoryName?: string): VariantProfile {
  const n = (categoryName || '').toLowerCase();
  if (/chaussure|soulier|basket|sandale|botte|shoe/.test(n)) return 'SHOES';
  if (/électron|electron|appareil|téléphone|telephone|informatique|tech|tv|audio|ménager|menager/.test(n)) {
    return 'SIMPLE';
  }
  if (/mode|vêtement|vetement|habit|pagne|textile|fashion|couture/.test(n)) return 'CLOTHING';
  return 'SIMPLE';
}

export function CreateProductPage() {
  const { storeId = 'store-1' } = useParams<{ storeId: string }>();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [categories, setCategories] = useState<Category[]>([]);
  const [storeInfo, setStoreInfo] = useState<VendorStore | null>(null);
  const [pricing, setPricing] = useState<PlatformPricing | null>(null);
  const [activatingService, setActivatingService] = useState<StoreServiceModule | null>(null);
  const [activationMessage, setActivationMessage] = useState<string | null>(null);
  const [newCategoryOpen, setNewCategoryOpen] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [creatingCategory, setCreatingCategory] = useState(false);

  const requestedType = searchParams.get('type') as ProductType | null;
  const [productType, setProductType] = useState<ProductType>(
    requestedType && ['PHYSICAL', 'DIGITAL', 'SERVICE'].includes(requestedType) ? requestedType : 'PHYSICAL',
  );
  const [pricingUnit, setPricingUnit] = useState<PricingUnit>('UNIT');
  const [audience, setAudience] = useState<AudienceSegment>('UNISEX');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [basePriceUsd, setBasePriceUsd] = useState('');
  const [stockQty, setStockQty] = useState('10');
  const [lowStockThreshold, setLowStockThreshold] = useState('5');
  const [digitalFileName, setDigitalFileName] = useState('');
  const [digitalFileSize, setDigitalFileSize] = useState('15 Mo');
  const [digitalFileDataUrl, setDigitalFileDataUrl] = useState<string>('');
  const [digitalFileObj, setDigitalFileObj] = useState<File | null>(null);
  const [digitalFileUrl, setDigitalFileUrl] = useState('');
  const [serviceDuration, setServiceDuration] = useState('');
  const [fulfillmentDetails, setFulfillmentDetails] = useState('');

  const [uploadedImages, setUploadedImages] = useState<
    { name: string; dataUrl: string; label: string; stats?: CompressedImageResult }[]
  >([]);
  const [imageUploadError, setImageUploadError] = useState<string | null>(null);
  const [uploadedVideo, setUploadedVideo] = useState<{
    name: string;
    dataUrl: string;
    durationSec: number;
    file?: File;
  } | null>(null);
  const [videoUploadError, setVideoUploadError] = useState<string | null>(null);

  const [variantProfile, setVariantProfile] = useState<VariantProfile>('SIMPLE');
  const [profileManuallyChosen, setProfileManuallyChosen] = useState(false);

  const [variants, setVariants] = useState<VariantDraft[]>([
    { id: 'v-1', size: '', color: '', colorHex: '', sku: '', stockQty: '10', priceOverride: '' },
  ]);

  const [priceTiers, setPriceTiers] = useState<PriceTierDraft[]>([
    { id: 't-1', minQty: '1', maxQty: '4', unitPriceUsd: '' },
    { id: 't-2', minQty: '5', maxQty: '19', unitPriceUsd: '' },
  ]);

  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [aiGenerating, setAiGenerating] = useState(false);
  const [aiStatusNote, setAiStatusNote] = useState<string | null>(null);

  async function handleGenerateDescription() {
    if (!title.trim()) {
      setAiStatusNote('Saisissez d’abord le titre de votre offre pour générer la description.');
      return;
    }
    setAiGenerating(true);
    setAiStatusNote(null);
    try {
      const selectedCat = categories.find((c) => c.id === categoryId)?.name;
      const { data } = await api.post<{ description: string }>(
        '/assistant/product-description',
        {
          title: title.trim(),
          productType,
          categoryName: selectedCat,
          audience,
          pricingUnit,
          basePriceUsd: basePriceUsd || undefined,
        },
      );
      setDescription(data.description);
      setAiStatusNote('Description générée. Relisez-la avant de publier votre offre.');
    } catch (err: any) {
      setAiStatusNote(
        err?.response?.data?.message ||
          "Assistant momentanément indisponible. Réessayez dans quelques instants.",
      );
    } finally {
      setAiGenerating(false);
    }
  }

  useEffect(() => {
    api.get<Category[]>('/categories').then(({ data }) => {
      setCategories(data || []);
      if (data && data[0]) {
        setCategoryId(data[0].id);
        const detected = detectVariantProfileFromCategory(data[0].name);
        setVariantProfile(detected);
        if (detected === 'CLOTHING') {
          setVariants([{ id: 'v-1', size: 'M', color: '', colorHex: '', sku: '', stockQty: '10', priceOverride: '' }]);
        } else if (detected === 'SHOES') {
          setVariants([{ id: 'v-1', size: '41', color: '', colorHex: '', sku: '', stockQty: '10', priceOverride: '' }]);
        }
      }
    });
    api
      .get<VendorStore>(`/vendors/stores/${storeId}`)
      .then(({ data }) => {
        if (data) {
          setStoreInfo(data);
          const enabled: StoreServiceModule[] = data.enabledServices?.length
            ? data.enabledServices
            : ['PHYSICAL'];
          if (!requestedType && enabled.length > 0 && !enabled.includes(productType)) {
            setProductType(enabled[0]);
          }
        }
      })
      .catch(() => {});
    api
      .get<PlatformPricing>('/platform/pricing')
      .then(({ data }) => {
        if (data) setPricing(data);
      })
      .catch(() => {});
  }, [storeId]);

  useEffect(() => {
    if (productType === 'PHYSICAL' || productType === 'DIGITAL') {
      setPricingUnit('UNIT');
    } else if (productType === 'SERVICE' && pricingUnit === 'UNIT') {
      setPricingUnit('KM');
    }
  }, [productType, pricingUnit]);

  const enabledServices: StoreServiceModule[] = storeInfo?.enabledServices?.length
    ? storeInfo.enabledServices
    : ['PHYSICAL'];
  const isCurrentTypeUnlocked = enabledServices.includes(productType);

  function getServiceFeeUsd(svc: StoreServiceModule): number {
    if (!pricing) return svc === 'DIGITAL' ? 10 : svc === 'SERVICE' ? 20 : 15;
    if (svc === 'DIGITAL') return Number(pricing.serviceDigitalFeeUsd ?? 10);
    if (svc === 'SERVICE') return Number(pricing.servicePrestationFeeUsd ?? 20);
    return Number(pricing.servicePhysicalFeeUsd ?? 15);
  }

  async function handleUnlockService(svc: StoreServiceModule) {
    setActivatingService(svc);
    setActivationMessage(null);
    setError(null);
    try {
      const { data } = await api.post<{
        store: VendorStore;
        feeUsd: number;
        paymentRef?: string;
      }>(`/vendors/stores/${storeId}/activate-service`, { service: svc });
      if (data?.store) setStoreInfo(data.store);
      setActivationMessage(
        `Service débloqué (${data.paymentRef || 'OK'} · $${data.feeUsd.toFixed(2)}). Vous pouvez publier votre offre maintenant !`,
      );
    } catch {
      setError('Impossible d’activer ce service pour cette boutique.');
    } finally {
      setActivatingService(null);
    }
  }

  async function handleCreateCategory() {
    const trimmed = newCategoryName.trim();
    if (!trimmed) return;
    setCreatingCategory(true);
    setError(null);
    try {
      const { data } = await api.post<Category>('/categories', { name: trimmed });
      if (data?.id) {
        setCategories((prev) => (prev.some((c) => c.id === data.id) ? prev : [...prev, data]));
        setCategoryId(data.id);
        setNewCategoryName('');
        setNewCategoryOpen(false);
        setActivationMessage(`Catégorie « ${data.name} » ajoutée au catalogue ZandoGo.`);
      }
    } catch {
      setError('Impossible de créer cette catégorie.');
    } finally {
      setCreatingCategory(false);
    }
  }

  async function handlePdfSelect(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setDigitalFileObj(file);
    setDigitalFileName(file.name);
    const sizeMb = Math.max(0.1, file.size / (1024 * 1024));
    setDigitalFileSize(`${sizeMb.toFixed(1)} Mo`);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      setDigitalFileDataUrl(dataUrl);
    } catch {
      // keep metadata even if browser blocks read
    }
    e.target.value = '';
  }

  async function handleImageSelect(e: ChangeEvent<HTMLInputElement>) {
    setImageUploadError(null);
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    const validUrls: { name: string; dataUrl: string; label: string; stats: CompressedImageResult }[] = [];
    for (const file of files) {
      const validationMsg = validateFile(file, 'PRODUCT_IMAGE');
      if (validationMsg) {
        setImageUploadError(validationMsg);
        continue;
      }
      try {
        const result = await readCompressedImageDataUrl(file);
        validUrls.push({ name: file.name, dataUrl: result.dataUrl, label: '', stats: result });
      } catch (err: any) {
        setImageUploadError(err?.message || 'Erreur lors du chargement de la photo.');
      }
    }

    if (validUrls.length > 0) {
      setUploadedImages((prev) => {
        const merged = [...prev, ...validUrls];
        if (merged.length > 3) {
          setImageUploadError('3 photos maximum par produit : seules les 3 premières photos ont été conservées.');
        }
        return merged.slice(0, 3);
      });
    }
    e.target.value = '';
  }

  function removeUploadedImage(index: number) {
    setUploadedImages((prev) => prev.filter((_, i) => i !== index));
  }

  function moveUploadedImage(index: number, delta: -1 | 1) {
    setUploadedImages((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      [copy[index], copy[target]] = [copy[target], copy[index]];
      return copy;
    });
  }

  function updateUploadedImageLabel(index: number, label: string) {
    setUploadedImages((prev) => prev.map((img, i) => (i === index ? { ...img, label } : img)));
  }

  async function handleVideoSelect(e: ChangeEvent<HTMLInputElement>) {
    setVideoUploadError(null);
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const validationMsg = validateFile(file, 'PRODUCT_VIDEO');
    if (validationMsg) {
      setVideoUploadError(validationMsg);
      return;
    }

    try {
      const duration = await readVideoDurationSeconds(file);
      if (duration > 10.5) {
        setVideoUploadError(
          `« ${file.name} » dure ${Math.round(duration)} secondes. La vidéo de présentation est limitée à 10 secondes maximum.`,
        );
        return;
      }
      const dataUrl = await readFileAsDataUrl(file);
      setUploadedVideo({
        name: file.name,
        dataUrl,
        durationSec: Math.min(10, Math.max(1, Math.round(duration))),
        file,
      });
    } catch (err: any) {
      setVideoUploadError(err?.message || 'Impossible de charger cette vidéo.');
    }
  }

  function handleChangeVariantProfile(nextProfile: VariantProfile, isManual = true) {
    if (isManual) setProfileManuallyChosen(true);
    setVariantProfile(nextProfile);
    setVariants((prev) => {
      if (nextProfile === 'SIMPLE') {
        return prev.map((v) => ({ ...v, size: '' }));
      }
      if (prev.length === 1) {
        const only = prev[0];
        const isGenericDefault = ['', 'M', '41', '128 Go'].includes(only.size.trim());
        if (isGenericDefault) {
          const suggestedSize =
            nextProfile === 'SHOES' ? '41' : nextProfile === 'CLOTHING' ? 'M' : '';
          return [{ ...only, size: suggestedSize }];
        }
      }
      return prev;
    });
  }

  function addVariant(presetSize?: string) {
    setVariants((prev) => {
      const nextShoeIdx = prev.length;
      const defaultShoes = ['39', '40', '41', '42', '43', '44', '45'];
      const defaultClothing = ['S', 'M', 'L', 'XL', 'XXL'];
      const autoSize =
        presetSize !== undefined
          ? presetSize
          : variantProfile === 'SHOES'
          ? defaultShoes[nextShoeIdx % defaultShoes.length]
          : variantProfile === 'CLOTHING'
          ? defaultClothing[nextShoeIdx % defaultClothing.length]
          : '';
      return [
        ...prev,
        {
          id: `v-${Date.now()}-${prev.length}`,
          size: autoSize,
          color: '',
          colorHex: '',
          sku: '',
          stockQty: stockQty || '10',
          priceOverride: basePriceUsd,
        },
      ];
    });
  }

  function updateVariant(id: string, patch: Partial<VariantDraft>) {
    setVariants((prev) => prev.map((v) => (v.id === id ? { ...v, ...patch } : v)));
  }

  function removeVariant(id: string) {
    setVariants((prev) => (prev.length > 1 ? prev.filter((v) => v.id !== id) : prev));
  }

  function addPriceTier() {
    const lastMax = Number(priceTiers[priceTiers.length - 1]?.maxQty || 10);
    setPriceTiers((prev) => [
      ...prev,
      {
        id: `t-${Date.now()}-${prev.length}`,
        minQty: String(lastMax + 1),
        maxQty: '',
        unitPriceUsd: '',
      },
    ]);
  }

  function updatePriceTier(id: string, patch: Partial<PriceTierDraft>) {
    setPriceTiers((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch } : t)));
  }

  function removePriceTier(id: string) {
    setPriceTiers((prev) => prev.filter((t) => t.id !== id));
  }

  const minRequiredImages = 1;
  const maxProductImages = 3;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);

    if (uploadedImages.length < minRequiredImages) {
      setError('Veuillez ajouter au moins 1 photo réelle du produit/service (jusqu’à 3 photos maximum).');
      return;
    }
    if (uploadedImages.length > maxProductImages) {
      setError('Vous ne pouvez pas dépasser 3 photos par produit.');
      return;
    }

    setLoading(true);
    try {
      const slug =
        title
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/(^-|-$)/g, '') +
        '-' +
        Math.random().toString(36).slice(2, 6);

      const parsedPrice = Number(basePriceUsd);
      const formattedVariants =
        productType === 'PHYSICAL'
          ? variants.map((v) => ({
              size: variantProfile === 'SIMPLE' ? undefined : v.size.trim() || undefined,
              color: v.color.trim() || undefined,
              colorHex: v.color.trim() && v.colorHex ? v.colorHex : undefined,
              sku: v.sku.trim() || undefined,
              stockQty: Number(v.stockQty || stockQty || 0),
              priceOverride: Number(v.priceOverride || parsedPrice),
            }))
          : [
              {
                name:
                  productType === 'DIGITAL'
                    ? 'Téléchargement PDF Immédiat'
                    : pricingUnit === 'KM'
                    ? 'Prestation facturée au kilomètre'
                    : 'Forfait Standard',
                stockQty: 9999,
                priceOverride: parsedPrice,
              },
            ];

      const validTiers = priceTiers
        .filter((t) => Number(t.minQty) >= 1 && Number(t.unitPriceUsd) > 0)
        .map((t) => ({
          minQty: Number(t.minQty),
          maxQty: t.maxQty.trim() ? Number(t.maxQty) : null,
          unitPriceUsd: Number(t.unitPriceUsd),
        }))
        .sort((a, b) => a.minQty - b.minQty);

      if (!isCurrentTypeUnlocked) {
        setError('Veuillez d’abord activer et payer ce service sur votre boutique avant de publier.');
        setLoading(false);
        return;
      }

      if (isRealApiMode) {
        const imageKeys = await Promise.all(
          uploadedImages.map((img, i) =>
            uploadFile(dataUrlToFile(img.dataUrl, `${slug}-${i + 1}`), 'PRODUCT_IMAGE'),
          ),
        );
        const imageAltTexts = uploadedImages.map(
          (img, i) => img.label.trim() || `${title.trim()} — vue ${i + 1}`,
        );
        let videoKey: string | undefined;
        if (uploadedVideo) {
          const videoFile =
            uploadedVideo.file ?? dataUrlToFile(uploadedVideo.dataUrl, `${slug}-video`);
          videoKey = await uploadFile(videoFile, 'PRODUCT_VIDEO');
        }
        const apiVariants =
          productType === 'PHYSICAL'
            ? variants.map((v, idx) => ({
                sku:
                  v.sku.trim() ||
                  `${slug.slice(0, 12).toUpperCase()}-${idx + 1}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`,
                attributes: {
                  ...(variantProfile !== 'SIMPLE' && v.size.trim() ? { size: v.size.trim() } : {}),
                  ...(v.color.trim() ? { color: v.color.trim() } : {}),
                  ...(v.color.trim() && v.colorHex ? { colorHex: v.colorHex } : {}),
                },
                priceOverride: Number(v.priceOverride || parsedPrice),
                stockQty: Number(v.stockQty || stockQty || 0),
              }))
            : [
                {
                  sku: `${slug.slice(0, 14).toUpperCase()}-STD`,
                  attributes: { type: productType },
                  priceOverride: parsedPrice,
                  stockQty: 9999,
                },
              ];

        let digitalFileKey: string | undefined;
        if (productType === 'DIGITAL' && digitalFileObj) {
          digitalFileKey = await uploadFile(digitalFileObj, 'DIGITAL_DOCUMENT');
        }

        await api.post(`/vendors/stores/${storeId}/products`, {
          title,
          slug,
          description,
          productType,
          categoryId,
          pricingUnit,
          audience,
          basePriceUsd: parsedPrice,
          lowStockThreshold: Number(lowStockThreshold) || 5,
          priceTiers: validTiers.length > 0 ? validTiers : undefined,
          imageKeys,
          imageAltTexts,
          videoKey,
          videoDurationSec: videoKey ? uploadedVideo?.durationSec ?? 10 : undefined,
          digitalFileKey,
          digitalFileName: productType === 'DIGITAL' ? digitalFileName || undefined : undefined,
          digitalFileSize: productType === 'DIGITAL' ? digitalFileSize || undefined : undefined,
          serviceDuration: productType === 'SERVICE' ? serviceDuration || undefined : undefined,
          fulfillmentDetails: productType === 'SERVICE' ? fulfillmentDetails || undefined : undefined,
          variants: apiVariants,
        });
      } else {
        await api.post(`/vendors/stores/${storeId}/products`, {
          title,
          slug,
          description,
          categoryId,
          productType,
          pricingUnit,
          audience,
          basePriceUsd: parsedPrice,
          stockQty: productType === 'PHYSICAL' ? Number(stockQty) : 9999,
          lowStockThreshold: Number(lowStockThreshold),
          images: uploadedImages.map((img, i) => ({
            url: img.dataUrl,
            altText: img.label.trim() || `${title.trim()} — vue ${i + 1}`,
          })),
          videoUrl: uploadedVideo?.dataUrl || undefined,
          videoDurationSec: uploadedVideo?.durationSec || undefined,
          variants: formattedVariants,
          priceTiers: validTiers.length > 0 ? validTiers : undefined,
          digitalFileName: productType === 'DIGITAL' ? digitalFileName : undefined,
          digitalFileSize: productType === 'DIGITAL' ? digitalFileSize : undefined,
          digitalFileDataUrl: productType === 'DIGITAL' && digitalFileDataUrl ? digitalFileDataUrl : undefined,
          digitalFileUrl: productType === 'DIGITAL' && digitalFileUrl.trim() ? digitalFileUrl.trim() : undefined,
          serviceDuration: productType === 'SERVICE' ? serviceDuration : undefined,
          fulfillmentDetails: productType === 'SERVICE' ? fulfillmentDetails : undefined,
        });
      }

      navigate(`/vendor/${storeId}/products`);
    } catch (err: any) {
      const msg = err?.response?.data?.message;
      setError(Array.isArray(msg) ? msg.join(' ') : (msg ?? 'Impossible de créer l’offre.'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <VendorLayout storeId={storeId}>
      <div className="max-w-4xl space-y-6">
        <div className="flex items-center gap-2">
          <Link
            to={`/vendor/${storeId}/products`}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-encre/60 hover:text-nuit"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Revenir au catalogue de la boutique</span>
          </Link>
        </div>

        <div>
          <h1 className="font-display text-2xl lg:text-3xl font-bold text-nuit tracking-tight">
            Publier une Offre au Catalogue ZandoGo
          </h1>
          <p className="mt-1 text-xs text-encre/70">
            Téléversez les photos réelles du catalogue, définissez le public ciblé (Femme, Homme, Électronique, Pro), la facturation au kilomètre pour le transport, et choisissez selon votre produit : article simple sans taille (appareils), pointures de chaussures ou tailles de vêtements.
          </p>
        </div>

        {/* Offering Type Selector with Paid Service Module Lock */}
        <div className="p-1.5 bg-encre/10 rounded-card flex flex-wrap gap-1 text-xs font-semibold">
          {(
            [
              {
                key: 'PHYSICAL' as const,
                label: 'Bien Physique (Simple, Tailles, Pointures…)',
                icon: Package,
                iconClass: 'text-seve',
              },
              {
                key: 'DIGITAL' as const,
                label: 'Livre / Document PDF (Envoi auto)',
                icon: FileText,
                iconClass: 'text-seve',
              },
              {
                key: 'SERVICE' as const,
                label: 'Service / Transport (au km)',
                icon: Sparkles,
                iconClass: 'text-safran',
              },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const unlocked = enabledServices.includes(tab.key);
            const fee = getServiceFeeUsd(tab.key);
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setProductType(tab.key)}
                className={`flex-1 py-2.5 px-4 rounded-card transition flex items-center justify-center gap-2 ${
                  productType === tab.key
                    ? 'bg-white text-nuit shadow-xs font-display font-bold'
                    : 'text-encre/70 hover:text-nuit'
                }`}
              >
                {unlocked ? <Icon className={`w-4 h-4 ${tab.iconClass}`} /> : <Lock className="w-3.5 h-3.5 text-wax" />}
                <span>{tab.label}</span>
                {!unlocked && (
                  <span className="px-1.5 py-0.5 rounded bg-safran/30 text-nuit text-[10px] font-mono font-bold">
                    +${fee}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {activationMessage && (
          <div className="p-3.5 rounded-card bg-seve/10 border border-seve/30 text-xs text-seve font-semibold flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{activationMessage}</span>
          </div>
        )}

        {!isCurrentTypeUnlocked && (
          <div className="p-5 rounded-card bg-nuit text-brume border border-safran/40 flex flex-wrap items-center justify-between gap-4 shadow-xs">
            <div className="space-y-1 max-w-xl">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-mono uppercase tracking-wider text-safran font-bold">
                <Lock className="w-3.5 h-3.5" />
                <span>Service non inclus lors de l’achat de « {storeInfo?.storeName || 'cette boutique'} »</span>
              </div>
              <p className="text-xs text-brume/80 leading-relaxed">
                Votre boutique n’a pas encore activé ce type d’offre. Vous pouvez l’activer et le payer immédiatement par Mobile Money ou Carte pour y publier ce type de produit.
              </p>
            </div>
            <button
              type="button"
              disabled={activatingService === productType}
              onClick={() => handleUnlockService(productType)}
              className="px-4 py-2.5 rounded-card bg-safran hover:bg-safran/90 text-nuit font-display font-bold text-xs transition shrink-0 disabled:opacity-50"
            >
              {activatingService === productType
                ? 'Activation en cours…'
                : `Payer & Activer ($${getServiceFeeUsd(productType).toFixed(2)})`}
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} className="bg-white border border-encre/10 rounded-card p-6 shadow-xs space-y-6">
          {/* Mandatory Catalog Photo Upload (1 min, 3 max according to vendor choice) */}
          <div className="p-4 rounded-card bg-brume/60 border border-dashed border-seve/40 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="block text-xs font-display font-bold uppercase tracking-wider text-nuit">
                    Photos réelles du catalogue * (1 min · 3 max)
                  </label>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold ${
                      uploadedImages.length >= minRequiredImages
                        ? 'bg-seve/15 text-seve border border-seve/30'
                        : 'bg-safran/25 text-nuit border border-safran/40'
                    }`}
                  >
                    {uploadedImages.length} / {maxProductImages} · min. 1
                  </span>
                </div>
                <p className="text-[11px] text-encre/65 mt-0.5">
                  1 photo obligatoire, jusqu’à 3 max (JPEG, PNG ou WebP · max 5 Mo/photo). Optimisation automatique WebP/JPEG (≤ 1 440 px) pour un chargement rapide sur mobile sans perte visible de netteté.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label
                  className={`inline-flex items-center gap-2 rounded-card px-3.5 py-2 text-xs font-display font-bold transition shadow-xs ${
                    uploadedImages.length >= maxProductImages
                      ? 'bg-encre/15 text-encre/45 cursor-not-allowed'
                      : 'cursor-pointer bg-seve hover:bg-seve/90 text-brume'
                  }`}
                >
                  <ImagePlus className="w-4 h-4" />
                  <span>
                    {uploadedImages.length >= maxProductImages ? 'Maximum (3/3)' : 'Depuis la galerie'}
                  </span>
                  <input
                    type="file"
                    accept={acceptAttribute('PRODUCT_IMAGE')}
                    multiple
                    disabled={uploadedImages.length >= maxProductImages}
                    onChange={handleImageSelect}
                    className="hidden"
                  />
                </label>

                <label
                  className={`inline-flex items-center gap-1.5 rounded-card px-3.5 py-2 text-xs font-display font-bold transition shadow-xs border ${
                    uploadedImages.length >= maxProductImages
                      ? 'bg-encre/10 text-encre/40 border-encre/10 cursor-not-allowed'
                      : 'cursor-pointer bg-white hover:bg-brume text-nuit border-encre/20'
                  }`}
                  title="Prendre une photo directement avec la caméra"
                >
                  <Camera className="w-4 h-4 text-seve" />
                  <span>Caméra</span>
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    disabled={uploadedImages.length >= maxProductImages}
                    onChange={handleImageSelect}
                    className="hidden"
                  />
                </label>
              </div>
            </div>

            {imageUploadError && <p className="text-xs text-wax font-semibold">{imageUploadError}</p>}

            {uploadedImages.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                {uploadedImages.map((img, idx) => (
                  <div
                    key={`${img.name}-${idx}`}
                    className="rounded-card overflow-hidden border border-encre/15 bg-white flex flex-col"
                  >
                    <div className="relative group aspect-[4/3] bg-brume">
                      <img src={img.dataUrl} alt={img.label || img.name} className="w-full h-full object-cover" />
                      {idx === 0 && (
                        <span className="absolute bottom-1.5 left-1.5 px-2 py-0.5 rounded bg-nuit/85 text-safran text-[10px] font-bold">
                          Photo principale
                        </span>
                      )}
                      <div className="absolute top-1.5 left-1.5 flex items-center gap-1">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveUploadedImage(idx, -1)}
                          className="p-1 rounded-full bg-nuit/80 text-brume hover:bg-nuit disabled:opacity-35 shadow-xs"
                          title="Déplacer avant"
                          aria-label="Déplacer avant"
                        >
                          <ChevronLeft className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === uploadedImages.length - 1}
                          onClick={() => moveUploadedImage(idx, 1)}
                          className="p-1 rounded-full bg-nuit/80 text-brume hover:bg-nuit disabled:opacity-35 shadow-xs"
                          title="Déplacer après"
                          aria-label="Déplacer après"
                        >
                          <ChevronRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeUploadedImage(idx)}
                        className="absolute top-1.5 right-1.5 p-1 rounded-full bg-wax text-brume opacity-90 hover:opacity-100 shadow-xs"
                        title="Retirer cette photo"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="p-2 border-t border-encre/10 space-y-1.5">
                      {img.stats && (
                        <p className="text-[10px] font-mono text-seve bg-seve/10 border border-seve/20 rounded px-1.5 py-0.5 leading-snug">
                          {formatCompressionSummary(img.stats)}
                        </p>
                      )}
                      <input
                        type="text"
                        value={img.label}
                        onChange={(e) => updateUploadedImageLabel(idx, e.target.value)}
                        placeholder={`Couleur / angle #${idx + 1} (ex: Rouge Wax)`}
                        className="w-full text-[11px] text-encre bg-brume/40 border border-encre/10 rounded px-2 py-1 outline-none focus:border-seve"
                      />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-center py-4 text-[11px] text-encre/55">
                Ajoutez au moins 1 photo (et jusqu’à 3 photos maximum selon votre choix pour activer le carrousel &lt; &gt; sur votre produit).
              </div>
            )}
          </div>

          {/* Title + Audience */}
          <div className="grid grid-cols-1 md:grid-cols-[1.5fr_1fr] gap-4">
            <div>
              <label className="block text-xs font-display font-semibold uppercase tracking-wider text-encre/70 mb-1.5">
                Titre commercial de l’offre *
              </label>
              <input
                required
                minLength={3}
                placeholder={
                  productType === 'SERVICE'
                    ? 'ex: Transport Utilitaire & Fret Express Goma / Nord-Kivu (par km)'
                    : productType === 'DIGITAL'
                    ? 'ex: Manuel Comptable & Fiscal OHADA RDC (PDF)'
                    : 'ex: Robe Portefeuille Wax Chic ou Chemise Lin Homme'
                }
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs text-encre outline-none focus:border-seve"
              />
            </div>

            <div>
              <label className="block text-xs font-display font-semibold uppercase tracking-wider text-encre/70 mb-1.5">
                Public / Segment de filtre *
              </label>
              <select
                value={audience}
                onChange={(e) => setAudience(e.target.value as AudienceSegment)}
                className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs font-semibold text-encre outline-none focus:border-seve"
              >
                <option value="WOMEN">Femme (Habits & Accessoires Femme)</option>
                <option value="MEN">Homme (Habits & Mode Homme)</option>
                <option value="UNISEX">Mixte / Unisexe / Grand Public</option>
                <option value="PRO">Pro / Entreprises / Transport & Services</option>
              </select>
            </div>
          </div>

          {/* Category + Base Price */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="block text-xs font-display font-semibold uppercase tracking-wider text-encre/70">
                  Catégorie du catalogue *
                </label>
                <button
                  type="button"
                  onClick={() => setNewCategoryOpen((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-display font-bold text-seve hover:underline"
                >
                  <Plus className="w-3 h-3" />
                  <span>{newCategoryOpen ? 'Fermer' : 'Nouvelle catégorie'}</span>
                </button>
              </div>
              <select
                required
                value={categoryId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setCategoryId(nextId);
                  if (!profileManuallyChosen) {
                    const cat = categories.find((c) => c.id === nextId);
                    handleChangeVariantProfile(detectVariantProfileFromCategory(cat?.name), false);
                  }
                }}
                className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs font-medium text-encre outline-none focus:border-seve"
              >
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>

              {newCategoryOpen && (
                <div className="mt-2 flex items-center gap-2">
                  <input
                    type="text"
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    placeholder="ex: Pièces Auto, Cosmétiques, Fret..."
                    className="flex-1 rounded-card border border-seve/40 bg-white px-3 py-1.5 text-xs text-nuit outline-none focus:border-seve"
                  />
                  <button
                    type="button"
                    disabled={creatingCategory || !newCategoryName.trim()}
                    onClick={handleCreateCategory}
                    className="px-3 py-1.5 rounded-card bg-seve text-brume text-xs font-display font-bold hover:bg-seve/90 disabled:opacity-50"
                  >
                    {creatingCategory ? 'Ajout…' : 'Ajouter'}
                  </button>
                </div>
              )}
            </div>

            <div>
              <label className="block text-xs font-display font-semibold uppercase tracking-wider text-encre/70 mb-1.5">
                {productType === 'SERVICE' && pricingUnit === 'KM'
                  ? 'Tarif de base par kilomètre ($ USD / km) *'
                  : productType === 'SERVICE' && pricingUnit === 'HOUR'
                  ? 'Tarif horaire ($ USD / heure) *'
                  : 'Prix unitaire de base ($ USD) *'}
              </label>
              <input
                required
                type="number"
                step="0.01"
                min="0.2"
                placeholder={pricingUnit === 'KM' ? 'ex: 1.50' : 'ex: 45.00'}
                value={basePriceUsd}
                onChange={(e) => setBasePriceUsd(e.target.value)}
                className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs font-display font-bold text-nuit outline-none focus:border-seve"
              />
            </div>
          </div>

          {/* Contextual Fields: Physical Inventory + Optional Sizes / Shoe Pointures / Electronics */}
          {productType === 'PHYSICAL' && (
            <div className="space-y-4">
              <div className="p-4 rounded-card bg-brume/60 border border-encre/10 space-y-4">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div>
                    <h3 className="text-xs font-display font-bold text-nuit uppercase tracking-wider flex items-center gap-1.5">
                      <Palette className="w-4 h-4 text-seve" />
                      <span>Options du produit (Tailles, Pointures, Couleurs & Stock)</span>
                    </h3>
                    <p className="text-[11px] text-encre/65 mt-0.5">
                      Tout est facultatif : choisissez « Sans taille » pour les appareils/objets, « Chaussures » pour les pointures ou « Vêtements » pour les tailles textiles.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => addVariant()}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-card bg-nuit text-brume text-[11px] font-display font-bold hover:bg-nuit/90 transition"
                  >
                    <Plus className="w-3.5 h-3.5 text-safran" />
                    <span>{variantProfile === 'SIMPLE' ? 'Ajouter une couleur / version' : 'Ajouter une variante'}</span>
                  </button>
                </div>

                {/* Product Type Variant Profile Selector */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                  {VARIANT_PROFILES.map((prof) => {
                    const active = variantProfile === prof.key;
                    return (
                      <button
                        key={prof.key}
                        type="button"
                        onClick={() => handleChangeVariantProfile(prof.key, true)}
                        className={`p-2.5 rounded-card border text-left transition ${
                          active
                            ? 'bg-nuit text-brume border-nuit shadow-xs'
                            : 'bg-white text-encre border-encre/15 hover:border-seve'
                        }`}
                      >
                        <span className={`block text-[11px] font-display font-bold ${active ? 'text-safran' : 'text-nuit'}`}>
                          {prof.label}
                        </span>
                        <span className={`block text-[10px] mt-0.5 leading-snug ${active ? 'text-brume/75' : 'text-encre/60'}`}>
                          {prof.hint}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {(() => {
                  const activeProfile =
                    VARIANT_PROFILES.find((p) => p.key === variantProfile) || VARIANT_PROFILES[0];
                  return (
                    <div className="space-y-3">
                      {variants.map((v, idx) => (
                        <div key={v.id} className="p-3 rounded-card bg-white border border-encre/10 space-y-3">
                          <div className="flex items-center justify-between text-[11px] font-bold text-nuit">
                            <span>
                              {variantProfile === 'SIMPLE' && variants.length === 1
                                ? 'Stock & tarif du produit (sans taille requise)'
                                : `Variante #${idx + 1}`}
                            </span>
                            {variants.length > 1 && (
                              <button
                                type="button"
                                onClick={() => removeVariant(v.id)}
                                className="text-wax hover:underline flex items-center gap-1 font-semibold"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Supprimer</span>
                              </button>
                            )}
                          </div>

                          <div
                            className={`grid grid-cols-1 sm:grid-cols-2 gap-3 ${
                              variantProfile === 'SIMPLE' ? 'lg:grid-cols-4' : 'lg:grid-cols-5'
                            }`}
                          >
                            {variantProfile !== 'SIMPLE' && (
                              <div>
                                <div className="flex items-center justify-between mb-1">
                                  <label className="block text-[10px] font-semibold uppercase text-encre/60">
                                    {activeProfile.sizeLabel}
                                  </label>
                                  {v.size && (
                                    <button
                                      type="button"
                                      onClick={() => updateVariant(v.id, { size: '' })}
                                      className="text-[10px] font-semibold text-wax hover:underline"
                                    >
                                      Aucune
                                    </button>
                                  )}
                                </div>
                                <input
                                  type="text"
                                  value={v.size}
                                  onChange={(e) => updateVariant(v.id, { size: e.target.value })}
                                  placeholder={activeProfile.sizePlaceholder}
                                  className="w-full rounded-card border border-encre/20 px-2.5 py-1.5 text-xs outline-none focus:border-seve"
                                />
                                {activeProfile.quickPicks.length > 0 && (
                                  <div className="flex flex-wrap gap-1 mt-1.5">
                                    {activeProfile.quickPicks.map((sz) => (
                                      <button
                                        key={sz}
                                        type="button"
                                        onClick={() => updateVariant(v.id, { size: v.size === sz ? '' : sz })}
                                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                                          v.size === sz
                                            ? 'bg-nuit text-safran border-nuit'
                                            : 'bg-brume text-encre/70 border-encre/15 hover:border-seve'
                                        }`}
                                      >
                                        {sz}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            <div>
                              <div className="flex items-center justify-between mb-1">
                                <label className="block text-[10px] font-semibold uppercase text-encre/60">
                                  Couleur (optionnelle)
                                </label>
                                {(v.color || v.colorHex) && (
                                  <button
                                    type="button"
                                    onClick={() => updateVariant(v.id, { color: '', colorHex: '' })}
                                    className="text-[10px] font-semibold text-wax hover:underline"
                                  >
                                    Aucune couleur
                                  </button>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5">
                                {v.colorHex ? (
                                  <span
                                    className="w-5 h-5 rounded-full border border-encre/25 shrink-0"
                                    style={{ backgroundColor: v.colorHex }}
                                    title={v.colorHex}
                                  />
                                ) : (
                                  <span
                                    className="w-5 h-5 rounded-full border border-dashed border-encre/30 bg-brume/60 shrink-0"
                                    title="Aucune couleur sélectionnée"
                                  />
                                )}
                                <input
                                  type="text"
                                  value={v.color}
                                  onChange={(e) =>
                                    updateVariant(v.id, {
                                      color: e.target.value,
                                      colorHex: e.target.value.trim() ? v.colorHex || '#172320' : '',
                                    })
                                  }
                                  placeholder="Optionnel (ex: Noir, Argent)"
                                  className="w-full rounded-card border border-encre/20 px-2.5 py-1.5 text-xs outline-none focus:border-seve"
                                />
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                                {COLOR_PRESETS.map((cp) => (
                                  <button
                                    key={cp.hex}
                                    type="button"
                                    title={cp.name}
                                    onClick={() =>
                                      updateVariant(
                                        v.id,
                                        v.colorHex?.toLowerCase() === cp.hex.toLowerCase()
                                          ? { color: '', colorHex: '' }
                                          : { color: cp.name, colorHex: cp.hex },
                                      )
                                    }
                                    className={`w-4 h-4 rounded-full border ${
                                      v.colorHex?.toLowerCase() === cp.hex.toLowerCase()
                                        ? 'ring-2 ring-seve ring-offset-1 border-nuit'
                                        : 'border-encre/25'
                                    }`}
                                    style={{ backgroundColor: cp.hex }}
                                  />
                                ))}
                              </div>
                              {/* Couleur personnalisée libre */}
                              <div className="mt-2 pt-1.5 border-t border-encre/10 flex items-center gap-2">
                                <label
                                  className="inline-flex items-center gap-1.5 text-[10px] font-semibold text-seve cursor-pointer"
                                  title="Choisir une couleur personnalisée"
                                >
                                  <input
                                    type="color"
                                    value={/^#[0-9A-Fa-f]{6}$/.test(v.colorHex) ? v.colorHex : '#26735B'}
                                    onChange={(e) => {
                                      const pickedHex = e.target.value.toUpperCase();
                                      const isPresetName = COLOR_PRESETS.some((cp) => cp.name === v.color);
                                      updateVariant(v.id, {
                                        colorHex: pickedHex,
                                        color: !v.color.trim() || isPresetName ? `Personnalisée (${pickedHex})` : v.color,
                                      });
                                    }}
                                    className="w-6 h-5 p-0 border border-encre/20 rounded cursor-pointer bg-transparent"
                                  />
                                  <span>Couleur perso</span>
                                </label>
                                <input
                                  type="text"
                                  value={v.colorHex}
                                  onChange={(e) => updateVariant(v.id, { colorHex: e.target.value })}
                                  placeholder="#RRGGBB"
                                  className="w-20 rounded border border-encre/20 px-1.5 py-0.5 text-[10px] font-mono text-nuit outline-none focus:border-seve"
                                />
                              </div>
                            </div>

                            <div>
                              <label className="block text-[10px] font-semibold uppercase text-encre/60 mb-1">
                                Code SKU (optionnel)
                              </label>
                              <input
                                type="text"
                                value={v.sku}
                                onChange={(e) => updateVariant(v.id, { sku: e.target.value })}
                                placeholder="ex: TV-SAMSUNG-43"
                                className="w-full rounded-card border border-encre/20 px-2.5 py-1.5 text-xs font-mono outline-none focus:border-seve"
                              />
                            </div>

                            <div>
                              <label className="block text-[10px] font-semibold uppercase text-encre/60 mb-1">
                                Stock disponible *
                              </label>
                              <input
                                type="number"
                                min={0}
                                value={v.stockQty}
                                onChange={(e) => updateVariant(v.id, { stockQty: e.target.value })}
                                className="w-full rounded-card border border-encre/20 px-2.5 py-1.5 text-xs font-display font-bold outline-none focus:border-seve"
                              />
                            </div>

                            <div>
                              <label className="block text-[10px] font-semibold uppercase text-encre/60 mb-1">
                                Prix variante ($ USD)
                              </label>
                              <input
                                type="number"
                                step="0.01"
                                min={0.2}
                                value={v.priceOverride}
                                onChange={(e) => updateVariant(v.id, { priceOverride: e.target.value })}
                                placeholder={basePriceUsd || 'Prix de base'}
                                className="w-full rounded-card border border-encre/20 px-2.5 py-1.5 text-xs font-display font-bold text-seve outline-none focus:border-seve"
                              />
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  );
                })()}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-encre/10">
                  <div>
                    <label className="block text-xs font-semibold text-encre/80 mb-1">
                      Stock global par défaut (si variante unique)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={stockQty}
                      onChange={(e) => setStockQty(e.target.value)}
                      className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs font-display font-bold text-nuit outline-none focus:border-seve"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-encre/80 mb-1">
                      Seuil d’alerte stock critique
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={lowStockThreshold}
                      onChange={(e) => setLowStockThreshold(e.target.value)}
                      className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs font-display outline-none focus:border-seve"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Contextual Fields: Digital PDF */}
          {productType === 'DIGITAL' && (
            <div className="p-4 rounded-card bg-seve/5 border border-seve/20 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-xs font-display font-bold text-nuit uppercase tracking-wider">
                    Livre / Document PDF — Envoi Automatique par le Système (0$ livraison)
                  </h3>
                  <p className="text-[11px] text-encre/75 mt-0.5 leading-relaxed">
                    Dès que le client règle sa commande par Mobile Money ou Carte, <strong>le système envoie automatiquement le lien de téléchargement</strong> (dans son espace, par notification et par SMS) <strong>sans aucune intervention du vendeur</strong>.
                  </p>
                </div>
                <label className="cursor-pointer inline-flex items-center gap-1.5 px-3.5 py-2 rounded-card bg-nuit hover:bg-nuit/90 text-safran text-xs font-display font-bold transition shrink-0">
                  <Upload className="w-3.5 h-3.5" />
                  <span>{digitalFileDataUrl ? 'PDF chargé ✓' : 'Importer le PDF'}</span>
                  <input
                    type="file"
                    accept=".pdf,application/pdf"
                    onChange={handlePdfSelect}
                    className="hidden"
                  />
                </label>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-encre/80 mb-1">
                    Nom du fichier PDF *
                  </label>
                  <input
                    type="text"
                    placeholder="guide-investissement-rdc-2026.pdf"
                    value={digitalFileName}
                    onChange={(e) => setDigitalFileName(e.target.value)}
                    className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs outline-none focus:border-seve"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-encre/80 mb-1">
                    Taille indicative (Mo)
                  </label>
                  <input
                    type="text"
                    value={digitalFileSize}
                    onChange={(e) => setDigitalFileSize(e.target.value)}
                    className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs outline-none focus:border-seve"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-semibold text-encre/80 mb-1">
                  Lien cloud externe optionnel (si hébergé sur Google Drive / S3)
                </label>
                <input
                  type="url"
                  placeholder="https://..."
                  value={digitalFileUrl}
                  onChange={(e) => setDigitalFileUrl(e.target.value)}
                  className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs font-mono outline-none focus:border-seve"
                />
              </div>
            </div>
          )}

          {/* Contextual Fields: Service / Transport per KM */}
          {productType === 'SERVICE' && (
            <div className="p-4 rounded-card bg-safran/15 border border-safran/40 space-y-4">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <h3 className="text-xs font-display font-bold text-nuit uppercase tracking-wider flex items-center gap-1.5">
                  <Route className="w-4 h-4 text-seve" />
                  <span>Facturation & Conditions de Prestation (Transport au km ou Forfait)</span>
                </h3>
              </div>

              <div>
                <label className="block text-xs font-semibold text-encre/80 mb-1.5">
                  Unité de tarification du service *
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setPricingUnit('KM')}
                    className={`p-2.5 rounded-card border text-left text-xs transition ${
                      pricingUnit === 'KM'
                        ? 'bg-nuit text-brume border-nuit font-bold'
                        : 'bg-white text-encre border-encre/15 hover:border-seve'
                    }`}
                  >
                    <span className="block">Au kilomètre ($/km)</span>
                    <span className="text-[10px] opacity-75">Idéal transport, taxi-fret, coursier</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPricingUnit('FLAT')}
                    className={`p-2.5 rounded-card border text-left text-xs transition ${
                      pricingUnit === 'FLAT'
                        ? 'bg-nuit text-brume border-nuit font-bold'
                        : 'bg-white text-encre border-encre/15 hover:border-seve'
                    }`}
                  >
                    <span className="block">Forfait mensuel / fixe</span>
                    <span className="text-[10px] opacity-75">Télécoms, fibre, audit, installation</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setPricingUnit('HOUR')}
                    className={`p-2.5 rounded-card border text-left text-xs transition ${
                      pricingUnit === 'HOUR'
                        ? 'bg-nuit text-brume border-nuit font-bold'
                        : 'bg-white text-encre border-encre/15 hover:border-seve'
                    }`}
                  >
                    <span className="block">Tarif horaire ($/h)</span>
                    <span className="text-[10px] opacity-75">Maintenance, dépannage, formation</span>
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-encre/80 mb-1">
                    Zone / Durée ou délai d’intervention
                  </label>
                  <input
                    type="text"
                    placeholder={pricingUnit === 'KM' ? 'ex: Grand Goma (Les Volcans ↔ Himbi ↔ Ndosho)' : 'ex: Intervention sous 24h'}
                    value={serviceDuration}
                    onChange={(e) => setServiceDuration(e.target.value)}
                    className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs outline-none focus:border-seve"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold text-encre/80 mb-1">
                    Modalités de prise de contact & suivi GPS
                  </label>
                  <input
                    type="text"
                    placeholder="ex: Partage Google Maps client + confirmation SMS"
                    value={fulfillmentDetails}
                    onChange={(e) => setFulfillmentDetails(e.target.value)}
                    className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs outline-none focus:border-seve"
                  />
                </div>
              </div>
            </div>
          )}

          {/* Price Tiers by Quantity / Distance */}
          <div className="p-4 rounded-card bg-brume/40 border border-encre/10 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-display font-bold text-nuit uppercase tracking-wider flex items-center gap-1.5">
                  <Layers className="w-4 h-4 text-seve" />
                  <span>
                    {pricingUnit === 'KM'
                      ? 'Grille tarifaire dégressive par tranche de kilomètres'
                      : 'Tarifs dégressifs selon la quantité commandée'}
                  </span>
                </h3>
                <p className="text-[11px] text-encre/60">
                  Optionnel : proposez automatiquement un prix réduit dès un certain volume ou distance.
                </p>
              </div>
              <button
                type="button"
                onClick={addPriceTier}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-card border border-seve text-seve text-[11px] font-display font-bold hover:bg-seve/10 transition"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Ajouter un palier</span>
              </button>
            </div>

            <div className="space-y-2">
              {priceTiers.map((tier) => (
                <div key={tier.id} className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-center bg-white p-2.5 rounded-card border border-encre/10">
                  <div>
                    <label className="block text-[10px] uppercase text-encre/60 font-semibold mb-0.5">
                      {pricingUnit === 'KM' ? 'Km min' : 'Qté min'}
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={tier.minQty}
                      onChange={(e) => updatePriceTier(tier.id, { minQty: e.target.value })}
                      className="w-full rounded border border-encre/20 px-2.5 py-1 text-xs font-mono outline-none focus:border-seve"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] uppercase text-encre/60 font-semibold mb-0.5">
                      {pricingUnit === 'KM' ? 'Km max (vide = +)' : 'Qté max (vide = +)'}
                    </label>
                    <input
                      type="number"
                      min={1}
                      placeholder="Illimité"
                      value={tier.maxQty}
                      onChange={(e) => updatePriceTier(tier.id, { maxQty: e.target.value })}
                      className="w-full rounded border border-encre/20 px-2.5 py-1 text-xs font-mono outline-none focus:border-seve"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] uppercase text-encre/60 font-semibold mb-0.5">
                      {pricingUnit === 'KM' ? 'Tarif $ / km' : 'Prix unitaire $'}
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min={0.1}
                      placeholder={basePriceUsd || 'ex: 40.00'}
                      value={tier.unitPriceUsd}
                      onChange={(e) => updatePriceTier(tier.id, { unitPriceUsd: e.target.value })}
                      className="w-full rounded border border-encre/20 px-2.5 py-1 text-xs font-display font-bold text-seve outline-none focus:border-seve"
                    />
                  </div>
                  <div className="flex justify-end pt-3 sm:pt-0">
                    <button
                      type="button"
                      onClick={() => removePriceTier(tier.id)}
                      className="text-xs text-wax hover:underline inline-flex items-center gap-1"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Retirer</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
              <label className="block text-xs font-display font-semibold uppercase tracking-wider text-encre/70">
                Description détaillée de l'offre
              </label>
              <button
                type="button"
                onClick={handleGenerateDescription}
                disabled={aiGenerating}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-card bg-nuit text-safran hover:bg-nuit/90 text-[11px] font-display font-bold transition disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{aiGenerating ? 'Rédaction IA…' : 'Rédiger avec l’Assistant IA'}</span>
              </button>
            </div>
            {aiStatusNote && (
              <p className="mb-1.5 text-[11px] font-medium text-seve">{aiStatusNote}</p>
            )}
            <textarea
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Détails techniques, matières, tailles disponibles, conditions de transport ou de téléchargement en RDC..."
              className="w-full rounded-card border border-encre/20 bg-brume/30 px-4 py-2.5 text-xs text-encre outline-none focus:border-seve"
            />
          </div>

          {/* Optional Short Presentation Video (<= 10 seconds) inside Description/Media */}
          <div className="p-4 rounded-card bg-brume/50 border border-encre/10 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <Video className="w-4 h-4 text-seve" />
                  <h3 className="text-xs font-display font-bold uppercase tracking-wider text-nuit">
                    Courte vidéo de présentation (optionnelle · max 10 secondes)
                  </h3>
                </div>
                <p className="text-[11px] text-encre/65 mt-0.5">
                  MP4, WebM ou MOV · 10 secondes et 15 Mo max. La qualité HD d’origine est préservée sans recompression destructrice : filmez en 720p sur mobile pour un envoi rapide.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <label className="cursor-pointer inline-flex items-center gap-2 rounded-card bg-nuit hover:bg-nuit/90 text-safran px-3.5 py-2 text-xs font-display font-bold transition shadow-xs">
                  <Video className="w-3.5 h-3.5" />
                  <span>{uploadedVideo ? 'Remplacer (galerie)' : 'Galerie vidéo (≤ 10s)'}</span>
                  <input
                    type="file"
                    accept={acceptAttribute('PRODUCT_VIDEO')}
                    onChange={handleVideoSelect}
                    className="hidden"
                  />
                </label>
                <label
                  className="cursor-pointer inline-flex items-center gap-1.5 rounded-card bg-white hover:bg-brume text-nuit border border-encre/20 px-3 py-2 text-xs font-display font-bold transition shadow-xs"
                  title="Filmer une courte vidéo directement avec la caméra (max 10s)"
                >
                  <Camera className="w-3.5 h-3.5 text-seve" />
                  <span>Filmer</span>
                  <input
                    type="file"
                    accept="video/*"
                    capture="environment"
                    onChange={handleVideoSelect}
                    className="hidden"
                  />
                </label>
              </div>
            </div>

            {videoUploadError && (
              <p className="text-xs text-wax font-semibold">{videoUploadError}</p>
            )}

            {uploadedVideo && (
              <div className="rounded-card border border-encre/15 bg-white p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="px-2 py-0.5 rounded-full bg-seve/15 text-seve font-mono font-bold text-[10px]">
                      {uploadedVideo.durationSec}s / 10s max
                    </span>
                    {uploadedVideo.file && (
                      <span className="px-2 py-0.5 rounded-full bg-nuit/5 border border-encre/15 text-nuit font-mono font-semibold text-[10px]">
                        {formatFileSize(uploadedVideo.file.size)} / 15 Mo · {getFormatLabel(uploadedVideo.file.type)}
                      </span>
                    )}
                    <span className="truncate font-medium text-nuit">{uploadedVideo.name}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setUploadedVideo(null)}
                    className="inline-flex items-center gap-1 text-xs font-semibold text-wax hover:underline shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Retirer</span>
                  </button>
                </div>
                <video
                  src={uploadedVideo.dataUrl}
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full max-h-56 rounded-lg bg-nuit object-contain"
                />
              </div>
            )}
          </div>

          {error && <p className="text-xs text-wax font-semibold bg-wax/10 border border-wax/20 rounded-card px-3.5 py-2.5">{error}</p>}

          <button
            type="submit"
            disabled={loading || !isCurrentTypeUnlocked}
            className="w-full rounded-card bg-seve hover:bg-seve/90 text-brume font-display font-bold py-3.5 text-xs transition shadow-xs disabled:opacity-50"
          >
            {!isCurrentTypeUnlocked
              ? 'Activez ce module de service ci-dessus pour publier'
              : loading
              ? 'Publication en cours…'
              : 'Publier l’offre sur la place de marché ZandoGo'}
          </button>
        </form>
      </div>
    </VendorLayout>
  );
}
