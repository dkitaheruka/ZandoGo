import { useEffect, useRef, useState, type ChangeEvent, type PointerEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { Camera, Eraser, ImagePlus, MessageSquare, PenTool, Phone, X } from 'lucide-react';
import { api, isRealApiMode } from '../lib/api';
import { safeGoogleMapsUrl } from '../lib/notification-alerts';
import {
  enqueueDeliveryProof,
  flushSingleDeliveryProof,
  getQueuedDeliveryProof,
  isNetworkError,
  type PendingDeliveryProof,
} from '../lib/offline-delivery-queue';
import {
  acceptAttribute,
  dataUrlToFile,
  formatCompressionSummary,
  readCompressedImageDataUrl,
  uploadFile,
  validateFile,
  type CompressedImageResult,
} from '../lib/upload';
import type { DeliveryJob } from '../lib/types';

type ProofType = 'PHOTO' | 'SIGNATURE' | 'OTP_CODE';
type Coords = { lat: number; lng: number };

const STATUS_LABEL: Record<DeliveryJob['status'], { label: string; className: string }> = {
  AWAITING_ASSIGNMENT: { label: "En attente d'assignation", className: 'bg-encre/10 text-encre/70' },
  ASSIGNED: { label: 'À récupérer', className: 'bg-safran/20 text-nuit' },
  PICKED_UP: { label: 'Colis récupéré', className: 'bg-seve/15 text-seve' },
  IN_TRANSIT: { label: 'En route', className: 'bg-seve/15 text-seve' },
  DELIVERED: { label: 'Livrée', className: 'bg-seve text-white' },
  FAILED: { label: 'Échec', className: 'bg-wax/15 text-wax' },
};

const ACTIVE_STATUSES: DeliveryJob['status'][] = ['ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'];
const PING_INTERVAL_MS = 12_000;

function getPosition(fallback: Coords): Promise<Coords> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) {
      resolve(fallback);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => resolve(fallback),
      { enableHighAccuracy: true, timeout: 6_000 },
    );
  });
}

function mapsUrl(lat: number, lng: number) {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}

function directionsUrl(job: DeliveryJob) {
  const safe = safeGoogleMapsUrl(job.dropoffRouteUrl);
  if (safe) return safe;
  const origin = `${job.pickupLat},${job.pickupLng}`;
  const destination = `${job.dropoffLat},${job.dropoffLng}`;
  return `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}&travelmode=driving`;
}

function pickupDirectionsUrl(job: DeliveryJob) {
  const safe = safeGoogleMapsUrl(job.pickupRouteUrl);
  if (safe) return safe;
  const destination = `${job.pickupLat},${job.pickupLng}`;
  return `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}&travelmode=driving`;
}

export function DeliveryCard({ job, onChanged }: { job: DeliveryJob; onChanged: () => void }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [chatBusy, setChatBusy] = useState<'client' | 'store' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showProof, setShowProof] = useState(false);
  const [proofType, setProofType] = useState<ProofType>('OTP_CODE');
  const [fileUrl, setFileUrl] = useState('');
  const [proofPhotoError, setProofPhotoError] = useState<string | null>(null);
  const [proofPhotoStats, setProofPhotoStats] = useState<CompressedImageResult | null>(null);
  const [otp, setOtp] = useState('');
  const [counterFee, setCounterFee] = useState(String(job.negotiatedFeeUsd ?? job.estimatedFee));
  const [confirmFail, setConfirmFail] = useState(false);
  const [queuedProof, setQueuedProof] = useState<PendingDeliveryProof | undefined>(() =>
    getQueuedDeliveryProof(job.id),
  );
  const [offlineNotice, setOfflineNotice] = useState<string | null>(null);
  const sigCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDrawingRef = useRef(false);
  const hasSignedRef = useRef(false);

  function getCanvasCoords(e: PointerEvent<HTMLCanvasElement>, canvas: HTMLCanvasElement) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  }

  function handleSigPointerDown(e: PointerEvent<HTMLCanvasElement>) {
    const canvas = sigCanvasRef.current;
    if (!canvas) return;
    canvas.setPointerCapture(e.pointerId);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { x, y } = getCanvasCoords(e, canvas);
    ctx.strokeStyle = '#172320';
    ctx.lineWidth = 2.6;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x, y);
    isDrawingRef.current = true;
    hasSignedRef.current = true;
  }

  function handleSigPointerMove(e: PointerEvent<HTMLCanvasElement>) {
    if (!isDrawingRef.current) return;
    const canvas = sigCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const { x, y } = getCanvasCoords(e, canvas);
    ctx.lineTo(x, y);
    ctx.stroke();
  }

  function handleSigPointerUp() {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    const canvas = sigCanvasRef.current;
    if (canvas && hasSignedRef.current) {
      setFileUrl(canvas.toDataURL('image/png'));
    }
  }

  function clearSignaturePad() {
    const canvas = sigCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    hasSignedRef.current = false;
    setFileUrl('');
  }

  async function handleProofPhotoSelect(e: ChangeEvent<HTMLInputElement>) {
    setProofPhotoError(null);
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const msg = validateFile(file, 'DELIVERY_PROOF');
    if (msg) {
      setProofPhotoError(msg);
      return;
    }

    try {
      const result = await readCompressedImageDataUrl(file);
      setFileUrl(result.dataUrl);
      setProofPhotoStats(result);
    } catch (err: any) {
      setProofPhotoError(err?.message || 'Impossible de charger cette photo.');
    }
  }

  const isActive = ACTIVE_STATUSES.includes(job.status);
  const order = job.subOrder.order;
  const store = job.subOrder.store;
  const status = STATUS_LABEL[job.status];
  const address = order.deliveryAddress;
  const cashDue = order.paymentTransactions.some(
    (t) => t.methodCode === 'CASH_ON_DELIVERY' && t.status === 'PENDING',
  );

  useEffect(() => {
    if (!isActive) return;

    const last: { current: Coords | null } = { current: null };
    const watchId = navigator.geolocation?.watchPosition(
      (pos) => {
        last.current = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      },
      () => {},
      { enableHighAccuracy: true },
    );

    const timer = window.setInterval(() => {
      if (last.current) {
        api.post(`/delivery/deliveries/${job.id}/ping`, last.current).catch(() => {});
      }
    }, PING_INTERVAL_MS);

    return () => {
      if (watchId !== undefined && navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId);
      }
      window.clearInterval(timer);
    };
  }, [isActive, job.id]);

  function describeError(err: any, fallback: string) {
    const apiMessage = err?.response?.data?.message;
    return Array.isArray(apiMessage) ? apiMessage.join(' ') : (apiMessage ?? err?.message ?? fallback);
  }

  async function handleNegotiateFee(action: 'ACCEPT' | 'COUNTER' | 'PROPOSE') {
    setBusy(true);
    setError(null);
    try {
      await api.post(`/delivery/deliveries/${job.id}/negotiate`, {
        action,
        feeUsd: action === 'ACCEPT' ? Number(job.negotiatedFeeUsd ?? job.estimatedFee) : Number(counterFee),
      });
      onChanged();
    } catch (err) {
      setError(describeError(err, 'Impossible de mettre à jour le tarif.'));
    } finally {
      setBusy(false);
    }
  }

  async function changeStatus(next: 'PICKED_UP' | 'IN_TRANSIT' | 'FAILED') {
    setBusy(true);
    setError(null);
    try {
      await api.patch(`/delivery/deliveries/${job.id}/status`, { status: next });
      setConfirmFail(false);
      onChanged();
    } catch (err) {
      setError(describeError(err, 'Action impossible.'));
    } finally {
      setBusy(false);
    }
  }

  async function complete() {
    setBusy(true);
    setError(null);
    setOfflineNotice(null);
    const position = await getPosition({ lat: job.dropoffLat, lng: job.dropoffLng });
    const rawProofPayload = {
      deliveryId: job.id,
      orderNumber: order.orderNumber,
      proofType,
      fileUrl: proofType === 'OTP_CODE' ? undefined : fileUrl,
      otpValue: proofType === 'OTP_CODE' ? otp : undefined,
      lat: position.lat,
      lng: position.lng,
    };
    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        const saved = enqueueDeliveryProof(rawProofPayload);
        if (!saved) {
          throw new Error('Stockage local plein : impossible de sauvegarder la preuve hors ligne.');
        }
        setQueuedProof(getQueuedDeliveryProof(job.id));
        setShowProof(false);
        setOfflineNotice('Preuve sauvegardée hors ligne. Elle sera envoyée automatiquement dès le retour du réseau.');
        return;
      }
      let submittedFileUrl: string | undefined = proofType === 'OTP_CODE' ? undefined : fileUrl;
      if (proofType !== 'OTP_CODE' && isRealApiMode && fileUrl.startsWith('data:')) {
        submittedFileUrl = await uploadFile(
          dataUrlToFile(fileUrl, `preuve-${job.id.slice(0, 8)}`),
          'DELIVERY_PROOF',
        );
      }
      await api.post(`/delivery/deliveries/${job.id}/complete`, {
        proofType,
        fileUrl: submittedFileUrl,
        otpValue: proofType === 'OTP_CODE' ? otp : undefined,
        lat: position.lat,
        lng: position.lng,
      });
      setQueuedProof(undefined);
      onChanged();
    } catch (err) {
      if (isNetworkError(err)) {
        const saved = enqueueDeliveryProof(rawProofPayload);
        if (saved) {
          setQueuedProof(getQueuedDeliveryProof(job.id));
          setShowProof(false);
          setOfflineNotice('Coupure réseau détectée : preuve sauvegardée localement, envoi automatique dès reconnexion.');
          return;
        }
      }
      setError(describeError(err, 'Confirmation impossible.'));
    } finally {
      setBusy(false);
    }
  }

  async function retryQueuedProof() {
    if (!queuedProof) return;
    setBusy(true);
    setError(null);
    const outcome = await flushSingleDeliveryProof(queuedProof);
    setBusy(false);
    if (outcome === 'synced') {
      setQueuedProof(undefined);
      setOfflineNotice(null);
      onChanged();
    } else if (outcome === 'dropped') {
      setQueuedProof(undefined);
      setOfflineNotice(null);
      setError('La preuve en attente a été refusée par le serveur (code expiré ou course déjà clôturée).');
    } else {
      setQueuedProof(getQueuedDeliveryProof(job.id));
      setOfflineNotice('Réseau toujours indisponible : la preuve reste en file d’attente.');
    }
  }

  async function openChat(target: 'client' | 'store') {
    setChatBusy(target);
    setError(null);
    try {
      const payload =
        target === 'client'
          ? {
              type: 'CUSTOMER_DELIVERY',
              orderId: order.id,
              orderNumber: order.orderNumber,
              otherUserId: order.customerId || order.customer?.id,
              storeId: store.id,
              storeName: order.customer?.fullName || `Client · ${order.orderNumber}`,
              productTitle: `Livraison ${order.orderNumber}`,
              productPriceUsd: Number(job.negotiatedFeeUsd ?? job.estimatedFee),
            }
          : {
              type: 'CUSTOMER_VENDOR',
              orderId: order.id,
              orderNumber: order.orderNumber,
              otherUserId: store.ownerId,
              storeId: store.id,
              storeName: store.storeName,
              productTitle: `Retrait ${order.orderNumber}`,
              productPriceUsd: Number(job.negotiatedFeeUsd ?? job.estimatedFee),
            };
      const { data } = await api.post<{ id: string }>('/chat/conversations', payload);
      navigate('/chat', { state: { conversationId: data.id } });
    } catch (err) {
      setError(describeError(err, 'Impossible d’ouvrir la conversation.'));
    } finally {
      setChatBusy(null);
    }
  }

  const proofReady = proofType === 'OTP_CODE' ? otp.trim().length > 0 : fileUrl.trim().length > 0;

  return (
    <div className="rounded-card border border-encre/10 bg-white p-5 shadow-xs">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="font-display font-semibold text-nuit">Commande {order.orderNumber}</p>
          <p className="text-sm text-encre/60">Retrait chez {store.storeName}</p>
        </div>
        <span className={`text-xs font-display font-medium px-3 py-1 rounded-card flex-shrink-0 ${status.className}`}>{status.label}</span>
      </div>

      <div className="mt-4 text-sm space-y-1.5">
        {address && (
          <p>
            <span className="text-encre/50">Livrer à : </span>
            {[address.commune, address.quartier].filter(Boolean).join(', ')}
            {address.referencePoint && <span className="block text-encre/60">{address.referencePoint}</span>}
          </p>
        )}
        <p className="text-encre/60">
          Course : {Number(job.estimatedFee).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} $
          {job.distanceKm !== undefined && ` · ${job.distanceKm.toFixed(1)} km estimés à vol d’oiseau`}
        </p>
        {job.status === 'ASSIGNED' && (
          <a
            href={pickupDirectionsUrl(job)}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-flex items-center gap-1.5 rounded-card bg-seve px-3.5 py-2 text-xs font-display font-bold text-white hover:bg-seve/90 transition"
          >
            Itinéraire vers la boutique (retrait) ↗
          </a>
        )}
        <p className="flex flex-wrap gap-4 text-xs font-semibold">
          <a
            href={pickupDirectionsUrl(job)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-seve hover:underline"
          >
            Route vers la boutique ↗
          </a>
          <a
            href={directionsUrl(job)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-seve hover:underline"
          >
            Itinéraire boutique → client ↗
          </a>
          <a
            href={mapsUrl(job.dropoffLat, job.dropoffLng)}
            target="_blank"
            rel="noopener noreferrer"
            className="text-seve hover:underline"
          >
            Point de livraison ↗
          </a>
        </p>

        <div className="mt-2 flex flex-wrap items-center gap-2 pt-1">
          <button
            type="button"
            disabled={chatBusy !== null}
            onClick={() => void openChat('client')}
            className="inline-flex items-center gap-1.5 rounded-card bg-nuit px-3 py-1.5 text-xs font-display font-bold text-safran hover:bg-nuit/90 transition disabled:opacity-60"
          >
            <MessageSquare className="h-3.5 w-3.5" />
            <span>{chatBusy === 'client' ? 'Ouverture…' : 'Discuter (client)'}</span>
          </button>
          {store.ownerId && (
            <button
              type="button"
              disabled={chatBusy !== null}
              onClick={() => void openChat('store')}
              className="inline-flex items-center gap-1.5 rounded-card border border-seve/30 bg-seve/10 px-3 py-1.5 text-xs font-display font-bold text-seve hover:bg-seve/20 transition disabled:opacity-60"
            >
              <MessageSquare className="h-3.5 w-3.5" />
              <span>{chatBusy === 'store' ? 'Ouverture…' : 'Discuter (boutique)'}</span>
            </button>
          )}
          {order.customer?.phone && (
            <a
              href={`tel:${order.customer.phone}`}
              className="inline-flex items-center gap-1.5 rounded-card border border-encre/15 bg-brume px-3 py-1.5 text-xs font-semibold text-nuit hover:bg-encre/10 transition"
            >
              <Phone className="h-3.5 w-3.5 text-seve" />
              <span>Appeler client</span>
            </a>
          )}
        </div>
      </div>

      {job.feeNegotiationStatus === 'PENDING_CUSTOMER_APPROVAL' ||
      job.feeNegotiationStatus === 'PAYMENT_PENDING' ? (
        <p className="mt-3 rounded-card border border-safran/40 bg-safran/10 px-3 py-2 text-xs text-nuit">
          En attente de l’approbation et du paiement du client. L’expédition reste bloquée.
        </p>
      ) : null}

      {(job.feeNegotiationStatus === 'PENDING_DRIVER' || job.feeNegotiationStatus === 'COUNTERED') && (
        <div className="mt-4 rounded-card border border-seve/30 bg-seve/5 p-3.5 text-xs space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-display font-bold text-nuit">
              Proposition tarif livraison à traiter
            </span>
            <span className="font-mono font-bold text-seve">
              Proposé : ${Number(job.negotiatedFeeUsd ?? job.estimatedFee).toFixed(2)}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => handleNegotiateFee('ACCEPT')}
              className="px-3.5 py-1.5 rounded-card bg-seve text-white font-display font-bold hover:bg-seve/90 transition"
            >
              Accepter ${Number(job.negotiatedFeeUsd ?? job.estimatedFee).toFixed(2)}
            </button>
            <input
              type="number"
              step="0.5"
              min="1"
              value={counterFee}
              onChange={(e) => setCounterFee(e.target.value)}
              className="w-20 rounded-card border border-encre/20 bg-white px-2.5 py-1.5 font-mono font-bold text-nuit"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => handleNegotiateFee('COUNTER')}
              className="px-3.5 py-1.5 rounded-card bg-nuit text-brume font-display font-bold hover:bg-nuit/90 transition"
            >
              Contre-offre ($)
            </button>
          </div>
        </div>
      )}

      {job.feeNegotiationStatus === 'REJECTED' && (
        <div className="mt-4 rounded-card border border-wax/30 bg-wax/5 p-3.5 text-xs space-y-2.5">
          <p className="font-display font-bold text-nuit">
            Le client a refusé le supplément. Vous pouvez proposer un autre tarif.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="number"
              step="0.5"
              min="1"
              value={counterFee}
              onChange={(e) => setCounterFee(e.target.value)}
              className="w-24 rounded-card border border-encre/20 bg-white px-2.5 py-1.5 font-mono font-bold text-nuit"
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => handleNegotiateFee('PROPOSE')}
              className="px-3.5 py-1.5 rounded-card bg-nuit text-brume font-display font-bold hover:bg-nuit/90 transition disabled:opacity-50"
            >
              Proposer à nouveau
            </button>
          </div>
        </div>
      )}

      {cashDue && (
        <div className="mt-4 rounded-card border-l-4 border-safran bg-safran/15 px-4 py-3 text-sm">
          <strong>Cash à encaisser : </strong>
          {Number(order.total).toLocaleString('fr-FR')} {order.currency}
          <span className="block text-encre/60">
            L'encaissement est enregistré, avec votre position, à la confirmation de livraison.
          </span>
        </div>
      )}

      {isActive && (
        <div className="mt-5 flex flex-wrap gap-3">
          {job.status === 'ASSIGNED' && (
            <button
              disabled={busy}
              onClick={() => changeStatus('PICKED_UP')}
              className="rounded-card bg-nuit text-brume text-sm font-medium px-5 py-2 hover:bg-nuit/90 transition-colors disabled:opacity-60"
            >
              J'ai récupéré le colis
            </button>
          )}
          {job.status === 'PICKED_UP' && (
            <button
              disabled={busy}
              onClick={() => changeStatus('IN_TRANSIT')}
              className="rounded-card bg-nuit text-brume text-sm font-medium px-5 py-2 hover:bg-nuit/90 transition-colors disabled:opacity-60"
            >
              Je suis en route
            </button>
          )}
          {(job.status === 'PICKED_UP' || job.status === 'IN_TRANSIT') && (
            <button
              disabled={busy}
              onClick={() => setShowProof((v) => !v)}
              className="rounded-card bg-seve text-white text-sm font-medium px-5 py-2 hover:bg-seve/90 transition-colors disabled:opacity-60"
            >
              Confirmer la livraison
            </button>
          )}
          {confirmFail ? (
            <div className="inline-flex items-center gap-2 rounded-card border border-wax/40 bg-wax/10 px-3 py-1.5">
              <span className="text-xs font-medium text-wax">Confirmer l'échec ?</span>
              <button
                type="button"
                disabled={busy}
                onClick={() => changeStatus('FAILED')}
                className="rounded-card bg-wax text-white text-xs font-semibold px-3 py-1 hover:bg-wax/90 disabled:opacity-60"
              >
                Oui, signaler
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmFail(false)}
                className="text-xs font-medium text-encre/70 hover:text-nuit px-2 py-1"
              >
                Annuler
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmFail(true)}
              className="rounded-card border border-wax text-wax text-sm font-medium px-5 py-2 hover:bg-wax/10 transition-colors disabled:opacity-60"
            >
              Signaler un échec
            </button>
          )}
        </div>
      )}

      {showProof && isActive && (
        <div className="mt-5 pt-5 border-t border-encre/10 space-y-3">
          <p className="text-sm font-medium text-nuit">Preuve de livraison (obligatoire)</p>
          <select
            value={proofType}
            onChange={(e) => {
              const next = e.target.value as ProofType;
              setProofType(next);
              setFileUrl('');
              hasSignedRef.current = false;
            }}
            className="w-full rounded-card border border-encre/20 px-3 py-2 text-sm bg-brume/40"
          >
            <option value="OTP_CODE">Code OTP communiqué par le client</option>
            <option value="PHOTO">Photo du colis remis</option>
            <option value="SIGNATURE">Signature du client</option>
          </select>

          {proofType === 'OTP_CODE' ? (
            <div className="space-y-1.5">
              <input
                value={otp}
                onChange={(e) => setOtp(e.target.value)}
                placeholder="Ex : 4829"
                className="w-full rounded-card border border-encre/20 px-3 py-2 text-sm font-mono"
              />
              {job.otpCode && (
                <button
                  type="button"
                  onClick={() => setOtp(job.otpCode || '')}
                  className="text-xs text-seve hover:underline"
                >
                  Pré-remplir le code de démonstration ({job.otpCode})
                </button>
              )}
            </div>
          ) : proofType === 'SIGNATURE' ? (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-medium text-nuit">
                  <PenTool className="w-3.5 h-3.5 text-seve" />
                  Faites signer le client au doigt ou à la souris ci-dessous
                </span>
                <button
                  type="button"
                  onClick={clearSignaturePad}
                  className="inline-flex items-center gap-1 text-wax hover:underline font-medium"
                >
                  <Eraser className="w-3 h-3" />
                  Effacer
                </button>
              </div>
              <div className="rounded-card border border-dashed border-encre/25 bg-brume/40 overflow-hidden">
                <canvas
                  ref={sigCanvasRef}
                  width={480}
                  height={160}
                  onPointerDown={handleSigPointerDown}
                  onPointerMove={handleSigPointerMove}
                  onPointerUp={handleSigPointerUp}
                  onPointerCancel={handleSigPointerUp}
                  className="w-full h-36 bg-white touch-none cursor-crosshair block"
                />
              </div>
              <input
                type="url"
                value={fileUrl}
                onChange={(e) => setFileUrl(e.target.value)}
                placeholder="Ou collez un lien vers une signature numérisée"
                className="w-full rounded-card border border-encre/20 px-3 py-2 text-xs"
              />
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <label className="cursor-pointer inline-flex items-center gap-1.5 px-3 py-2 rounded-card bg-seve text-white text-xs font-display font-bold hover:bg-seve/90 transition">
                  <ImagePlus className="w-3.5 h-3.5" />
                  <span>Depuis la galerie</span>
                  <input
                    type="file"
                    accept={acceptAttribute('DELIVERY_PROOF')}
                    onChange={handleProofPhotoSelect}
                    className="sr-only"
                  />
                </label>
                <label className="cursor-pointer inline-flex items-center gap-1.5 px-3 py-2 rounded-card bg-nuit text-safran text-xs font-display font-bold hover:bg-nuit/90 transition">
                  <Camera className="w-3.5 h-3.5" />
                  <span>Prendre une photo</span>
                  <input
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleProofPhotoSelect}
                    className="sr-only"
                  />
                </label>
              </div>
              <p className="text-[11px] text-encre/55">
                Optimisation auto WebP/JPEG (max 5 Mo) pour un envoi rapide sur le terrain.
              </p>

              {proofPhotoError && <p className="text-xs text-wax">{proofPhotoError}</p>}

              {fileUrl && (
                <div className="flex items-center gap-3 rounded-card border border-seve/25 bg-seve/5 p-2">
                  <div className="relative shrink-0 rounded-lg overflow-hidden border border-encre/15 bg-brume/40">
                    <img src={fileUrl} alt="Preuve photo du colis" className="h-16 w-20 object-cover block" />
                    <button
                      type="button"
                      onClick={() => {
                        setFileUrl('');
                        setProofPhotoStats(null);
                      }}
                      className="absolute top-1 right-1 p-1 rounded-full bg-nuit/80 text-white hover:bg-wax transition"
                      title="Retirer la photo"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="min-w-0 text-[11px]">
                    <p className="font-semibold text-seve">
                      {proofPhotoStats?.compressed ? 'Photo optimisée et prête' : 'Photo prête à envoyer'}
                    </p>
                    {proofPhotoStats && (
                      <p className="font-mono text-[10px] text-encre/75 mt-0.5">
                        {formatCompressionSummary(proofPhotoStats)}
                      </p>
                    )}
                  </div>
                </div>
              )}

              <input
                type="url"
                value={fileUrl}
                onChange={(e) => setFileUrl(e.target.value)}
                placeholder="Ou collez un lien vers la photo"
                className="w-full rounded-card border border-encre/20 px-3 py-2 text-xs"
              />
              <button
                type="button"
                onClick={() => setFileUrl('/src/assets/images/marketplace_parcel_default_1794567970796.jpg')}
                className="text-xs text-seve hover:underline"
              >
                Utiliser une capture preuve de remise
              </button>
            </div>
          )}

          <button
            disabled={busy || !proofReady}
            onClick={complete}
            className="rounded-card bg-seve text-white text-sm font-medium px-5 py-2 hover:bg-seve/90 transition-colors disabled:opacity-50"
          >
            {busy ? 'Confirmation…' : 'Valider la remise'}
          </button>
        </div>
      )}

      {job.status === 'DELIVERED' && job.deliveryProof?.fileUrl && (
        <div className="mt-4 pt-3 border-t border-encre/10 flex items-center gap-3">
          <img
            src={job.deliveryProof.fileUrl}
            alt="Preuve de livraison"
            className="h-14 w-14 rounded-card object-cover border border-encre/15 shrink-0"
          />
          <div className="text-xs">
            <p className="font-display font-bold text-nuit">Preuve de remise enregistrée</p>
            <p className="text-encre/60 font-mono text-[11px]">
              {new Date(job.deliveryProof.recordedAt).toLocaleString('fr-FR')}
            </p>
          </div>
        </div>
      )}

      {(queuedProof || offlineNotice) && (
        <div className="mt-4 rounded-card border border-safran/50 bg-safran/15 px-3.5 py-2.5 text-xs text-nuit flex flex-wrap items-center justify-between gap-2">
          <span>
            {offlineNotice ||
              'Preuve de remise en attente de réseau — envoi automatique dès reconnexion.'}
          </span>
          {queuedProof && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void retryQueuedProof()}
              className="rounded-lg bg-nuit px-2.5 py-1 text-[11px] font-display font-bold text-safran hover:bg-nuit/90 disabled:opacity-50"
            >
              {busy ? 'Envoi…' : 'Réessayer maintenant'}
            </button>
          )}
        </div>
      )}

      {error && <p className="mt-4 text-sm text-wax">{error}</p>}
    </div>
  );
}
