import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { isAxiosError } from 'axios';
import {
  CheckCircle2,
  Clock,
  ShieldCheck,
  FileText,
  Download,
  MapPin,
  MessageSquare,
  Handshake,
  Navigation,
  Copy,
  Check,
  Mail,
  Pencil,
} from 'lucide-react';
import { api } from '../lib/api';
import { computeDisplayedPaymentTotals, formatExactUsd } from '../lib/money';
import { buildFallbackInvoiceFromOrder, downloadOfficialInvoicePdf } from '../lib/invoice-pdf';
import { useStore } from '../lib/store-context';
import { useAuth } from '../lib/auth-context';
import { StripePaymentForm } from '../components/StripePaymentForm';
import {
  PaymentMethodSelector,
  PaymentOperatorBadge,
  OPERATOR_META,
  detectOperatorFromPhone,
  type PaymentMethodCodeType,
} from '../components/PaymentOperatorLogos';
import type { Address, Currency, OfficialInvoice, Order, PlatformPricing } from '../lib/types';

function parseGoogleMapsCoords(input: string): { lat: number; lng: number } | null {
  const atMatch = input.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (atMatch) return { lat: Number(atMatch[1]), lng: Number(atMatch[2]) };
  const qMatch = input.match(/[?&](?:q|query|ll)=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (qMatch) return { lat: Number(qMatch[1]), lng: Number(qMatch[2]) };
  const rawMatch = input.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  if (rawMatch) return { lat: Number(rawMatch[1]), lng: Number(rawMatch[2]) };
  return null;
}

export function CheckoutPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { cart, currency: preferredCurrency, refreshCart, formatPrimaryPrice, exchangeRate } = useStore();
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [addressId, setAddressId] = useState<string>('');
  const [showNewAddress, setShowNewAddress] = useState(false);
  const [currency, setCurrency] = useState<Currency>(preferredCurrency);
  const [orderId, setOrderId] = useState<string | null>(null);
  const [orderNumber, setOrderNumber] = useState<string | null>(null);
  const [orderTotal, setOrderTotal] = useState<number>(0);
  const [orderDeliveryFee, setOrderDeliveryFee] = useState<number>(0);
  const [noDeliveryNeeded, setNoDeliveryNeeded] = useState<boolean>(false);
  const [deliveryConvId, setDeliveryConvId] = useState<string | null>(null);
  const [distanceKm, setDistanceKm] = useState<number>(5.2);

  // Pre-payment driver negotiation & Google Maps sharing
  const [proposedDeliveryUsd, setProposedDeliveryUsd] = useState<string>('5');
  const [mapsLinkInput, setMapsLinkInput] = useState<string>('');
  const [negotiationStatusText, setNegotiationStatusText] = useState<string | null>(null);
  const [negotiationBusy, setNegotiationBusy] = useState(false);

  const [method, setMethod] = useState<PaymentMethodCodeType>('MOBILE_MONEY_MPESA');
  const [phoneNumber, setPhoneNumber] = useState(user?.phone || '+243820001122');
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [step, setStep] = useState<'address' | 'payment' | 'done'>('address');
  const [message, setMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [paymentPending, setPaymentPending] = useState(false);
  const [addressesLoading, setAddressesLoading] = useState(true);

  const [deliveryOptions, setDeliveryOptions] = useState<any[]>([]);
  const [selectedDeliveryId, setSelectedDeliveryId] = useState<string>('del-opt-express');
  const [vendorMayChooseAgent, setVendorMayChooseAgent] = useState(false);
  const [vendorDeliveryPricing, setVendorDeliveryPricing] = useState<{
    hasFixedVendorFee: boolean;
    fixedFeeUsd: number | null;
    negotiableWithClient: boolean;
    hasDefaultAgent: boolean;
  }>({
    hasFixedVendorFee: false,
    fixedFeeUsd: null,
    negotiableWithClient: true,
    hasDefaultAgent: false,
  });

  // Post-payment metadata (opérateur Mobile Money / Carte, USSD, notifications SMS et téléchargements numériques)
  const [paymentRef, setPaymentRef] = useState<string | null>(null);
  const [paidOperator, setPaidOperator] = useState<string | null>(null);
  const [ussdCode, setUssdCode] = useState<string | null>(null);
  const [paymentExpiresAt, setPaymentExpiresAt] = useState<string | null>(null);
  const [smsRecipient, setSmsRecipient] = useState<string | null>(null);
  const [digitalDownloads, setDigitalDownloads] = useState<
    { productId: string; title: string; downloadUrl: string; fileName: string; autoDispatched?: boolean }[]
  >([]);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [pricing, setPricing] = useState<PlatformPricing | null>(null);
  const [paidFeePercent, setPaidFeePercent] = useState<number>(0);
  const [paidFeeAmount, setPaidFeeAmount] = useState<number>(0);
  const [paidChargedTotal, setPaidChargedTotal] = useState<number>(0);
  const [invoiceBusy, setInvoiceBusy] = useState(false);
  const [invoiceDownloadedNotice, setInvoiceDownloadedNotice] = useState<string | null>(null);
  const [downloadedInvoiceMeta, setDownloadedInvoiceMeta] = useState<OfficialInvoice | null>(null);

  // Email-based address recovery & inline editing
  const [lookupEmail, setLookupEmail] = useState<string>(user?.email || '');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [lookupNotice, setLookupNotice] = useState<string | null>(null);
  const [editingAddrId, setEditingAddrId] = useState<string | null>(null);
  const [editCommune, setEditCommune] = useState('');
  const [editQuartier, setEditQuartier] = useState('');
  const [editRefPoint, setEditRefPoint] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [newAddressDraft, setNewAddressDraft] = useState({
    commune: '',
    quartier: '',
    referencePoint: '',
    email: user?.email || '',
    coords: null as { lat: number; lng: number } | null,
  });

  const detectedOp = detectOperatorFromPhone(phoneNumber);

  const cartItems = cart?.items ?? [];
  const onlyDigitalInCart =
    cartItems.length > 0 && cartItems.every((it) => it.variant?.product?.productType === 'DIGITAL');

  useEffect(() => {
    api
      .get<Address[]>('/users/me/addresses')
      .then(({ data }) => {
        setAddresses(data);
        if (data.length > 0) setAddressId(data[0].id);
        else setShowNewAddress(true);
      })
      .catch(() => setMessage("Impossible de charger vos adresses. Réessayez ou contactez le support."))
      .finally(() => setAddressesLoading(false));

    api
      .get<any[]>('/delivery/options')
      .then(({ data }) => {
        if (data && data.length > 0) {
          setDeliveryOptions(data);
          setSelectedDeliveryId(data[0].id);
        }
      })
      .catch(() => {});

    api
      .get<PlatformPricing>('/platform/pricing')
      .then(({ data }) => {
        if (data) setPricing(data);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const storeIds = Array.from(
      new Set(
        cartItems
          .filter((it) => it.variant?.product?.productType !== 'DIGITAL')
          .map((it) => it.variant?.product?.store?.id)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    if (storeIds.length === 0) {
      setVendorDeliveryPricing({
        hasFixedVendorFee: false,
        fixedFeeUsd: null,
        negotiableWithClient: true,
        hasDefaultAgent: false,
      });
      return;
    }
    let active = true;
    Promise.all(
      storeIds.map((sid) =>
        api
          .get<{
            deliveryConfig?: {
              hasDefaultAgent?: boolean;
              fixedFeeUsd?: number | null;
              negotiableWithClient?: boolean;
            };
          }>(`/vendors/stores/${sid}`)
          .then(({ data }) => data?.deliveryConfig ?? null)
          .catch(() => null),
      ),
    ).then((configs) => {
      if (!active) return;
      const allFixed = configs.length > 0 && configs.every((c) => c && c.fixedFeeUsd !== null && c.fixedFeeUsd !== undefined);
      const allHaveDefaultAgent = configs.length > 0 && configs.every((c) => Boolean(c?.hasDefaultAgent));
      const fixedTotalCents = allFixed
        ? configs.reduce((acc, c) => acc + Math.round(Number(c!.fixedFeeUsd) * 100), 0)
        : 0;
      setVendorDeliveryPricing({
        hasFixedVendorFee: allFixed,
        fixedFeeUsd: allFixed ? fixedTotalCents / 100 : null,
        negotiableWithClient: allFixed ? configs.some((c) => Boolean(c?.negotiableWithClient)) : true,
        hasDefaultAgent: allHaveDefaultAgent,
      });
    });
    return () => {
      active = false;
    };
  }, [cartItems]);

  const selectedDelivery = deliveryOptions.find((d) => d.id === selectedDeliveryId) || deliveryOptions[0];
  const isClickAndCollect = selectedDeliveryId === 'CLICK_AND_COLLECT';
  const activeVendorFixedFee =
    !onlyDigitalInCart && !isClickAndCollect && vendorDeliveryPricing.hasFixedVendorFee
      ? vendorDeliveryPricing.fixedFeeUsd
      : null;
  const initialDeliveryFee = onlyDigitalInCart
    ? 0
    : activeVendorFixedFee !== null
    ? currency === 'CDF'
      ? Math.round(activeVendorFixedFee * exchangeRate)
      : activeVendorFixedFee
    : currency === 'CDF'
    ? selectedDelivery?.feeCdf || 0
    : selectedDelivery?.feeUsd || 0;

  async function handleLookupAddressesByEmail() {
    const email = lookupEmail.trim();
    if (!email) return;
    setLookupBusy(true);
    setLookupNotice(null);
    try {
      const { data } = await api.get<Address[] | { addresses?: Address[] }>('/users/me/addresses/by-email', {
        params: { email },
      });
      const recoveredList = Array.isArray(data) ? data : data?.addresses ?? [];
      if (recoveredList.length > 0) {
        setAddresses((prev) => {
          const map = new Map<string, Address>();
          recoveredList.forEach((a) => map.set(a.id, a));
          prev.forEach((a) => {
            if (!map.has(a.id)) map.set(a.id, a);
          });
          return Array.from(map.values());
        });
        setAddressId(recoveredList[0].id);
        setShowNewAddress(false);
        setLookupNotice(`${recoveredList.length} adresse(s) retrouvée(s) pour ${email}. Vous pouvez la sélectionner ou la modifier.`);
      } else {
        setLookupNotice(`Aucune adresse enregistrée trouvée pour ${email}.`);
      }
    } catch {
      setLookupNotice('Impossible de récupérer les adresses pour cet e-mail.');
    } finally {
      setLookupBusy(false);
    }
  }

  function startEditAddress(addr: Address) {
    setEditingAddrId(addr.id);
    setEditCommune(addr.commune || '');
    setEditQuartier(addr.quartier || '');
    setEditRefPoint(addr.referencePoint || '');
    setEditEmail(addr.email || user?.email || '');
  }

  async function handleSaveAddressEdit(id: string) {
    if (!editQuartier.trim()) return;
    setEditSaving(true);
    try {
      const { data } = await api.patch<Address>(`/users/me/addresses/${id}`, {
        commune: editCommune.trim(),
        quartier: editQuartier.trim(),
        referencePoint: editRefPoint.trim(),
      });
      setAddresses((prev) => prev.map((a) => (a.id === id ? { ...a, ...data } : a)));
      setEditingAddrId(null);
      setLookupNotice('Adresse de livraison mise à jour ✓');
    } catch (error: unknown) {
      const apiMsg = isAxiosError<{ message?: string | string[] }>(error)
        ? error.response?.data?.message
        : undefined;
      setMessage(
        Array.isArray(apiMsg)
          ? apiMsg.join(' ')
          : apiMsg || 'Impossible de modifier cette adresse.',
      );
    } finally {
      setEditSaving(false);
    }
  }

  const isCashMethod = method === 'CASH_ON_DELIVERY';
  const isCardMethod = method === 'CARD_STRIPE';
  const paymentTotals = computeDisplayedPaymentTotals(
    orderTotal,
    Number(pricing?.paymentTransactionFeePercent ?? 0),
    isCashMethod,
    !isCashMethod && !isCardMethod,
  );
  const txFeePercent = paymentTotals.zandogoFeePercent;
  const txFeeAmount = paymentTotals.zandogoFeeAmount;
  const exactDebitedTotal = paymentTotals.sentToGateway;
  const maishaPayFeePercent = paymentTotals.maishaPayFeePercent;
  const maishaPayFeeAmount = paymentTotals.maishaPayFeeAmount;
  const finalPinTotal = paymentTotals.finalPayableTotal;

  async function handleConfirmAddress() {
    let targetAddressId = addressId;
    if (!onlyDigitalInCart && showNewAddress) {
      const commune = newAddressDraft.commune.trim();
      const quartier = newAddressDraft.quartier.trim();
      const hasGps = Boolean(newAddressDraft.coords);
      if (!hasGps && (!commune || !quartier)) {
        if (!targetAddressId) {
          setMessage('Indiquez votre commune et votre quartier, ou cliquez sur « Utiliser ma position actuelle ».');
          return;
        }
      } else {
        setLoading(true);
        setMessage(null);
        try {
          const coords = newAddressDraft.coords || { lat: -1.6741, lng: 29.2285 };
          const { data: createdAddr } = await api.post<Address>('/users/me/addresses', {
            commune: commune || 'Position GPS',
            quartier: quartier || `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`,
            referencePoint: newAddressDraft.referencePoint.trim() || undefined,
            latitude: coords.lat,
            longitude: coords.lng,
            isDefault: true,
          });
          setAddresses((prev) => [createdAddr, ...prev]);
          setAddressId(createdAddr.id);
          setShowNewAddress(false);
          targetAddressId = createdAddr.id;
        } catch (error: unknown) {
          const apiMsg = isAxiosError<{ message?: string | string[] }>(error)
            ? error.response?.data?.message
            : undefined;
          setMessage(
            Array.isArray(apiMsg)
              ? apiMsg.join(' ')
              : apiMsg || "Impossible d'enregistrer votre adresse. Vérifiez les champs puis réessayez.",
          );
          setLoading(false);
          return;
        }
      }
    }
    if (!onlyDigitalInCart && !targetAddressId) {
      setMessage('Sélectionnez ou créez une adresse de livraison.');
      return;
    }
    setLoading(true);
    setMessage(null);
    try {
      const { data } = await api.post('/orders/checkout', {
        deliveryAddressId: onlyDigitalInCart ? undefined : targetAddressId,
        currency,
        deliveryOptionId: onlyDigitalInCart ? undefined : selectedDeliveryId,
        vendorMayChooseAgent:
          !onlyDigitalInCart && selectedDeliveryId === 'EXPRESS_MOTO' && vendorMayChooseAgent,
      });
      setOrderId(data.orderId || data.id);
      setOrderNumber(data.orderNumber || null);
      setOrderTotal(Number(data.total || 0));
      setOrderDeliveryFee(Number(data.deliveryFee || 0));
      setNoDeliveryNeeded(Boolean(data.noDeliveryNeeded));
      setDeliveryConvId(data.deliveryConversationId || null);
      if (data.deliveryPricing) {
        setVendorDeliveryPricing({
          hasFixedVendorFee: Boolean(data.deliveryPricing.hasFixedVendorFee),
          fixedFeeUsd:
            data.deliveryPricing.fixedFeeUsd !== null && data.deliveryPricing.fixedFeeUsd !== undefined
              ? Number(data.deliveryPricing.fixedFeeUsd)
              : null,
          negotiableWithClient:
            typeof data.deliveryPricing.negotiableWithClient === 'boolean'
              ? data.deliveryPricing.negotiableWithClient
              : true,
          hasDefaultAgent: Boolean(data.deliveryPricing.hasDefaultAgent),
        });
      }
      if (data.distanceKm) setDistanceKm(Number(data.distanceKm));
      if (data.digitalDownloads) setDigitalDownloads(data.digitalDownloads);
      if (data.deliveryFee) {
        setProposedDeliveryUsd(String(Math.max(1, Number((data.deliveryFee - 1.5).toFixed(2)))));
      }
      await refreshCart();
      setStep('payment');
    } catch (err: any) {
      setMessage(err?.response?.data?.message ?? 'Impossible de créer la commande.');
    } finally {
      setLoading(false);
    }
  }

  async function handleShareLocationQuick(useBrowserGps: boolean) {
    if (!deliveryConvId) return;
    setNegotiationBusy(true);
    setNegotiationStatusText(null);
    try {
      let coords: { lat: number; lng: number } | null = null;
      let label = 'Position Google Maps partagée';
      if (!useBrowserGps && mapsLinkInput.trim()) {
        coords = parseGoogleMapsCoords(mapsLinkInput.trim());
        label = 'Lien Google Maps vérifié';
      }
      if (!coords && useBrowserGps && navigator.geolocation) {
        coords = await new Promise((resolve) => {
          navigator.geolocation.getCurrentPosition(
            (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
            () => resolve({ lat: -1.6741, lng: 29.2285 }),
            { timeout: 4000 },
          );
        });
        label = 'Position GPS directe';
      }
      if (!coords) {
        const chosen = addresses.find((a) => a.id === addressId) || addresses[0];
        coords = { lat: chosen?.latitude || -1.6741, lng: chosen?.longitude || 29.2285 };
        label = chosen ? `${chosen.commune || 'Goma'} · ${chosen.quartier}` : 'Goma Centre (Les Volcans)';
      }
      const googleMapsUrl =
        mapsLinkInput.trim().startsWith('http')
          ? mapsLinkInput.trim()
          : `https://www.google.com/maps/search/?api=1&query=${coords.lat},${coords.lng}`;
      const { data } = await api.post(`/chat/conversations/${deliveryConvId}/location`, {
        lat: coords.lat,
        lng: coords.lng,
        label,
        googleMapsUrl,
      });
      if (data.distanceKm) setDistanceKm(Number(data.distanceKm));
      setNegotiationStatusText(
        `Position Google Maps transmise au livreur (${data.distanceKm || distanceKm} km calculés).`,
      );
    } finally {
      setNegotiationBusy(false);
    }
  }

  async function handleProposeDeliveryFee(action: 'PROPOSE' | 'ACCEPT') {
    if (!deliveryConvId) return;
    const fee = Math.max(0, Number(proposedDeliveryUsd) || 0);
    setNegotiationBusy(true);
    setNegotiationStatusText(null);
    try {
      const { data } = await api.post(`/chat/conversations/${deliveryConvId}/delivery-offer`, {
        action,
        feeUsd: fee,
      });
      if (data.order) {
        setOrderDeliveryFee(Number(data.order.deliveryFee));
        setOrderTotal(Number(data.order.total));
      }
      setNegotiationStatusText(
        action === 'ACCEPT'
          ? `Tarif livraison fixé à $${fee.toFixed(2)} — Total mis à jour avant paiement !`
          : `Proposition de $${fee.toFixed(2)} envoyée au livreur. Vous pouvez aussi discuter dans le chat.`,
      );
    } finally {
      setNegotiationBusy(false);
    }
  }

  async function refreshOrderTotals() {
    if (!orderId) return;
    const { data } = await api.get<Order>(`/orders/${orderId}`);
    if (data) {
      setOrderTotal(Number(data.total));
      if (data.deliveryFee !== undefined) setOrderDeliveryFee(Number(data.deliveryFee));
    }
  }

  async function handlePay() {
    if (!orderId) return;
    if (method.startsWith('MOBILE_MONEY') && !phoneNumber) {
      setMessage('Le numéro de téléphone Mobile Money est requis pour valider la transaction.');
      return;
    }
    setLoading(true);
    setPaymentPending(false);
    setMessage(null);
    try {
      const { data } = await api.post<{
        method?: string;
        status?: string;
        paymentStatus?: string;
        paymentRef?: string;
        paymentOperator?: string;
        operator?: string;
        ussdCode?: string;
        expiresAt?: string;
        smsRecipient?: string;
        transactionFeePercent?: number;
        transactionFeeAmount?: number;
        chargedTotal?: number;
        digitalDownloads?: {
          productId: string;
          title: string;
          downloadUrl: string;
          fileName: string;
          autoDispatched?: boolean;
        }[];
        paymentUrl?: string;
        clientSecret?: string;
        message?: string;
      }>('/payments/initiate', {
        orderId,
        methodCode: method,
        phoneNumber: phoneNumber || '+243820001122',
      });

      if (data.paymentRef) setPaymentRef(data.paymentRef);
      setPaidOperator(data.paymentOperator || data.operator || method);
      if (data.ussdCode) setUssdCode(data.ussdCode);
      if (data.expiresAt) setPaymentExpiresAt(data.expiresAt);
      if (data.smsRecipient) setSmsRecipient(data.smsRecipient);
      setPaidFeePercent(Number(data.transactionFeePercent ?? txFeePercent));
      setPaidFeeAmount(Number(data.transactionFeeAmount ?? txFeeAmount));
      setPaidChargedTotal(Number(data.chargedTotal ?? exactDebitedTotal));
      if (data.digitalDownloads && data.digitalDownloads.length > 0) {
        setDigitalDownloads(data.digitalDownloads);
      }

      const status = (data.status || data.paymentStatus || '').toUpperCase();
      if (data.method === 'cash_on_delivery' || status === 'SUCCESS') {
        setStep('done');
      } else if (data.paymentUrl) {
        window.location.href = data.paymentUrl;
      } else if (data.clientSecret) {
        setClientSecret(data.clientSecret);
      } else if (status === 'PENDING' || status === 'PROCESSING') {
        const ussdNote = data.ussdCode
          ? ` Composez ${data.ussdCode} sur votre téléphone pour confirmer.`
          : '';
        setPaymentPending(true);
        setMessage(
          data.message ||
            `Demande envoyée via MaishaPay : validez le paiement au nom de MaishaPay avec votre code PIN. La commande reste en attente jusqu’à confirmation.${ussdNote}`,
        );
      } else {
        setMessage(data.message || 'Le fournisseur n’a pas confirmé le paiement. La commande reste impayée.');
      }
    } catch (error: unknown) {
      const apiMessage = isAxiosError<{ message?: string | string[] }>(error)
        ? error.response?.data?.message
        : undefined;
      setMessage(
        Array.isArray(apiMessage)
          ? apiMessage.join(' ')
          : apiMessage || 'Erreur lors du règlement de la commande.',
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleDownloadOfficialInvoice() {
    if (!orderId) return;
    setInvoiceBusy(true);
    setInvoiceDownloadedNotice(null);
    try {
      let invoiceData: OfficialInvoice | null = null;
      try {
        const { data } = await api.get<OfficialInvoice>(`/orders/${orderId}/invoice`);
        if (data?.invoiceNumber) invoiceData = data;
      } catch {
        invoiceData = null;
      }
      if (!invoiceData) {
        const fallbackOrder: Order = {
          id: orderId,
          orderNumber: orderNumber || `ZGO-${orderId.slice(0, 8)}`,
          status: 'PAID',
          isPaid: true,
          paymentStatus: 'PAID',
          paymentOperator: paidOperator || method,
          paymentRef: paymentRef || undefined,
          escrowStatus: noDeliveryNeeded ? 'RELEASED_TO_VENDOR' : 'HELD',
          paidAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          total: orderTotal,
          deliveryFee: orderDeliveryFee,
          transactionFeePercent: paidFeePercent || txFeePercent,
          transactionFeeAmount: paidFeeAmount || txFeeAmount,
          chargedTotal: paidChargedTotal || exactDebitedTotal,
          deliveryAddress: addresses.find((a) => a.id === addressId),
          currency,
          digitalDownloads,
          subOrders: [],
        };
        invoiceData = buildFallbackInvoiceFromOrder(fallbackOrder, user, exchangeRate);
      }
      setDownloadedInvoiceMeta(invoiceData);
      downloadOfficialInvoicePdf(invoiceData);
      setInvoiceDownloadedNotice(
        `Facture ${invoiceData.invoiceNumber} téléchargée (Preuve ${invoiceData.verification.proofCode}).`,
      );
    } finally {
      setInvoiceBusy(false);
    }
  }

  if (step === 'done') {
    return (
      <div className="mx-auto max-w-xl px-3 py-8 text-center sm:px-6 sm:py-16">
        <div className="w-16 h-16 mx-auto bg-seve/10 text-seve rounded-card flex items-center justify-center mb-4">
          <CheckCircle2 className="w-8 h-8" />
        </div>
        <h1 className="font-display text-2xl md:text-3xl font-bold text-nuit">
          {noDeliveryNeeded ? 'Paiement confirmé — Téléchargement prêt !' : 'Commande validée avec succès !'}
        </h1>
        <p className="mt-3 text-sm text-encre/70 max-w-md mx-auto">
          {noDeliveryNeeded
            ? 'Votre livre / document numérique est débloqué immédiatement sans aucun frais ni délai de livraison.'
            : `Vos fonds sont sécurisés sous séquestre (${OPERATOR_META[method]?.label || 'ZandoGo'}). Le vendeur prépare votre commande.`}
        </p>

        {/* Instant Automatic Digital Book Downloads */}
        {digitalDownloads.length > 0 && (
          <div className="mt-6 p-5 rounded-card bg-safran/15 border border-safran/40 text-left max-w-md mx-auto space-y-3 shadow-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-display font-bold text-nuit uppercase tracking-wider">
                <FileText className="w-4 h-4 text-seve" />
                <span>Lien PDF envoyé automatiquement par le système</span>
              </div>
              <span className="px-2 py-0.5 rounded-full bg-seve text-brume text-[10px] font-display font-bold shrink-0">
                Sans intervention vendeur
              </span>
            </div>
            <p className="text-[11px] text-encre/75">
              Le système a généré et transmis votre lien direct (également envoyé par notification et SMS).
            </p>
            {digitalDownloads.map((dl) => {
              const absoluteLink = `${window.location.origin}${dl.downloadUrl}`;
              return (
                <div
                  key={dl.productId}
                  className="p-3 rounded-card bg-white border border-encre/10 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-bold text-xs text-nuit truncate">{dl.title}</p>
                      <p className="text-[10px] font-mono text-encre/55 truncate">{dl.fileName}</p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(absoluteLink).catch(() => {});
                          setCopiedUrl(dl.productId);
                          setTimeout(() => setCopiedUrl(null), 2000);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-2 rounded-card border border-encre/15 hover:border-safran text-[11px] font-semibold text-nuit"
                      >
                        {copiedUrl === dl.productId ? <Check className="w-3.5 h-3.5 text-seve" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copiedUrl === dl.productId ? 'Copié' : 'Copier lien'}</span>
                      </button>
                      <a
                        href={dl.downloadUrl}
                        download={dl.fileName}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-card bg-seve hover:bg-seve/90 text-brume text-xs font-display font-bold transition shadow-xs"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Télécharger</span>
                      </a>
                    </div>
                  </div>
                  <p className="text-[10px] font-mono text-seve bg-seve/5 px-2 py-1 rounded truncate">
                    {absoluteLink}
                  </p>
                </div>
              );
            })}
          </div>
        )}

        <div className="mt-6 p-4 rounded-card bg-white text-xs text-left max-w-md mx-auto border border-encre/10 space-y-1.5 shadow-xs">
          {orderNumber && (
            <p>
              <strong className="text-nuit font-semibold">Commande :</strong>{' '}
              <span className="font-mono">{orderNumber}</span>
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 py-1">
            <strong className="text-nuit font-semibold">Opérateur &amp; Référence :</strong>
            <PaymentOperatorBadge operator={paidOperator || method} refCode={paymentRef} />
          </div>
          {(paidOperator || method) !== 'CASH_ON_DELIVERY' && (paidOperator || method) !== 'CARD_STRIPE' && (
            <p>
              <strong className="text-nuit font-semibold">Passerelle de paiement :</strong>{' '}
              <span className="font-semibold text-seve">MaishaPay</span>
            </p>
          )}
          {ussdCode && (
            <p className="flex items-center justify-between gap-2 text-nuit">
              <strong className="font-semibold">Code USSD opérateur :</strong>
              <span className="font-mono font-bold text-seve bg-seve/10 px-2 py-0.5 rounded">
                {ussdCode}
                {paymentExpiresAt
                  ? ` · valable jusqu'à ${new Date(paymentExpiresAt).toLocaleTimeString('fr-CD', { hour: '2-digit', minute: '2-digit' })}`
                  : ''}
              </span>
            </p>
          )}
          <p>
            <strong className="text-nuit font-semibold">
              {(paidOperator || method) !== 'CASH_ON_DELIVERY' && (paidOperator || method) !== 'CARD_STRIPE'
                ? 'Total avec frais MaishaPay :'
                : 'Montant débité :'}
            </strong>{' '}
            <span className="font-display font-bold text-nuit tabular-nums">
              {formatPrimaryPrice(
                (paidOperator || method) !== 'CASH_ON_DELIVERY' && (paidOperator || method) !== 'CARD_STRIPE'
                  ? Number(
                      (
                        (paidChargedTotal || exactDebitedTotal) +
                        Number((((paidChargedTotal || exactDebitedTotal) * 3.5) / 100).toFixed(2))
                      ).toFixed(2),
                    )
                  : paidChargedTotal || exactDebitedTotal,
              )}
            </span>
            {paidFeePercent > 0 && (
              <span className="text-[11px] text-encre/60 font-mono ml-1.5">
                (dont {paidFeePercent}% frais ZandoGo : {formatPrimaryPrice(paidFeeAmount)})
              </span>
            )}
          </p>
          <p>
            <strong className="text-nuit font-semibold">Notification SMS :</strong>{' '}
            <span className="text-seve font-medium">
              SMS envoyé au {smsRecipient || phoneNumber} ✓
            </span>
          </p>
          <p>
            <strong className="text-nuit font-semibold">Logistique :</strong>{' '}
            {noDeliveryNeeded
              ? 'Aucune livraison nécessaire (produit digital)'
              : `${selectedDelivery?.name || 'Transporteur'} · ${orderDeliveryFee > 0 ? `$${orderDeliveryFee.toFixed(2)}` : 'Gratuit'}`}
          </p>
        </div>

        {/* Official Proof Invoice Download Box */}
        <div className="mt-5 p-4 rounded-card bg-nuit text-brume text-left max-w-md mx-auto border border-safran/35 space-y-2.5 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-[10px] font-mono uppercase tracking-wider text-safran font-bold">
                Preuve Officielle d’Achat & Paiement
              </p>
              <p className="text-xs font-display font-bold text-white">
                Facture complète téléchargeable (PDF)
              </p>
            </div>
            <button
              type="button"
              disabled={invoiceBusy}
              onClick={handleDownloadOfficialInvoice}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-card bg-safran hover:bg-safran/90 text-nuit text-xs font-display font-bold transition shadow-xs disabled:opacity-50"
            >
              <Download className="w-4 h-4" />
              <span>{invoiceBusy ? 'Génération…' : 'Télécharger la facture (PDF)'}</span>
            </button>
          </div>
          <p className="text-[11px] text-brume/75 leading-relaxed">
            Contient vos coordonnées acheteur, adresse de livraison, articles détaillés, frais exacts USD/CDF, référence Mobile Money/Carte et empreinte cryptographique SHA-256.
          </p>
          {invoiceDownloadedNotice && (
            <p className="text-[11px] font-mono text-safran bg-white/10 px-2.5 py-1.5 rounded">
              ✓ {invoiceDownloadedNotice}
            </p>
          )}
          {downloadedInvoiceMeta && (
            <p className="text-[10px] font-mono text-brume/60">
              Code preuve : {downloadedInvoiceMeta.verification.proofCode}
            </p>
          )}
        </div>

        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          {orderId && !noDeliveryNeeded && (
            <button
              onClick={() => navigate(`/orders/${orderId}/tracking`)}
              className="rounded-full bg-seve text-brume font-medium px-6 py-3 text-sm hover:bg-seve/90 transition-colors shadow-xs"
            >
              Carte & Suivi GPS en direct
            </button>
          )}
          <button
            onClick={() => navigate('/orders')}
            className="rounded-full bg-nuit text-brume font-medium px-6 py-3 text-sm hover:bg-nuit/90 transition-colors shadow-xs"
          >
            Mes commandes & factures
          </button>
          <button
            onClick={() => navigate('/products')}
            className="text-sm text-encre/70 hover:underline px-3"
          >
            Continuer mes achats
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl px-3 py-3 sm:px-6 sm:py-6">
      <div className="border-b border-encre/10 pb-3">
        <p className="text-[11px] font-semibold tracking-wider uppercase text-seve">
          Airtel Money · M-Pesa · Orange Money · MTN MoMo · Cartes & SMS
        </p>
        <h1 className="mt-0.5 font-display text-2xl sm:text-3xl font-semibold text-nuit">Finaliser votre commande</h1>
      </div>

      {step === 'address' && (
        <div className="mt-4 sm:mt-5 space-y-4 sm:space-y-5">
          {onlyDigitalInCart ? (
            <div className="p-5 rounded-card bg-seve/10 border border-seve/30 space-y-2">
              <div className="flex items-center gap-2 font-display font-bold text-nuit text-sm">
                <FileText className="w-5 h-5 text-seve" />
                <span>Livraison Numérique Immédiate (Aucune livraison requise)</span>
              </div>
              <p className="text-xs text-encre/75 leading-relaxed">
                Votre panier contient uniquement des livres / documents numériques PDF. Vous n’avez pas besoin de sélectionner un livreur ni de payer des frais de livraison ($0.00). Juste après votre paiement Mobile Money ou Carte, votre lien de téléchargement direct sera affiché et envoyé par SMS.
              </p>
            </div>
          ) : (
            <>
              {/* Section 1: Delivery Address + Email Recovery & Edit */}
              <div>
                <h2 className="text-sm font-display font-semibold uppercase tracking-wider text-encre/80 mb-3">
                  1. Adresse de livraison (Toute la RDC & environs)
                </h2>

                <div className="mb-4 p-3.5 rounded-card bg-white border border-encre/15 space-y-2 text-xs">
                  <label className="flex items-center gap-1.5 font-display font-bold text-nuit">
                    <Mail className="w-3.5 h-3.5 text-seve" />
                    <span>Récupérer votre adresse enregistrée avec votre compte e-mail</span>
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <input
                      type="email"
                      value={lookupEmail}
                      onChange={(e) => setLookupEmail(e.target.value)}
                      placeholder="votre.email@exemple.com"
                      className="flex-1 min-w-[200px] rounded-card border border-encre/20 bg-brume/30 px-3 py-1.5 text-xs text-nuit outline-none focus:border-seve"
                    />
                    <button
                      type="button"
                      disabled={lookupBusy || !lookupEmail.trim()}
                      onClick={handleLookupAddressesByEmail}
                      className="px-3.5 py-1.5 rounded-card bg-nuit text-brume font-display font-bold text-xs hover:bg-seve transition disabled:opacity-50"
                    >
                      {lookupBusy ? 'Recherche…' : 'Récupérer mes adresses'}
                    </button>
                  </div>
                  {lookupNotice && <p className="text-[11px] text-seve font-semibold">{lookupNotice}</p>}
                </div>

                {addresses.length > 0 && !showNewAddress && (
                  <div className="space-y-3">
                    {addresses.map((addr) => {
                      const isEditing = editingAddrId === addr.id;
                      return (
                        <div
                          key={addr.id}
                          className={`rounded-card border p-4 transition-all ${
                            addressId === addr.id ? 'border-seve bg-seve/5 shadow-xs' : 'border-encre/15 bg-white'
                          }`}
                        >
                          {isEditing ? (
                            <div className="space-y-2.5 text-xs">
                              <p className="font-display font-bold text-nuit">Modifier cette adresse</p>
                              <input
                                type="text"
                                value={editCommune}
                                onChange={(e) => setEditCommune(e.target.value)}
                                placeholder="Commune / Ville"
                                className="w-full rounded-card border border-encre/20 bg-white px-3 py-1.5 outline-none focus:border-seve"
                              />
                              <input
                                type="text"
                                value={editQuartier}
                                onChange={(e) => setEditQuartier(e.target.value)}
                                placeholder="Quartier / Avenue"
                                className="w-full rounded-card border border-encre/20 bg-white px-3 py-1.5 outline-none focus:border-seve"
                              />
                              <input
                                type="text"
                                value={editRefPoint}
                                onChange={(e) => setEditRefPoint(e.target.value)}
                                placeholder="Point de repère"
                                className="w-full rounded-card border border-encre/20 bg-white px-3 py-1.5 outline-none focus:border-seve"
                              />
                              <input
                                type="email"
                                value={editEmail}
                                onChange={(e) => setEditEmail(e.target.value)}
                                placeholder="E-mail associé"
                                className="w-full rounded-card border border-encre/20 bg-white px-3 py-1.5 outline-none focus:border-seve"
                              />
                              <div className="flex items-center gap-2 pt-1">
                                <button
                                  type="button"
                                  disabled={editSaving}
                                  onClick={() => handleSaveAddressEdit(addr.id)}
                                  className="px-3.5 py-1.5 rounded-card bg-seve text-brume font-display font-bold"
                                >
                                  {editSaving ? 'Sauvegarde…' : 'Enregistrer'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingAddrId(null)}
                                  className="px-3 py-1.5 text-encre/60 hover:text-nuit"
                                >
                                  Annuler
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex items-start justify-between gap-3">
                              <label className="flex items-start gap-3 cursor-pointer flex-1">
                                <input
                                  type="radio"
                                  name="address"
                                  checked={addressId === addr.id}
                                  onChange={() => setAddressId(addr.id)}
                                  className="mt-1 accent-seve"
                                />
                                <div className="text-sm">
                                  <p className="font-display font-medium text-nuit">
                                    {addr.commune && <span>{addr.commune}, </span>}
                                    {addr.quartier}
                                  </p>
                                  {addr.referencePoint && (
                                    <p className="text-xs text-encre/60 mt-0.5">{addr.referencePoint}</p>
                                  )}
                                  {addr.email && (
                                    <p className="text-[11px] font-mono text-seve mt-0.5">{addr.email}</p>
                                  )}
                                </div>
                              </label>
                              <button
                                type="button"
                                onClick={() => startEditAddress(addr)}
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-seve hover:underline shrink-0"
                              >
                                <Pencil className="w-3 h-3" />
                                <span>Modifier</span>
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setShowNewAddress(true)}
                      className="text-xs font-semibold text-seve hover:underline"
                    >
                      + Ajouter une nouvelle adresse
                    </button>
                  </div>
                )}

                {showNewAddress && (
                  <NewAddressForm
                    defaultEmail={user?.email || ''}
                    onDraftChange={setNewAddressDraft}
                    onCreated={(addr) => {
                      setAddresses((prev) => [addr, ...prev]);
                      setAddressId(addr.id);
                      setShowNewAddress(false);
                    }}
                    onCancel={() => setShowNewAddress(false)}
                    canCancel={addresses.length > 0}
                  />
                )}
              </div>

              {/* Section 2: Choose Delivery Provider */}
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                  <h2 className="text-sm font-display font-semibold uppercase tracking-wider text-encre/80">
                    2. Mode de livraison
                  </h2>
                  <span className="text-xs text-seve font-semibold">
                    {activeVendorFixedFee !== null
                      ? vendorDeliveryPricing.negotiableWithClient
                        ? 'Tarif fixe boutique (négociable)'
                        : 'Tarif fixe défini par la boutique'
                      : 'Tarif négociable à l’étape suivante'}
                  </span>
                </div>

                {activeVendorFixedFee !== null && (
                  <div className="mb-3 rounded-card border border-seve/30 bg-seve/10 p-3 text-xs text-nuit">
                    <p className="font-display font-bold text-seve">
                      Tarif fixé par la boutique : ${formatExactUsd(activeVendorFixedFee)}
                      {vendorDeliveryPricing.negotiableWithClient ? ' (négociable)' : ' (non négociable)'}
                    </p>
                    <p className="mt-0.5 text-encre/75">
                      {vendorDeliveryPricing.hasDefaultAgent
                        ? 'La boutique dispose déjà de son agent de livraison par défaut.'
                        : 'Le vendeur applique ce tarif fixe pour l’expédition de votre commande.'}
                    </p>
                  </div>
                )}

                <div className="space-y-3">
                  {deliveryOptions.map((del) => {
                    const useVendorPrice =
                      vendorDeliveryPricing.hasFixedVendorFee &&
                      vendorDeliveryPricing.fixedFeeUsd !== null &&
                      del.id !== 'CLICK_AND_COLLECT';
                    const displayUsd = useVendorPrice ? (vendorDeliveryPricing.fixedFeeUsd as number) : del.feeUsd;
                    const displayCdf = useVendorPrice
                      ? Math.round((vendorDeliveryPricing.fixedFeeUsd as number) * exchangeRate)
                      : del.feeCdf;
                    return (
                      <label
                        key={del.id}
                        className={`flex items-start gap-3 rounded-card border p-4 cursor-pointer transition-all ${
                          selectedDeliveryId === del.id ? 'border-seve bg-seve/5 shadow-xs' : 'border-encre/15 bg-white'
                        }`}
                      >
                        <input
                          type="radio"
                          name="deliveryMethod"
                          checked={selectedDeliveryId === del.id}
                          onChange={() => {
                            setSelectedDeliveryId(del.id);
                            if (del.id !== 'EXPRESS_MOTO') setVendorMayChooseAgent(false);
                          }}
                          className="mt-1 accent-seve"
                        />
                        <div className="flex-1 text-sm">
                          <div className="flex items-center justify-between gap-2">
                            <p className="font-display font-semibold text-nuit">{del.name}</p>
                            <p className="font-display font-bold text-nuit tabular-nums">
                              {displayUsd === 0
                                ? 'Gratuit'
                                : currency === 'CDF'
                                ? `${displayCdf.toLocaleString('fr-FR')} CDF`
                                : `${formatExactUsd(displayUsd)} $`}
                            </p>
                          </div>
                          <p className="text-xs text-seve mt-1 font-medium inline-flex items-center gap-1">
                            <Clock className="w-3.5 h-3.5" />
                            <span>{useVendorPrice ? 'Tarif boutique appliqué' : del.estimatedTime}</span>
                          </p>
                          <p className="text-xs text-encre/70 mt-1 leading-snug">{del.description}</p>
                        </div>
                      </label>
                    );
                  })}
                </div>
                {selectedDeliveryId === 'EXPRESS_MOTO' && !vendorDeliveryPricing.hasDefaultAgent && (
                  <label className="mt-3 flex items-start gap-3 rounded-card border border-encre/15 bg-white p-4 text-sm">
                    <input
                      type="checkbox"
                      checked={vendorMayChooseAgent}
                      onChange={(event) => setVendorMayChooseAgent(event.target.checked)}
                      className="mt-1 h-4 w-4 accent-seve"
                    />
                    <span>
                      <strong className="block font-display text-nuit">
                        Autoriser le vendeur à choisir le livreur
                      </strong>
                      <span className="mt-1 block text-xs text-encre/65">
                        La boutique pourra sélectionner un coursier disponible parmi les plus proches de son point de retrait.
                      </span>
                    </span>
                  </label>
                )}
              </div>
            </>
          )}

          {/* Section 3: Currency & Summary */}
          <div className="p-4 rounded-card bg-white border border-encre/10 space-y-3">
            <div className="flex items-center justify-between text-sm">
              <span className="text-encre/70">Devise de facturation</span>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value as Currency)}
                className="rounded-card border border-encre/20 bg-brume/50 px-3 py-1.5 text-xs font-semibold outline-none text-encre"
              >
                <option value="USD">Dollar américain (USD $)</option>
                <option value="CDF">Franc congolais (CDF)</option>
              </select>
            </div>

            {(() => {
              const step1ItemsUsd = cartItems.reduce(
                (sum, it) => sum + Number(it.unitPriceSnapshot || 0) * Number(it.quantity || 1),
                0,
              );
              const step1DeliveryUsd = onlyDigitalInCart
                ? 0
                : activeVendorFixedFee !== null
                ? activeVendorFixedFee
                : Number(selectedDelivery?.feeUsd || 0);
              const step1BaseUsd = Number((step1ItemsUsd + step1DeliveryUsd).toFixed(2));
              const step1Totals = computeDisplayedPaymentTotals(
                step1BaseUsd,
                Number(pricing?.paymentTransactionFeePercent ?? 0),
                false,
                true,
              );
              return (
                <div className="pt-2 border-t border-encre/10 space-y-1.5 text-xs text-encre/70">
                  <div className="flex items-center justify-between">
                    <span>Articles ({cartItems.length}) :</span>
                    <span className="font-mono font-semibold text-nuit tabular-nums">
                      {formatPrimaryPrice(step1ItemsUsd)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Frais de livraison :</span>
                    <span className="font-display font-semibold text-nuit tabular-nums">
                      {initialDeliveryFee === 0 ? 'Gratuit ($0)' : formatPrimaryPrice(step1DeliveryUsd)}
                    </span>
                  </div>
                  {step1Totals.zandogoFeePercent > 0 && (
                    <div className="flex items-center justify-between">
                      <span>Frais de service ZandoGo ({step1Totals.zandogoFeePercent}%) :</span>
                      <span className="font-mono font-semibold text-nuit tabular-nums">
                        +{formatPrimaryPrice(step1Totals.zandogoFeeAmount)}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between">
                    <span>Frais MaishaPay ({step1Totals.maishaPayFeePercent}%) :</span>
                    <span className="font-mono font-semibold text-nuit tabular-nums">
                      +{formatPrimaryPrice(step1Totals.maishaPayFeeAmount)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between pt-1.5 border-t border-encre/10 text-nuit font-display font-bold">
                    <span>Total estimé à payer (écran PIN MaishaPay) :</span>
                    <span className="text-sm text-seve tabular-nums">
                      {formatPrimaryPrice(step1Totals.finalPayableTotal)}
                    </span>
                  </div>
                  <p className="text-[11px] text-encre/60 leading-snug">
                    Paiement traité via <strong>MaishaPay</strong> : le nom affiché pour votre code PIN sera <strong>MaishaPay</strong>. Les frais <strong>MaishaPay ({step1Totals.maishaPayFeePercent}%)</strong> sont inclus ci-dessus pour refléter le montant exact demandé sur votre téléphone (sans double prélèvement).
                  </p>
                </div>
              );
            })()}

            <div className="flex items-center gap-2 text-[11px] text-seve font-medium bg-seve/10 p-2.5 rounded-card border border-seve/25">
              <ShieldCheck className="w-4 h-4 text-seve shrink-0" />
              <span>
                Paiement sécurisé via MaishaPay (Mobile Money / Carte) sous Séquestre ZandoGo · Notifications SMS incluses.
              </span>
            </div>
          </div>

          {message && <p className="text-xs text-wax font-medium">{message}</p>}

          <button
            type="button"
            onClick={handleConfirmAddress}
            disabled={loading || (!onlyDigitalInCart && addressesLoading)}
            className="w-full rounded-card bg-seve text-brume font-display font-bold py-3 text-sm hover:bg-seve/90 transition-colors disabled:opacity-60 shadow-xs"
          >
            {loading
              ? 'Préparation de la commande…'
              : onlyDigitalInCart ||
                (activeVendorFixedFee !== null && !vendorDeliveryPricing.negotiableWithClient)
              ? 'Valider et passer au paiement →'
              : 'Continuer (Négocier livraison & Payer) →'}
          </button>
        </div>
      )}

      {step === 'payment' && (
        <div className="mt-4 sm:mt-5 space-y-4">
          {/* Order Summary Card with Transparent 3.5% Transaction Fee & Exact Debited Total */}
          <div className="p-5 rounded-card bg-white border border-encre/15 text-sm shadow-xs space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="font-display font-semibold text-nuit">
                  {noDeliveryNeeded ? 'Livraison Numérique Immédiate' : selectedDelivery?.name || 'Coursier ZandoGo'}
                </p>
                <p className="text-xs text-encre/60">
                  Commande {orderNumber || ''} ·{' '}
                  {noDeliveryNeeded ? 'Téléchargement instantané ($0 frais)' : `Frais course : $${orderDeliveryFee.toFixed(2)} (${distanceKm} km estimés à vol d’oiseau)`}
                </p>
              </div>
              <span className="text-[11px] font-mono text-encre/70 tabular-nums">
                Sous-total : {formatPrimaryPrice(orderTotal)}
              </span>
            </div>

            <div className="pt-2.5 border-t border-encre/10 space-y-1.5 text-xs">
              {txFeePercent > 0 && (
                <div className="flex items-center justify-between text-encre/75">
                  <span>Frais de service ZandoGo ({txFeePercent}%)</span>
                  <span className="font-mono font-semibold text-nuit tabular-nums">
                    +{formatPrimaryPrice(txFeeAmount)}
                  </span>
                </div>
              )}
              {maishaPayFeePercent > 0 && (
                <div className="flex items-center justify-between text-encre/75">
                  <span>Frais MaishaPay ({maishaPayFeePercent}%)</span>
                  <span className="font-mono font-semibold text-nuit tabular-nums">
                    +{formatPrimaryPrice(maishaPayFeeAmount)}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between pt-2 border-t border-encre/10">
                <span className="font-display font-bold text-nuit text-sm">
                  {method === 'CASH_ON_DELIVERY'
                    ? 'Total à régler en espèces à la livraison'
                    : method === 'CARD_STRIPE'
                    ? 'Total ZandoGo à payer'
                    : 'Total à payer (écran PIN MaishaPay)'}
                </span>
                <span className="font-display text-xl font-extrabold text-seve tabular-nums">
                  {formatPrimaryPrice(finalPinTotal)}
                </span>
              </div>
              {method !== 'CASH_ON_DELIVERY' && (
                <p className="text-[11px] text-encre/60 leading-snug">
                  {method === 'CARD_STRIPE' ? (
                    <>
                      {txFeePercent > 0
                        ? `Ce total inclut les frais ZandoGo (${txFeePercent} %). `
                        : 'ZandoGo n’ajoute aucun frais (0 %). '}
                      Des frais bancaires ou de passerelle peuvent s’ajouter lors du paiement.
                    </>
                  ) : (
                    <>
                      Paiement traité via <strong>MaishaPay</strong> : sur l’écran de saisie du code PIN, le nom affiché sera <strong>MaishaPay</strong>. Ce montant inclut déjà les frais <strong>MaishaPay ({maishaPayFeePercent}%)</strong> (sans double prélèvement ; montant net transmis : {formatPrimaryPrice(exactDebitedTotal)}).
                    </>
                  )}
                </p>
              )}
            </div>
          </div>

          {/* Pre-payment driver negotiation and delivery destination */}
          {!noDeliveryNeeded && deliveryConvId && (
            <div className="p-5 rounded-card bg-nuit text-brume border border-white/10 space-y-4 shadow-md">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <span className="inline-flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-wider text-safran font-bold">
                    <Handshake className="w-3.5 h-3.5" />
                    <span>Optionnel — Avant paiement</span>
                  </span>
                  <h3 className="font-display font-bold text-sm text-brume mt-0.5">
                    {vendorDeliveryPricing.hasFixedVendorFee && !vendorDeliveryPricing.negotiableWithClient
                      ? 'Définir votre destination Google Maps'
                      : 'Discuter le prix de livraison & définir la destination Maps'}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={refreshOrderTotals}
                  className="text-[10px] font-mono text-safran hover:underline shrink-0"
                >
                  Actualiser total
                </button>
              </div>

              {/* Set the delivery destination */}
              <div className="p-3 rounded-xl bg-white/5 border border-white/10 space-y-2.5 text-xs">
                <p className="font-semibold text-brume flex items-center gap-1.5">
                  <MapPin className="w-3.5 h-3.5 text-seve" />
                  <span>1. Définir votre point de destination Google Maps ({distanceKm} km estimés à vol d’oiseau)</span>
                </p>
                <p className="text-[11px] text-brume/60">
                  Le livreur reçoit un itinéraire complet vers ce point; votre position n’est pas suivie en continu.
                </p>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    value={mapsLinkInput}
                    onChange={(e) => setMapsLinkInput(e.target.value)}
                    placeholder="Collez un lien Google Maps ou laissez vide pour GPS…"
                    className="flex-1 min-w-[200px] rounded-lg bg-white/10 border border-white/15 px-3 py-1.5 text-xs text-brume placeholder-brume/45 outline-none focus:border-safran"
                  />
                  <button
                    type="button"
                    disabled={negotiationBusy}
                    onClick={() => handleShareLocationQuick(!mapsLinkInput.trim())}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-seve hover:bg-seve/90 text-brume font-display font-bold text-xs transition"
                  >
                    <Navigation className="w-3.5 h-3.5" />
                    <span>{mapsLinkInput.trim() ? 'Définir ce point Maps' : 'Utiliser ma position actuelle'}</span>
                  </button>
                </div>
              </div>

              {/* Propose or Agree Delivery Fee (or fixed non-negotiable notice) */}
              {vendorDeliveryPricing.hasFixedVendorFee && !vendorDeliveryPricing.negotiableWithClient ? (
                <div className="p-3 rounded-xl bg-seve/20 border border-seve/40 space-y-1 text-xs">
                  <p className="font-semibold text-brume flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-safran" />
                    <span>
                      Tarif fixe défini par la boutique : ${formatExactUsd(orderDeliveryFee)} (non négociable)
                    </span>
                  </p>
                  <p className="text-[11px] text-brume/75">
                    {vendorDeliveryPricing.hasDefaultAgent
                      ? 'La boutique assignera directement son livreur par défaut après paiement.'
                      : 'Aucun choix de livreur ni négociation de prix n’est nécessaire.'}
                  </p>
                </div>
              ) : (
                <div className="p-3 rounded-xl bg-white/5 border border-white/10 space-y-2.5 text-xs">
                  <p className="font-semibold text-brume flex items-center gap-1.5">
                    <Handshake className="w-3.5 h-3.5 text-safran" />
                    <span>
                      {vendorDeliveryPricing.hasFixedVendorFee
                        ? `2. Tarif fixe boutique : $${formatExactUsd(orderDeliveryFee)} — négociable avec le client`
                        : '2. Proposer un tarif de livraison abordable ($ USD)'}
                    </span>
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative w-28">
                      <span className="absolute left-2.5 top-1.5 font-mono text-safran font-bold">$</span>
                      <input
                        type="number"
                        step="0.5"
                        min="1"
                        value={proposedDeliveryUsd}
                        onChange={(e) => setProposedDeliveryUsd(e.target.value)}
                        className="w-full pl-6 pr-2 py-1.5 rounded-lg bg-white/10 border border-white/15 text-xs font-display font-bold text-brume outline-none focus:border-safran"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={negotiationBusy}
                      onClick={() => handleProposeDeliveryFee('PROPOSE')}
                      className="px-3 py-1.5 rounded-lg bg-safran text-nuit font-display font-bold text-xs hover:bg-safran/90 transition"
                    >
                      Proposer au livreur
                    </button>
                    <button
                      type="button"
                      disabled={negotiationBusy}
                      onClick={() => handleProposeDeliveryFee('ACCEPT')}
                      className="px-3 py-1.5 rounded-lg bg-white/15 text-brume font-semibold text-xs hover:bg-white/25 transition"
                    >
                      Valider ce tarif
                    </button>
                    <button
                      type="button"
                      onClick={() => navigate('/chat', { state: { conversationId: deliveryConvId } })}
                      className="inline-flex items-center gap-1 text-safran hover:underline text-xs font-semibold ml-auto"
                    >
                      <MessageSquare className="w-3.5 h-3.5" />
                      <span>Ouvrir le chat</span>
                    </button>
                  </div>
                </div>
              )}

              {negotiationStatusText && (
                <p className="text-[11px] text-safran font-medium bg-safran/15 border border-safran/30 px-3 py-2 rounded-lg">
                  {negotiationStatusText}
                </p>
              )}
            </div>
          )}

          {/* Direct Operator Payment Methods */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-display font-semibold uppercase tracking-wider text-encre/80">
                Choisissez votre opérateur de paiement
              </h2>
              <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-seve/10 text-seve border border-seve/25">
                SÉQUESTRE GARANTI
              </span>
            </div>

            {clientSecret === null && (
              <PaymentMethodSelector
                value={method}
                onChange={(nextMethod) => {
                  setMethod(nextMethod);
                  setPaymentPending(false);
                  setMessage(null);
                }}
                includeCash={!noDeliveryNeeded}
                autoDetectedCode={detectedOp}
              />
            )}
          </div>

          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-encre/70 mb-1">
              Numéro Mobile (+243 / +250) pour validation et notifications SMS
            </label>
            <input
              type="tel"
              value={phoneNumber}
              onChange={(e) => {
                const nextPhone = e.target.value;
                setPhoneNumber(nextPhone);
                setPaymentPending(false);
                const autoOp = detectOperatorFromPhone(nextPhone);
                if (autoOp && method !== 'CARD_STRIPE' && method !== 'CASH_ON_DELIVERY') {
                  setMethod(autoOp);
                }
              }}
              placeholder="+243 820 001 122"
              className="w-full rounded-card border border-encre/20 bg-white px-3.5 py-2 text-sm outline-none focus:border-seve font-mono text-encre"
            />
            {detectedOp && (
              <p className="mt-1.5 text-[11px] text-seve font-medium">
                Réseau détecté automatiquement : <strong>{OPERATOR_META[detectedOp].label}</strong>
              </p>
            )}
          </div>

          {message && <p className="text-xs text-wax font-medium">{message}</p>}

          {clientSecret ? (
            <StripePaymentForm
              clientSecret={clientSecret}
              returnUrl={`${window.location.origin}/orders`}
              onError={setMessage}
            />
          ) : (
            <button
              onClick={handlePay}
              disabled={loading || paymentPending}
              className="w-full rounded-card bg-seve text-brume font-display font-bold py-3.5 text-sm hover:bg-seve/90 transition-colors disabled:opacity-60 shadow-xs"
            >
              {paymentPending
                ? 'Demande envoyée — attente de confirmation'
                : loading
                ? `Traitement ${OPERATOR_META[method]?.shortLabel || 'paiement'} & envoi SMS…`
                : `Payer ${formatPrimaryPrice(finalPinTotal)} avec ${OPERATOR_META[method]?.shortLabel || 'Mobile Money'}`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function NewAddressForm({
  defaultEmail = '',
  onDraftChange,
  onCreated,
  onCancel,
  canCancel,
}: {
  defaultEmail?: string;
  onDraftChange?: (draft: {
    commune: string;
    quartier: string;
    referencePoint: string;
    email: string;
    coords: { lat: number; lng: number } | null;
  }) => void;
  onCreated: (addr: Address) => void;
  onCancel: () => void;
  canCancel: boolean;
}) {
  const [commune, setCommune] = useState('');
  const [quartier, setQuartier] = useState('');
  const [referencePoint, setReferencePoint] = useState('');
  const [email] = useState(defaultEmail);
  const [coords, setCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [gpsStatus, setGpsStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onDraftChange?.({ commune, quartier, referencePoint, email, coords });
  }, [commune, quartier, referencePoint, email, coords, onDraftChange]);

  async function reverseGeocodeAndFill(lat: number, lng: number) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}&accept-language=fr`;
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) return;
      const data = (await res.json()) as {
        address?: Record<string, string | undefined>;
        display_name?: string;
      };
      const addr = data?.address;
      if (!addr) return;
      const detectedCommune =
        addr.city_district || addr.municipality || addr.suburb || addr.town || addr.city || '';
      const detectedQuartier =
        addr.neighbourhood || addr.quarter || addr.residential || addr.suburb || addr.road || '';
      const detectedRef = addr.road || addr.amenity || addr.landmark || '';
      if (detectedCommune) setCommune((prev) => prev.trim() || detectedCommune);
      if (detectedQuartier) setQuartier((prev) => prev.trim() || detectedQuartier);
      if (detectedRef) setReferencePoint((prev) => prev.trim() || detectedRef);
      if (detectedCommune || detectedQuartier) {
        setGpsStatus(`Position GPS détectée et champs préremplis (${lat.toFixed(5)}, ${lng.toFixed(5)}) ✓`);
      }
    } catch {
      // Silencieux si hors ligne ou service indisponible : les coordonnées GPS suffisent pour enregistrer.
    } finally {
      clearTimeout(timer);
    }
  }

  function useCurrentPosition() {
    setLocating(true);
    setError(null);
    setGpsStatus(null);
    if (!navigator.geolocation) {
      setError('La géolocalisation n’est pas supportée sur cet appareil. Indiquez votre commune et quartier.');
      setLocating(false);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const nextCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        setCoords(nextCoords);
        setGpsStatus(`Position GPS enregistrée (${nextCoords.lat.toFixed(5)}, ${nextCoords.lng.toFixed(5)}) ✓`);
        await reverseGeocodeAndFill(nextCoords.lat, nextCoords.lng);
        setLocating(false);
      },
      () => {
        setError('Localisation GPS refusée ou indisponible. Autorisez la position ou renseignez la commune et le quartier.');
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 8000 },
    );
  }

  async function handleSave() {
    if (!coords && (!commune.trim() || !quartier.trim())) {
      setError('Indiquez la commune et le quartier, ou cliquez sur « Utiliser ma position actuelle ».');
      return;
    }
    const targetCoords = coords || { lat: -1.6741, lng: 29.2285 };
    setSaving(true);
    setError(null);
    try {
      const { data } = await api.post<Address>('/users/me/addresses', {
        commune: commune.trim() || 'Position GPS',
        quartier: quartier.trim() || `${targetCoords.lat.toFixed(5)}, ${targetCoords.lng.toFixed(5)}`,
        referencePoint: referencePoint.trim() || undefined,
        latitude: targetCoords.lat,
        longitude: targetCoords.lng,
        isDefault: true,
      });
      onCreated(data);
    } catch (error: unknown) {
      const apiMsg = isAxiosError<{ message?: string | string[] }>(error)
        ? error.response?.data?.message
        : undefined;
      setError(
        Array.isArray(apiMsg)
          ? apiMsg.join(' ')
          : apiMsg || "Impossible d'enregistrer l'adresse.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-encre/15 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={useCurrentPosition}
          disabled={locating}
          className="inline-flex items-center gap-1.5 rounded-lg bg-seve/10 px-3 py-1.5 text-xs font-semibold text-seve hover:bg-seve/15 transition disabled:opacity-60"
        >
          <MapPin className="w-3.5 h-3.5" />
          <span>{locating ? 'Localisation en cours…' : coords ? 'Actualiser ma position GPS' : 'Utiliser ma position actuelle'}</span>
        </button>
        {defaultEmail && (
          <span className="text-[11px] font-mono text-encre/55 truncate">
            Compte : {defaultEmail}
          </span>
        )}
      </div>
      {gpsStatus && <p className="text-xs font-medium text-seve">{gpsStatus}</p>}

      <input
        value={commune}
        onChange={(e) => setCommune(e.target.value)}
        placeholder={coords ? 'Commune (optionnelle avec GPS)' : 'Commune'}
        className="w-full rounded-lg border border-encre/20 px-4 py-2"
      />
      <input
        value={quartier}
        onChange={(e) => setQuartier(e.target.value)}
        placeholder={coords ? 'Quartier (optionnel avec GPS)' : 'Quartier'}
        className="w-full rounded-lg border border-encre/20 px-4 py-2"
      />
      <input
        value={referencePoint}
        onChange={(e) => setReferencePoint(e.target.value)}
        placeholder="Repère (optionnel — ex: après le rond-point X, 2ème rue à droite)"
        className="w-full rounded-lg border border-encre/20 px-4 py-2"
      />

      {error && <p className="text-sm text-wax">{error}</p>}

      <div className="flex gap-3 pt-1">
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className="rounded-full bg-nuit text-brume text-sm font-medium px-5 py-2 hover:bg-nuit/90 transition-colors disabled:opacity-60"
        >
          {saving ? 'Enregistrement…' : 'Enregistrer cette adresse'}
        </button>
        {canCancel && (
          <button type="button" onClick={onCancel} className="text-sm text-encre/50 hover:underline">
            Annuler
          </button>
        )}
      </div>
    </div>
  );
}
