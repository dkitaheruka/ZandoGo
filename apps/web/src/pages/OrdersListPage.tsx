import { FormEvent, useEffect, useState, type ChangeEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { isAxiosError } from 'axios';
import {
  Package,
  CreditCard,
  ShieldCheck,
  Truck,
  CheckCircle2,
  Clock,
  Download,
  AlertCircle,
  FileText,
  ArrowRight,
  AlertTriangle,
  Printer,
  Search,
  MessageSquare,
  X,
  Copy,
  Check,
  ImagePlus,
  Camera,
  Bell,
  BellOff,
} from 'lucide-react';
import { api, isRealApiMode } from '../lib/api';
import {
  acceptAttribute,
  dataUrlToFile,
  formatCompressionSummary,
  readCompressedImageDataUrl,
  uploadFile,
  validateFile,
  type CompressedImageResult,
} from '../lib/upload';
import { computeDisplayedPaymentTotals } from '../lib/money';
import { buildFallbackInvoiceFromOrder, downloadOfficialInvoicePdf } from '../lib/invoice-pdf';
import { useStore } from '../lib/store-context';
import { useAuth } from '../lib/auth-context';
import {
  PaymentMethodSelector,
  PaymentOperatorBadge,
  OPERATOR_META,
  detectOperatorFromPhone,
  type PaymentMethodCodeType,
} from '../components/PaymentOperatorLogos';
import type { DisputeEligibility, OfficialInvoice, Order, PlatformPricing } from '../lib/types';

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

function resolveOrderDisputeEligibility(order: Order): DisputeEligibility {
  if (order.disputeEligibility) {
    return order.disputeEligibility;
  }

  const customerCity = order.deliveryAddress?.ville || order.deliveryAddress?.commune || null;
  const vendorCities = (order.subOrders || [])
    .map((so) => so.store?.city)
    .filter((c): c is string => Boolean(c));

  const matchedVendorCity =
    vendorCities.find((vc) => areSameCity(customerCity, vc)) || vendorCities[0] || null;
  const sameCity = Boolean(customerCity && vendorCities.some((vc) => areSameCity(customerCity, vc)));

  const refRaw = order.deliveredAt || order.paidAt || order.createdAt;
  const refDate = refRaw ? new Date(refRaw) : null;
  const hasValidRef = Boolean(refDate && !Number.isNaN(refDate.getTime()));
  const deadlineDate =
    hasValidRef && refDate
      ? new Date(refDate.getTime() + SAME_CITY_DISPUTE_WINDOW_HOURS * 3600 * 1000)
      : null;
  const msRemaining = deadlineDate ? deadlineDate.getTime() - Date.now() : 0;
  const hoursRemaining = deadlineDate ? Math.max(0, Number((msRemaining / 3600000).toFixed(1))) : 0;
  const expired = Boolean(sameCity && deadlineDate && msRemaining <= 0);

  return {
    canOpenDispute: !expired,
    sameCity,
    customerCity,
    vendorCity: matchedVendorCity,
    windowHours: SAME_CITY_DISPUTE_WINDOW_HOURS,
    deadlineAt: sameCity && deadlineDate ? deadlineDate.toISOString() : null,
    hoursRemaining: sameCity ? hoursRemaining : 0,
    reasonIfBlocked: expired
      ? `Le délai de ${SAME_CITY_DISPUTE_WINDOW_HOURS}h pour déclarer un litige est expiré (client et vendeur dans la même ville).`
      : null,
  };
}

export function OrdersListPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { formatPrimaryPrice, exchangeRate } = useStore();
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [filterTab, setFilterTab] = useState<'ALL' | 'UNPAID' | 'PAID' | 'COMPLETED'>('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [payingOrderId, setPayingOrderId] = useState<string | null>(null);
  const [updatingReminderOrderId, setUpdatingReminderOrderId] = useState<string | null>(null);
  const [expandedPayOrderId, setExpandedPayOrderId] = useState<string | null>(null);
  const [selectedMethod, setSelectedMethod] = useState<PaymentMethodCodeType>('MOBILE_MONEY_MPESA');
  const [payPhone, setPayPhone] = useState(user?.phone || '+243820001122');

  // Dispute modal state
  const [disputeOrder, setDisputeOrder] = useState<Order | null>(null);
  const [disputeReason, setDisputeReason] = useState('PRODUCT_NOT_RECEIVED');
  const [disputeSeverity, setDisputeSeverity] = useState<'MEDIUM' | 'HIGH'>('MEDIUM');
  const [disputeDescription, setDisputeDescription] = useState('');
  const [disputeEvidenceImages, setDisputeEvidenceImages] = useState<
    { name: string; dataUrl: string; stats?: CompressedImageResult }[]
  >([]);
  const [disputeUploadError, setDisputeUploadError] = useState<string | null>(null);
  const [disputeSending, setDisputeSending] = useState(false);

  // Invoice modal state
  const [invoiceOrder, setInvoiceOrder] = useState<Order | null>(null);
  const [invoiceDetails, setInvoiceDetails] = useState<OfficialInvoice | null>(null);
  const [invoiceLoading, setInvoiceLoading] = useState(false);
  const [downloadingInvoiceId, setDownloadingInvoiceId] = useState<string | null>(null);
  const [copiedDownloadId, setCopiedDownloadId] = useState<string | null>(null);
  const [pricing, setPricing] = useState<PlatformPricing | null>(null);

  function load() {
    setLoading(true);
    setError(null);
    api
      .get<Order[]>('/orders')
      .then(({ data }) => setOrders(data || []))
      .catch(() => setError('Impossible de charger vos commandes.'))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load();
    api
      .get<PlatformPricing>('/platform/pricing')
      .then(({ data }) => {
        if (data) setPricing(data);
      })
      .catch(() => {});
  }, []);

  async function handlePayOrder(orderId: string) {
    setPayingOrderId(orderId);
    setActionMessage(null);
    try {
      const { data } = await api.post<{
        status?: string;
        paymentStatus?: string;
        operatorLabel?: string;
        message?: string;
        ussdCode?: string;
      }>(`/orders/${orderId}/pay`, {
        methodCode: selectedMethod,
        phoneNumber: payPhone || '+243820001122',
      });
      setExpandedPayOrderId(null);
      const status = (data.status || data.paymentStatus || '').toUpperCase();
      const operatorLabel = data.operatorLabel || OPERATOR_META[selectedMethod]?.label || 'Mobile Money';
      if (status === 'SUCCESS') {
        setActionMessage(data.message || `Paiement validé via ${operatorLabel}.`);
      } else if (status === 'PENDING' || status === 'PROCESSING') {
        const ussdNote = data.ussdCode ? ` Code USSD : ${data.ussdCode}.` : '';
        setActionMessage(
          data.message ||
            `Demande envoyée via ${operatorLabel} (MaishaPay). Validez le paiement au nom de MaishaPay avec votre code PIN sur le téléphone.${ussdNote} La commande reste impayée jusque-là.`,
        );
      } else {
        setActionMessage(data.message || 'Le fournisseur n’a pas confirmé le paiement.');
      }
      load();
    } catch (error: unknown) {
      const apiMessage = isAxiosError<{ message?: string | string[] }>(error)
        ? error.response?.data?.message
        : undefined;
      setActionMessage(
        Array.isArray(apiMessage)
          ? apiMessage.join(' ')
          : apiMessage || 'Erreur lors du règlement de la commande.',
      );
    } finally {
      setPayingOrderId(null);
    }
  }

  async function handleDiscussDelivery(order: Order) {
    try {
      const { data } = await api.post<{ id: string }>('/chat/conversations', {
        type: 'CUSTOMER_DELIVERY',
        orderId: order.id,
        orderNumber: order.orderNumber,
        storeId: 'store-logistics',
        storeName: 'Coursier / Livraison ZandoGo',
        productTitle: `Livraison ${order.orderNumber}`,
        productPriceUsd: order.deliveryFee ?? 3.5,
      });
      navigate('/chat', { state: { conversationId: data.id } });
    } catch {
      navigate('/chat');
    }
  }

  async function handleReleaseEscrow(orderId: string) {
    try {
      await api.post(`/orders/${orderId}/release-escrow`);
      setActionMessage('Merci ! La livraison a été confirmée et les fonds ont été débloqués au vendeur.');
      load();
    } catch {
      setActionMessage('Erreur lors de la confirmation.');
    }
  }

  async function handleTogglePaymentReminder(order: Order) {
    const nextDisabled = !order.paymentReminderDisabled;
    setUpdatingReminderOrderId(order.id);
    setActionMessage(null);
    try {
      const { data } = await api.patch<{
        orderId: string;
        paymentReminderDisabled: boolean;
      }>(`/orders/${encodeURIComponent(order.id)}/payment-reminder`, {
        disabled: nextDisabled,
      });
      const resolvedDisabled = Boolean(data?.paymentReminderDisabled ?? nextDisabled);
      setOrders((prev) =>
        prev.map((item) =>
          item.id === order.id ? { ...item, paymentReminderDisabled: resolvedDisabled } : item,
        ),
      );
      setActionMessage(
        resolvedDisabled
          ? `Rappels hebdomadaires désactivés uniquement pour la commande ${order.orderNumber}.`
          : `Rappels hebdomadaires réactivés pour la commande ${order.orderNumber}.`,
      );
    } catch (error: unknown) {
      const apiMessage = isAxiosError<{ message?: string | string[] }>(error)
        ? error.response?.data?.message
        : undefined;
      setActionMessage(
        Array.isArray(apiMessage)
          ? apiMessage.join(' ')
          : apiMessage || 'Impossible de mettre à jour le rappel pour cette commande.',
      );
    } finally {
      setUpdatingReminderOrderId(null);
    }
  }

  async function handleDisputePhotoSelect(e: ChangeEvent<HTMLInputElement>) {
    setDisputeUploadError(null);
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;

    const added: { name: string; dataUrl: string; stats: CompressedImageResult }[] = [];
    for (const file of files) {
      const msg = validateFile(file, 'DISPUTE_EVIDENCE');
      if (msg) {
        setDisputeUploadError(msg);
        continue;
      }
      try {
        const result = await readCompressedImageDataUrl(file);
        added.push({ name: file.name, dataUrl: result.dataUrl, stats: result });
      } catch (err: any) {
        setDisputeUploadError(err?.message || 'Erreur lors du chargement de la photo.');
      }
    }

    if (added.length > 0) {
      setDisputeEvidenceImages((prev) => [...prev, ...added].slice(0, 3));
    }
  }

  async function fetchOrderInvoice(order: Order): Promise<OfficialInvoice> {
    try {
      const { data } = await api.get<OfficialInvoice>(`/orders/${order.id}/invoice`);
      if (data?.invoiceNumber) return data;
    } catch {
      // Fallback below
    }
    return buildFallbackInvoiceFromOrder(order, user, exchangeRate);
  }

  async function openInvoiceModal(order: Order) {
    setInvoiceOrder(order);
    setInvoiceDetails(buildFallbackInvoiceFromOrder(order, user, exchangeRate));
    setInvoiceLoading(true);
    try {
      const loaded = await fetchOrderInvoice(order);
      setInvoiceDetails(loaded);
    } finally {
      setInvoiceLoading(false);
    }
  }

  async function handleDownloadOrderInvoice(order: Order, preloaded?: OfficialInvoice | null) {
    setDownloadingInvoiceId(order.id);
    try {
      const inv = preloaded && preloaded.orderId === order.id ? preloaded : await fetchOrderInvoice(order);
      downloadOfficialInvoicePdf(inv);
      setActionMessage(`Facture officielle téléchargée : Facture-${inv.orderNumber}.pdf (${inv.verification.proofCode})`);
    } finally {
      setDownloadingInvoiceId(null);
    }
  }

  async function handleSubmitDispute(e: FormEvent) {
    e.preventDefault();
    if (!disputeOrder || !disputeDescription.trim()) return;
    const eligibility = resolveOrderDisputeEligibility(disputeOrder);
    if (!eligibility.canOpenDispute) {
      setDisputeUploadError(
        eligibility.reasonIfBlocked ||
          'Le délai de 48h pour déclarer un litige est expiré (client et vendeur dans la même ville).',
      );
      return;
    }
    setDisputeSending(true);
    setDisputeUploadError(null);
    try {
      const evidencePayload = isRealApiMode
        ? await Promise.all(
            disputeEvidenceImages.map((img) =>
              uploadFile(dataUrlToFile(img.dataUrl, img.name), 'DISPUTE_EVIDENCE'),
            ),
          )
        : disputeEvidenceImages.map((img) => img.dataUrl);

      await api.post('/disputes', {
        orderId: disputeOrder.id,
        orderNumber: disputeOrder.orderNumber,
        reasonCategory: disputeReason,
        severity: disputeSeverity,
        description: disputeDescription.trim(),
        evidenceUrls: evidencePayload,
        evidenceImages: evidencePayload,
      });
      setDisputeOrder(null);
      setDisputeDescription('');
      setDisputeEvidenceImages([]);
      setDisputeUploadError(null);
      setActionMessage(
        disputeSeverity === 'HIGH'
          ? `Litige critique enregistré pour ${disputeOrder.orderNumber}. Le séquestre et les retraits du vendeur sont gelés le temps de l’arbitrage.`
          : `Litige enregistré pour ${disputeOrder.orderNumber}. Les fonds sont gelés sous séquestre et l’équipe d’arbitrage statuera sous 48h.`,
      );
      load();
    } catch (err: any) {
      const msg = err?.response?.data?.message;
      setDisputeUploadError(Array.isArray(msg) ? msg.join(' ') : (err?.message || msg || 'Impossible d’ouvrir le litige.'));
    } finally {
      setDisputeSending(false);
    }
  }

  const filteredOrders = orders.filter((order) => {
    const isUnpaid = order.status === 'PENDING_PAYMENT' || order.isPaid === false;
    if (filterTab === 'UNPAID' && !isUnpaid) return false;
    if (filterTab === 'PAID' && (isUnpaid || order.status === 'COMPLETED')) return false;
    if (filterTab === 'COMPLETED' && order.status !== 'COMPLETED') return false;

    if (searchTerm.trim()) {
      const q = searchTerm.toLowerCase();
      const matchesNumber = order.orderNumber.toLowerCase().includes(q);
      const matchesProduct = order.subOrders?.some((so) =>
        so.items?.some((it) => it.productTitle?.toLowerCase().includes(q)),
      );
      return matchesNumber || matchesProduct;
    }
    return true;
  });

  const unpaidCount = orders.filter((o) => o.status === 'PENDING_PAYMENT' || o.isPaid === false).length;
  const paidCount = orders.filter((o) => o.status !== 'PENDING_PAYMENT' && o.isPaid !== false && o.status !== 'COMPLETED').length;

  return (
    <div className="mx-auto max-w-5xl px-3 py-3 sm:px-6 sm:py-5">
      {/* Page Title */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-encre/10 pb-6">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-seve uppercase tracking-wider">
            <span className="px-3 py-0.5 rounded-full bg-seve/10 border border-seve/25 text-seve flex items-center gap-1.5 font-bold text-[10px]">
              <Package className="w-3.5 h-3.5 text-seve" />
              <span>Gestion des Commandes Acheteur</span>
            </span>
          </div>
          <h1 className="mt-2 font-display text-2xl lg:text-3xl font-extrabold text-nuit tracking-tight">
            Vos Commandes sur ZandoGo
          </h1>
          <p className="mt-1 text-xs text-encre/60">
            Consultez vos commandes, imprimez vos reçus proforma, suivez vos coursiers GPS ou ouvrez un arbitrage séquestre.
          </p>
        </div>

        <Link
          to="/products"
          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-card bg-seve hover:bg-seve/90 text-brume font-display font-bold text-xs transition shadow-xs"
        >
          <span>Parcourir le catalogue</span>
          <ArrowRight className="w-4 h-4" />
        </Link>
      </div>

      {actionMessage && (
        <div className="mt-6 p-4 rounded-card bg-seve/10 border border-seve/25 text-xs font-medium text-seve flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-seve shrink-0" />
          <span>{actionMessage}</span>
        </div>
      )}

      {error && (
        <div className="mt-6 rounded-card bg-wax/10 border border-wax/25 p-4 text-xs text-wax flex items-center justify-between">
          <span>{error}</span>
          <button onClick={load} className="underline font-semibold">
            Réessayer
          </button>
        </div>
      )}

      {/* Segmented Filter Tabs + Search */}
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-b border-encre/10 pb-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setFilterTab('ALL')}
            className={`px-4 py-2 rounded-card text-xs font-semibold transition ${
              filterTab === 'ALL'
                ? 'bg-nuit text-brume shadow-xs font-display'
                : 'bg-white text-encre/70 hover:bg-encre/5 border border-encre/15'
            }`}
          >
            Toutes ({orders.length})
          </button>

          <button
            type="button"
            onClick={() => setFilterTab('UNPAID')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-card text-xs font-semibold transition ${
              filterTab === 'UNPAID'
                ? 'bg-nuit text-safran font-display font-bold border border-safran/50 shadow-xs'
                : 'bg-white text-encre/80 hover:bg-safran/15 border border-encre/15'
            }`}
          >
            <Clock className="w-3.5 h-3.5 text-safran" />
            <span>À payer ({unpaidCount})</span>
          </button>

          <button
            type="button"
            onClick={() => setFilterTab('PAID')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-card text-xs font-semibold transition ${
              filterTab === 'PAID'
                ? 'bg-seve text-brume font-display font-bold shadow-xs'
                : 'bg-white text-encre/80 hover:bg-seve/10 border border-encre/15'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Séquestre Actif ({paidCount})</span>
          </button>

          <button
            type="button"
            onClick={() => setFilterTab('COMPLETED')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-card text-xs font-semibold transition ${
              filterTab === 'COMPLETED'
                ? 'bg-encre text-brume font-display font-bold shadow-xs'
                : 'bg-white text-encre/70 hover:bg-encre/5 border border-encre/15'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>Clôturées</span>
          </button>
        </div>

        <div className="relative w-full sm:w-56">
          <Search className="absolute left-3 top-2.5 w-3.5 h-3.5 text-encre/40" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="N° commande ou article…"
            className="w-full pl-8 pr-3 py-2 rounded-card border border-encre/15 bg-white text-xs outline-none focus:border-seve"
          />
        </div>
      </div>

      {/* Orders List */}
      {loading ? (
        <div className="mt-8 space-y-4">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-32 rounded-card bg-encre/5 animate-pulse" />
          ))}
        </div>
      ) : filteredOrders.length === 0 ? (
        <div className="mt-8 py-20 text-center rounded-card border border-dashed border-encre/20 bg-white p-8">
          <Package className="w-12 h-12 text-encre/20 mx-auto mb-3" />
          <h3 className="text-base font-display font-semibold text-nuit">Aucune commande trouvée</h3>
          <p className="text-xs text-encre/60 mt-1 max-w-sm mx-auto">
            {filterTab === 'UNPAID'
              ? 'Toutes vos commandes ont été réglées avec succès !'
              : 'Vous n’avez aucune commande correspondant à ce critère.'}
          </p>
        </div>
      ) : (
        <div className="mt-6 space-y-4">
          {filteredOrders.map((order) => {
            const isUnpaid = order.status === 'PENDING_PAYMENT' || order.isPaid === false;
            const isCompleted = order.status === 'COMPLETED';
            const isDisputed = order.status === 'DISPUTED';
            const isEscrowActive =
              !isUnpaid &&
              !isCompleted &&
              !isDisputed &&
              (order.escrowStatus === 'HELD' ||
                order.status === 'OUT_FOR_DELIVERY' ||
                order.status === 'ESCROW_HELD' ||
                order.status === 'DELIVERED');
            const canEvaluateDispute =
              !isUnpaid &&
              !isCompleted &&
              !isDisputed &&
              (isEscrowActive ||
                order.status === 'PAID' ||
                order.status === 'PROCESSING' ||
                order.status === 'SHIPPED');
            const disputeEligibility = resolveOrderDisputeEligibility(order);

            return (
              <div
                key={order.id}
                className={`rounded-card border bg-white p-6 shadow-xs transition hover:shadow-md ${
                  isDisputed
                    ? 'border-wax/50 ring-1 ring-wax/15'
                    : isUnpaid
                    ? 'border-safran/50 ring-1 ring-safran/20'
                    : 'border-encre/10'
                }`}
              >
                {/* Header Strip */}
                <div className="flex flex-wrap items-start justify-between gap-4 pb-4 border-b border-encre/10">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-display font-bold text-nuit text-base">{order.orderNumber}</span>
                      <span className="text-encre/20">·</span>
                      <span className="text-xs text-encre/60 font-mono">
                        {new Date(order.createdAt).toLocaleDateString('fr-FR', {
                          day: '2-digit',
                          month: 'short',
                          year: 'numeric',
                        })}
                      </span>
                    </div>

                    <p className="mt-1 text-xs text-encre/70">
                      Transport :{' '}
                      <strong className="text-nuit font-display">
                        {order.deliveryOption?.name || 'Fret ZandoGo RDC'}
                      </strong>
                      {order.deliveryFee !== undefined && (
                        <span className="ml-1 text-encre/50 font-mono tabular-nums">
                          ({order.deliveryFee === 0 ? 'Frais offerts' : `+${formatPrimaryPrice(order.deliveryFee)}`})
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="text-right">
                    <p className="font-display text-xl font-bold tabular-nums text-nuit">
                      {formatPrimaryPrice(order.total)}
                    </p>

                    {isDisputed ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-wax bg-wax/10 border border-wax/25 px-2.5 py-0.5 rounded-full mt-1">
                        <AlertTriangle className="w-3 h-3 text-wax" />
                        <span>Litige en cours d’arbitrage</span>
                      </span>
                    ) : isUnpaid ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-nuit bg-safran/20 border border-safran/40 px-2.5 py-0.5 rounded-full mt-1">
                        <Clock className="w-3 h-3 text-nuit" />
                        <span>Non payée — En attente</span>
                      </span>
                    ) : isCompleted ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-encre/70 bg-encre/5 px-2.5 py-0.5 rounded-full mt-1">
                        <CheckCircle2 className="w-3 h-3 text-seve" />
                        <span>Clôturée & Fonds versés</span>
                      </span>
                    ) : order.escrowStatus === 'RELEASED_TO_VENDOR' ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-seve bg-seve/10 border border-seve/25 px-2.5 py-0.5 rounded-full mt-1">
                        <CheckCircle2 className="w-3 h-3 text-seve" />
                        <span>Payée · Versée au vendeur</span>
                      </span>
                    ) : (
                      <div className="flex flex-col items-end gap-1 mt-1">
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-seve bg-seve/10 border border-seve/25 px-2.5 py-0.5 rounded-full">
                          <ShieldCheck className="w-3 h-3 text-seve" />
                          <span>Payée — Séquestre Actif</span>
                        </span>
                        {(order.escrowReleaseAt || order.paidAt) && (
                          <span className="text-[10px] font-mono text-encre/60">
                            {(() => {
                              const rel =
                                order.escrowReleaseAt ||
                                new Date(new Date(order.paidAt!).getTime() + 48 * 3600 * 1000).toISOString();
                              const msLeft = new Date(rel).getTime() - Date.now();
                              if (msLeft <= 0) return 'Délai 48h écoulé';
                              return `Délai 48h : ${Math.floor(msLeft / 3600000)}h ${Math.floor((msLeft % 3600000) / 60000)}m restantes`;
                            })()}
                          </span>
                        )}
                      </div>
                    )}
                    {order.chargedTotal && order.chargedTotal > Number(order.total) && (
                      <p className="text-[10px] font-mono text-encre/60 mt-1">
                        Débité : {formatPrimaryPrice(order.chargedTotal)} (dont {order.transactionFeePercent ?? 3.5}% frais)
                      </p>
                    )}
                  </div>
                </div>

                {/* Sub-orders & Ordered Items */}
                <div className="py-4 space-y-2">
                  {order.subOrders?.map((so) => (
                    <div key={so.id} className="text-xs text-encre/80">
                      <div className="flex items-center justify-between text-encre/60 font-medium mb-1">
                        <span>
                          Boutique : <strong className="text-nuit font-display">{so.store?.storeName}</strong>
                        </span>
                        <span className="font-mono">{so.items?.length || 1} article(s)</span>
                      </div>
                      <div className="space-y-1">
                        {so.items?.map((item) => (
                          <div
                            key={item.id}
                            className="flex items-center justify-between p-2 rounded-lg bg-brume/60 text-xs"
                          >
                            <span className="font-medium text-encre">{item.productTitle}</span>
                            <span className="font-mono text-encre/70 tabular-nums">
                              Qté : {item.quantity || 1} · {formatPrimaryPrice(item.unitPrice || 0)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                {/* Digital Download Attachment (Automatic System Delivery) */}
                {order.digitalDownloads && order.digitalDownloads.length > 0 && !isUnpaid && (
                  <div className="p-4 rounded-card bg-safran/15 border border-safran/40 space-y-2.5 my-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-display font-bold text-nuit">
                        <FileText className="w-4 h-4 text-seve shrink-0" />
                        <span>Livre / Document PDF envoyé automatiquement par le système</span>
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-seve text-brume text-[10px] font-display font-bold">
                        Sans intervention vendeur
                      </span>
                    </div>
                    <div className="space-y-2">
                      {order.digitalDownloads.map((dl) => {
                        const fullLink = `${window.location.origin}${dl.downloadUrl}`;
                        const copyKey = `${order.id}-${dl.productId}`;
                        return (
                          <div
                            key={dl.productId}
                            className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-card bg-white border border-encre/10"
                          >
                            <div className="min-w-0">
                              <p className="font-display font-semibold text-xs text-nuit">{dl.title}</p>
                              <p className="text-[11px] font-mono text-encre/60 truncate">{dl.fileName}</p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard?.writeText(fullLink).catch(() => {});
                                  setCopiedDownloadId(copyKey);
                                  setTimeout(() => setCopiedDownloadId(null), 2000);
                                }}
                                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-card border border-encre/15 hover:border-safran text-[11px] font-semibold text-nuit transition"
                              >
                                {copiedDownloadId === copyKey ? (
                                  <Check className="w-3.5 h-3.5 text-seve" />
                                ) : (
                                  <Copy className="w-3.5 h-3.5" />
                                )}
                                <span>{copiedDownloadId === copyKey ? 'Lien copié' : 'Copier le lien'}</span>
                              </button>
                              <a
                                href={dl.downloadUrl}
                                download={dl.fileName}
                                onClick={() =>
                                  setActionMessage(`Téléchargement du fichier PDF démarré : ${dl.fileName}`)
                                }
                                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-card bg-seve hover:bg-seve/90 text-brume text-xs font-display font-semibold transition"
                              >
                                <Download className="w-3.5 h-3.5" />
                                <span>Télécharger ({dl.fileName})</span>
                              </a>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {(order.paymentRef || order.paymentOperator) && (
                  <div className="text-[11px] font-mono text-encre/60 flex flex-wrap items-center gap-3 pb-2">
                    <PaymentOperatorBadge operator={order.paymentOperator} refCode={order.paymentRef} />
                    <span>Notifications SMS ZandoGo</span>
                  </div>
                )}

                {isUnpaid && expandedPayOrderId === order.id && (
                  <div className="my-3 p-4 rounded-card bg-brume/80 border border-seve/30 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-display font-bold text-nuit">
                        Choisissez votre opérateur de paiement
                      </span>
                      <button
                        type="button"
                        onClick={() => setExpandedPayOrderId(null)}
                        className="text-xs text-encre/50 hover:text-nuit"
                      >
                        Fermer
                      </button>
                    </div>
                    <PaymentMethodSelector
                      value={selectedMethod}
                      onChange={setSelectedMethod}
                      includeCash={!order.noDeliveryNeeded}
                      autoDetectedCode={detectOperatorFromPhone(payPhone)}
                    />
                    {(() => {
                      const isCash = selectedMethod === 'CASH_ON_DELIVERY';
                      const isCard = selectedMethod === 'CARD_STRIPE';
                      const totals = computeDisplayedPaymentTotals(
                        Number(order.total || 0),
                        Number(pricing?.paymentTransactionFeePercent ?? 0),
                        isCash,
                        !isCash && !isCard,
                      );
                      return (
                        <>
                          <div className="p-3 rounded-card bg-white border border-encre/15 text-xs space-y-1">
                            {(totals.zandogoFeePercent > 0 || totals.maishaPayFeePercent > 0) && (
                              <div className="flex justify-between text-encre/70">
                                <span>Sous-total commande</span>
                                <span className="font-mono">{formatPrimaryPrice(totals.baseAmount)}</span>
                              </div>
                            )}
                            {totals.zandogoFeePercent > 0 && (
                              <div className="flex justify-between text-encre/70">
                                <span>Frais de service ZandoGo ({totals.zandogoFeePercent}%)</span>
                                <span className="font-mono">+{formatPrimaryPrice(totals.zandogoFeeAmount)}</span>
                              </div>
                            )}
                            {totals.maishaPayFeePercent > 0 && (
                              <div className="flex justify-between text-encre/70">
                                <span>Frais MaishaPay ({totals.maishaPayFeePercent}%)</span>
                                <span className="font-mono">+{formatPrimaryPrice(totals.maishaPayFeeAmount)}</span>
                              </div>
                            )}
                            <div
                              className={`flex justify-between font-display font-bold text-nuit ${
                                totals.zandogoFeePercent > 0 || totals.maishaPayFeePercent > 0
                                  ? 'pt-1 border-t border-encre/10'
                                  : ''
                              }`}
                            >
                              <span>
                                {isCash
                                  ? 'Total à régler à la livraison'
                                  : isCard
                                  ? 'Total ZandoGo à payer'
                                  : 'Total à payer (écran PIN MaishaPay)'}
                              </span>
                              <span className="text-seve">{formatPrimaryPrice(totals.finalPayableTotal)}</span>
                            </div>
                            {!isCash && (
                              <p className="text-[11px] text-encre/60 leading-snug pt-0.5">
                                {isCard ? (
                                  <>
                                    {totals.zandogoFeePercent > 0
                                      ? `Ce total inclut les frais ZandoGo (${totals.zandogoFeePercent} %). `
                                      : 'ZandoGo n’ajoute aucun frais (0 %). '}
                                    Des frais bancaires ou de passerelle peuvent s’ajouter lors du paiement.
                                  </>
                                ) : (
                                  <>
                                    Paiement traité via <strong>MaishaPay</strong> : sur l’écran de saisie du code PIN, le nom affiché sera <strong>MaishaPay</strong>. Ce montant inclut déjà les frais <strong>MaishaPay ({totals.maishaPayFeePercent}%)</strong> (sans double prélèvement ; montant net transmis : {formatPrimaryPrice(totals.sentToGateway)}).
                                  </>
                                )}
                              </p>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 pt-1">
                            <input
                              type="tel"
                              value={payPhone}
                              onChange={(e) => {
                                const next = e.target.value;
                                setPayPhone(next);
                                const detected = detectOperatorFromPhone(next);
                                if (detected && selectedMethod !== 'CARD_STRIPE' && selectedMethod !== 'CASH_ON_DELIVERY') {
                                  setSelectedMethod(detected);
                                }
                              }}
                              placeholder="+243 820 001 122"
                              className="flex-1 min-w-[180px] rounded-card border border-encre/20 bg-white px-3 py-2 text-xs font-mono text-nuit outline-none focus:border-seve"
                            />
                            <button
                              type="button"
                              disabled={payingOrderId === order.id}
                              onClick={() => handlePayOrder(order.id)}
                              className="inline-flex items-center gap-2 px-5 py-2 rounded-card bg-seve hover:bg-seve/90 text-brume font-display font-bold text-xs transition shadow-xs disabled:opacity-50"
                            >
                              <CreditCard className="w-4 h-4" />
                              <span>
                                {payingOrderId === order.id
                                  ? 'Validation…'
                                  : `Payer ${formatPrimaryPrice(totals.finalPayableTotal)} (${OPERATOR_META[selectedMethod]?.shortLabel || 'Mobile Money'})`}
                              </span>
                            </button>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                )}

                {/* Footer Action Strip */}
                <div className="pt-4 border-t border-encre/10 flex flex-wrap items-center justify-between gap-4">
                  <div className="text-xs text-encre/60">
                    {isUnpaid ? (
                      <span className="text-encre font-medium flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 text-safran" />
                        <span>Négociez la livraison avec le livreur ou réglez par Mobile Money / Carte.</span>
                      </span>
                    ) : (
                      <span className="text-seve font-medium flex items-center gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5 text-seve" />
                        <span>Fonds sécurisés sous séquestre jusqu’à validation.</span>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      disabled={downloadingInvoiceId === order.id}
                      onClick={() => handleDownloadOrderInvoice(order)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-card bg-nuit text-safran hover:bg-nuit/90 text-xs font-display font-bold transition shadow-xs disabled:opacity-50"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>{downloadingInvoiceId === order.id ? 'PDF…' : 'Télécharger Facture PDF'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => openInvoiceModal(order)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-card border border-encre/15 hover:border-nuit text-xs font-semibold text-encre transition"
                    >
                      <Printer className="w-3.5 h-3.5 text-encre/60" />
                      <span>Détails Facture</span>
                    </button>

                    {isUnpaid && !order.noDeliveryNeeded && (
                      <button
                        type="button"
                        onClick={() => handleDiscussDelivery(order)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-card border border-seve/40 bg-seve/5 hover:bg-seve/10 text-seve text-xs font-display font-bold transition"
                      >
                        <MessageSquare className="w-3.5 h-3.5" />
                        <span>Discuter livraison + Maps</span>
                      </button>
                    )}

                    {isUnpaid && (
                      <button
                        type="button"
                        disabled={updatingReminderOrderId === order.id}
                        onClick={() => void handleTogglePaymentReminder(order)}
                        aria-pressed={!order.paymentReminderDisabled}
                        className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-card border text-xs font-semibold transition disabled:opacity-50 ${
                          order.paymentReminderDisabled
                            ? 'border-encre/15 bg-brume/60 text-encre/60 hover:border-seve hover:text-seve'
                            : 'border-safran/50 bg-safran/10 text-nuit hover:bg-safran/20'
                        }`}
                        title={
                          order.paymentReminderDisabled
                            ? 'Réactiver les rappels hebdomadaires pour cette commande'
                            : 'Désactiver les rappels hebdomadaires uniquement pour cette commande'
                        }
                      >
                        {order.paymentReminderDisabled ? (
                          <BellOff className="w-3.5 h-3.5 shrink-0" />
                        ) : (
                          <Bell className="w-3.5 h-3.5 shrink-0 text-seve" />
                        )}
                        <span>
                          {updatingReminderOrderId === order.id
                            ? 'Mise à jour…'
                            : order.paymentReminderDisabled
                            ? 'Rappel désactivé · Réactiver'
                            : 'Rappel 7j actif · Désactiver'}
                        </span>
                      </button>
                    )}

                    {isUnpaid && (
                      <button
                        type="button"
                        disabled={payingOrderId === order.id}
                        onClick={() =>
                          expandedPayOrderId === order.id
                            ? handlePayOrder(order.id)
                            : setExpandedPayOrderId(order.id)
                        }
                        className="inline-flex items-center gap-2 px-5 py-2 rounded-card bg-seve hover:bg-seve/90 text-brume font-display font-bold text-xs transition shadow-xs disabled:opacity-50"
                      >
                        <CreditCard className="w-4 h-4" />
                        <span>
                          {payingOrderId === order.id
                            ? 'Paiement en cours…'
                            : expandedPayOrderId === order.id
                            ? `Payer via ${OPERATOR_META[selectedMethod]?.shortLabel}`
                            : 'Choisir opérateur & Payer'}
                        </span>
                      </button>
                    )}

                    {canEvaluateDispute &&
                      (disputeEligibility.canOpenDispute ? (
                        <button
                          type="button"
                          onClick={() => {
                            setDisputeOrder(order);
                            setDisputeEvidenceImages([]);
                            setDisputeUploadError(null);
                          }}
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-card border border-wax/40 text-wax hover:bg-wax/10 text-xs font-semibold transition"
                        >
                          <AlertTriangle className="w-3.5 h-3.5" />
                          <span>
                            {disputeEligibility.sameCity && disputeEligibility.hoursRemaining > 0
                              ? `Litige (${Math.ceil(disputeEligibility.hoursRemaining)}h)`
                              : 'Litige'}
                          </span>
                        </button>
                      ) : (
                        <span
                          title={disputeEligibility.reasonIfBlocked || undefined}
                          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-card bg-encre/5 border border-encre/15 text-encre/60 text-xs font-medium"
                        >
                          <Clock className="w-3.5 h-3.5 text-encre/45" />
                          <span>Délai litige 48h expiré (même ville)</span>
                        </span>
                      ))}

                    {isEscrowActive && (
                      <button
                        type="button"
                        onClick={() => handleReleaseEscrow(order.id)}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-card bg-seve hover:bg-seve/90 text-brume text-xs font-display font-bold transition shadow-xs"
                      >
                        <CheckCircle2 className="w-4 h-4" />
                        <span>Confirmer réception</span>
                      </button>
                    )}

                    {!isUnpaid && !isCompleted && !order.noDeliveryNeeded && (
                      <Link
                        to={`/orders/${order.id}/tracking`}
                        className="inline-flex items-center gap-1.5 px-4 py-2 rounded-card border border-encre/20 hover:border-seve text-xs font-semibold text-encre transition"
                      >
                        <Truck className="w-3.5 h-3.5 text-seve" />
                        <span>Suivi GPS</span>
                      </Link>
                    )}
                  </div>
                </div>
                {isUnpaid && (
                  <p className="text-[11px] text-encre/55 px-1">
                    {order.paymentReminderDisabled
                      ? 'Rappels hebdomadaires désactivés uniquement pour cette commande.'
                      : 'Rappel automatique après 7 jours sans paiement, puis chaque semaine jusqu’au règlement ou à la désactivation pour cette commande.'}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Open Dispute Modal */}
      {disputeOrder && (
        <div className="fixed inset-0 z-50 bg-nuit/75 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSubmitDispute}
            className="bg-white rounded-card max-w-md w-full p-6 shadow-2xl border border-encre/10 space-y-4 my-8"
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display font-bold text-lg text-nuit">
                Ouvrir un litige — {disputeOrder.orderNumber}
              </h3>
              <button
                type="button"
                onClick={() => {
                  setDisputeOrder(null);
                  setDisputeEvidenceImages([]);
                  setDisputeUploadError(null);
                }}
                className="text-encre/40 hover:text-nuit"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs text-encre/65">
              Les fonds restent gelés sous séquestre pendant l’examen par l’équipe d’arbitrage ZandoGo (réponse max sous 48h).
            </p>
            {(() => {
              const modalElig = resolveOrderDisputeEligibility(disputeOrder);
              if (!modalElig.sameCity) return null;
              return (
                <div className="p-2.5 rounded-card bg-safran/15 border border-safran/40 text-[11px] text-nuit">
                  Client et vendeur situés dans la même ville ({modalElig.customerCity || modalElig.vendorCity || 'même localité'}) : déclaration de litige autorisée pendant 48h maximum ({modalElig.hoursRemaining}h restantes).
                </div>
              );
            })()}

            <div>
              <label className="block text-xs font-semibold text-encre/80 mb-1">Motif de la réclamation</label>
              <select
                value={disputeReason}
                onChange={(e) => setDisputeReason(e.target.value)}
                className="w-full rounded-card border border-encre/20 bg-brume/40 px-3.5 py-2 text-xs text-nuit outline-none focus:border-seve"
              >
                <option value="PRODUCT_NOT_RECEIVED">Colis non reçu dans les délais</option>
                <option value="PRODUCT_DAMAGED">Article endommagé ou défectueux</option>
                <option value="WRONG_ITEM">Article reçu non conforme à la commande</option>
                <option value="OTHER">Autre problème commercial</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-encre/80 mb-1">Gravité du litige</label>
              <select
                value={disputeSeverity}
                onChange={(e) => setDisputeSeverity(e.target.value as 'MEDIUM' | 'HIGH')}
                className="w-full rounded-card border border-encre/20 bg-brume/40 px-3.5 py-2 text-xs text-nuit outline-none focus:border-wax"
              >
                <option value="MEDIUM">Standard — Examen sous séquestre (48h)</option>
                <option value="HIGH">Critique — Litige pertinent demandant blocage des retraits vendeur</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-encre/80 mb-1">Détails & Constat *</label>
              <textarea
                required
                rows={3}
                value={disputeDescription}
                onChange={(e) => setDisputeDescription(e.target.value)}
                placeholder="Décrivez précisément le problème constaté…"
                className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-xs text-encre outline-none focus:border-seve"
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="block text-xs font-semibold text-encre/80">
                  Preuves photo (optionnel · {disputeEvidenceImages.length}/3)
                </label>
                {disputeEvidenceImages.length < 3 && (
                  <div className="flex items-center gap-2">
                    <label className="cursor-pointer inline-flex items-center gap-1 px-2.5 py-1 rounded-card bg-seve/10 text-seve border border-seve/25 hover:bg-seve/20 text-[11px] font-display font-bold transition">
                      <ImagePlus className="w-3.5 h-3.5" />
                      <span>Galerie</span>
                      <input
                        type="file"
                        multiple
                        accept={acceptAttribute('DISPUTE_EVIDENCE')}
                        onChange={handleDisputePhotoSelect}
                        className="sr-only"
                      />
                    </label>
                    <label className="cursor-pointer inline-flex items-center gap-1 px-2.5 py-1 rounded-card bg-nuit text-safran hover:bg-nuit/90 text-[11px] font-display font-bold transition">
                      <Camera className="w-3.5 h-3.5" />
                      <span>Caméra</span>
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={handleDisputePhotoSelect}
                        className="sr-only"
                      />
                    </label>
                  </div>
                )}
              </div>
              <p className="text-[11px] text-encre/55">
                JPEG, PNG ou WebP · max 5 Mo/photo. Optimisation automatique WebP/JPEG avant envoi.
              </p>

              {disputeUploadError && <p className="text-[11px] text-wax">{disputeUploadError}</p>}

              {disputeEvidenceImages.length > 0 && (
                <div className="space-y-2">
                  {disputeEvidenceImages.map((img, idx) => (
                    <div
                      key={`${idx}-${img.name}`}
                      className="flex items-center gap-2.5 rounded-lg border border-seve/20 bg-seve/5 p-1.5"
                    >
                      <img src={img.dataUrl} alt={img.name} className="h-12 w-12 rounded object-cover shrink-0" />
                      <div className="min-w-0 flex-1 text-[11px]">
                        <p className="truncate font-semibold text-nuit">{img.name}</p>
                        {img.stats && (
                          <p className="font-mono text-[10px] text-seve">
                            {formatCompressionSummary(img.stats)}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setDisputeEvidenceImages((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="p-1 rounded-full bg-nuit/10 text-encre/70 hover:bg-wax hover:text-white shrink-0"
                        title="Retirer cette photo"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-3 pt-2 border-t border-encre/10">
              <button
                type="button"
                onClick={() => {
                  setDisputeOrder(null);
                  setDisputeEvidenceImages([]);
                  setDisputeUploadError(null);
                }}
                className="px-4 py-2 text-xs text-encre/60 hover:text-nuit font-medium"
              >
                Annuler
              </button>
              <button
                type="submit"
                disabled={disputeSending || !disputeDescription.trim()}
                className="px-5 py-2 rounded-card bg-wax hover:bg-wax/90 text-white font-display font-bold text-xs transition disabled:opacity-50"
              >
                {disputeSending ? 'Envoi…' : 'Bloquer le séquestre & Soumettre'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Official Proof Invoice Modal */}
      {invoiceOrder && invoiceDetails && (
        <div className="fixed inset-0 z-50 bg-nuit/75 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="bg-white rounded-card max-w-xl w-full p-6 shadow-2xl border border-encre/10 space-y-5 my-8 max-h-[92vh] overflow-y-auto">
            <div className="flex items-start justify-between border-b border-encre/10 pb-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="h-7 w-7 rounded-lg bg-nuit text-safran font-display font-bold text-xs flex items-center justify-center">
                    ZG
                  </span>
                  <span className="font-display font-extrabold text-base text-nuit">
                    {invoiceDetails.issuer.name}
                  </span>
                </div>
                <p className="text-[11px] font-mono text-encre/60 mt-1">
                  {invoiceDetails.invoiceNumber} · Commande {invoiceDetails.orderNumber}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setInvoiceOrder(null);
                  setInvoiceDetails(null);
                }}
                className="text-encre/40 hover:text-nuit"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {invoiceLoading && (
              <p className="text-[11px] font-mono text-seve">Actualisation des données certifiées…</p>
            )}

            <div className="grid sm:grid-cols-2 gap-3 text-xs bg-brume/60 p-3.5 rounded-card border border-encre/10">
              <div className="space-y-1">
                <p className="text-[10px] font-display font-bold uppercase tracking-wider text-seve">
                  Acheteur & Livraison
                </p>
                <p className="font-bold text-nuit">{invoiceDetails.buyer.fullName}</p>
                {invoiceDetails.buyer.phone && (
                  <p className="font-mono text-[11px] text-encre/75">{invoiceDetails.buyer.phone}</p>
                )}
                {invoiceDetails.buyer.email && (
                  <p className="text-[11px] text-encre/75">{invoiceDetails.buyer.email}</p>
                )}
                <p className="text-[11px] text-encre/70 pt-0.5">{invoiceDetails.deliveryAddress.formatted}</p>
              </div>

              <div className="space-y-1">
                <p className="text-[10px] font-display font-bold uppercase tracking-wider text-seve">
                  Paiement & Séquestre
                </p>
                <p className="font-semibold text-nuit">
                  {invoiceDetails.payment.operatorLabel} ·{' '}
                  <span className={invoiceDetails.payment.status === 'PAID' ? 'text-seve' : 'text-wax'}>
                    {invoiceDetails.payment.status === 'PAID' ? 'PAYÉE' : 'EN ATTENTE'}
                  </span>
                </p>
                <p className="font-mono text-[11px] text-encre/75">
                  Réf : {invoiceDetails.payment.providerReference}
                </p>
                <p className="text-[11px] text-encre/70">
                  Séquestre : <strong>{invoiceDetails.payment.escrowStatus}</strong>
                </p>
                <p className="text-[11px] text-encre/70">
                  Émise le : {new Date(invoiceDetails.issuedAt).toLocaleString('fr-FR')}
                </p>
              </div>
            </div>

            <div className="border-t border-b border-encre/10 py-3 space-y-2 text-xs">
              {invoiceDetails.items.map((item, idx) => (
                <div key={`${item.title}-${idx}`} className="flex justify-between gap-4">
                  <div>
                    <span className="text-encre font-medium block">
                      {item.quantity} × {item.title}
                    </span>
                    <span className="text-[10px] text-encre/55">
                      {item.storeName}
                      {item.variantLabel ? ` · ${item.variantLabel}` : ''}
                    </span>
                  </div>
                  <span className="font-mono tabular-nums text-nuit shrink-0">
                    ${Number(item.totalPriceUsd).toFixed(2)}
                  </span>
                </div>
              ))}
              <div className="flex justify-between text-encre/60 pt-1">
                <span>Frais logistiques ({invoiceOrder.deliveryOption?.name || 'Standard'})</span>
                <span className="font-mono tabular-nums">${invoiceDetails.totals.deliveryFeeUsd.toFixed(2)}</span>
              </div>
              {invoiceDetails.totals.transactionFeeAmountUsd > 0 && (
                <div className="flex justify-between text-encre/60">
                  <span>Frais de transaction paiement ({invoiceDetails.totals.transactionFeePercent}%)</span>
                  <span className="font-mono tabular-nums">+${invoiceDetails.totals.transactionFeeAmountUsd.toFixed(2)}</span>
                </div>
              )}
            </div>

            <div className="flex items-baseline justify-between">
              <div>
                <span className="font-display font-bold text-sm text-nuit block">Total Exact Débité</span>
                <span className="text-[11px] font-mono text-encre/55 tabular-nums">
                  ≈ {invoiceDetails.totals.chargedTotalCdf.toLocaleString('fr-FR')} CDF (1 USD ={' '}
                  {invoiceDetails.totals.exchangeRateUsdToCdf.toLocaleString('fr-FR')} CDF)
                </span>
              </div>
              <span className="font-display text-2xl font-extrabold text-nuit tabular-nums">
                ${invoiceDetails.totals.chargedTotalUsd.toFixed(2)}
              </span>
            </div>

            <div className="p-3 rounded-card bg-seve/10 border border-seve/25 text-[11px] space-y-1">
              <p className="font-mono font-bold text-nuit">
                Code de preuve ({invoiceDetails.verification.algorithm}) : {invoiceDetails.verification.proofCode}
              </p>
              <p className="text-encre/70">{invoiceDetails.issuer.legalNotice}</p>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-card border border-encre/20 text-nuit text-xs font-display font-semibold hover:border-nuit transition"
              >
                <Printer className="w-4 h-4 text-encre/70" />
                <span>Imprimer</span>
              </button>
              <button
                type="button"
                disabled={downloadingInvoiceId === invoiceOrder.id}
                onClick={() => handleDownloadOrderInvoice(invoiceOrder, invoiceDetails)}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-card bg-nuit text-safran text-xs font-display font-bold hover:bg-nuit/90 transition shadow-xs disabled:opacity-50"
              >
                <Download className="w-4 h-4" />
                <span>Télécharger Facture Officielle (PDF)</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
