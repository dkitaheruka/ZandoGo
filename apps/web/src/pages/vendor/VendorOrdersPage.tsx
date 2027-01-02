import { FormEvent, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import {
  ShoppingBag,
  Truck,
  CheckCircle2,
  Wallet,
  ArrowUpRight,
  Clock,
  Package,
  ShieldCheck,
  Lock,
  AlertTriangle,
  Zap,
  MapPin,
  LocateFixed,
  UserRound,
} from 'lucide-react';
import { VendorLayout } from '../../components/vendor/VendorLayout';
import { VendorDeliveryConfigCard } from '../../components/vendor/VendorDeliveryConfigCard';
import { PaymentOperatorStrip, detectOperatorFromPhone, OPERATOR_META } from '../../components/PaymentOperatorLogos';
import { api, isRealApiMode } from '../../lib/api';
import {
  acceptAttribute,
  compressImageFileWithStats,
  formatCompressionSummary,
  uploadFile,
  validateFile,
  type CompressedImageResult,
} from '../../lib/upload';
import type { StoreDeliveryConfig, VendorStore, WalletSummary } from '../../lib/types';

interface VendorOrderRow {
  id: string;
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  status: string;
  buyerName?: string;
  destinationCity?: string;
  isPaid?: boolean;
  paidAt?: string;
  escrowStatus?: string;
  escrowReleaseAt?: string;
  total: number;
  currency: string;
  createdAt: string;
  deliveryOption?: { code?: string; name: string };
  vendorMayChooseAgent?: boolean;
  delivery?: {
    id: string;
    status: string;
    agentId?: string | null;
    deliveryOptionCode?: string | null;
    pickupLat?: number;
    pickupLng?: number;
    dropoffLat?: number;
    dropoffLng?: number;
  } | null;
  hasDigitalItems?: boolean;
  autoFulfilled?: boolean;
  items: { id: string; quantity?: number; productTitle?: string; unitPrice?: number; productType?: string }[];
}

export function VendorOrdersPage() {
  const { storeId = 'store-1' } = useParams();
  const [store, setStore] = useState<VendorStore | null>(null);
  const [deliveryConfig, setDeliveryConfig] = useState<StoreDeliveryConfig | null>(null);
  const [orders, setOrders] = useState<VendorOrderRow[]>([]);
  const [wallet, setWallet] = useState<WalletSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [payoutError, setPayoutError] = useState<string | null>(null);

  // Payout form
  const [payoutAmount, setPayoutAmount] = useState('');
  const [payoutMethod, setPayoutMethod] = useState('M-Pesa Vodacom (+243)');
  const [payoutDestination, setPayoutDestination] = useState('+243820001122');
  const [payoutSending, setPayoutSending] = useState(false);

  function loadAll() {
    setLoading(true);
    Promise.all([
      api.get<VendorStore>(`/vendors/stores/${storeId}`).catch(() => ({ data: null })),
      api.get<VendorOrderRow[]>(`/vendors/stores/${storeId}/orders`).catch(() => ({ data: [] })),
      api.get<WalletSummary>(`/wallets/mine?storeId=${storeId}`).catch(() => ({ data: null })),
    ])
      .then(([stRes, ordRes, walRes]) => {
        if (stRes.data) setStore(stRes.data);
        setOrders(ordRes.data || []);
        if (walRes.data) setWallet(walRes.data);
      })
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    loadAll();
  }, [storeId]);

  const isPayoutBlocked = Boolean(wallet?.payoutBlocked || store?.payoutBlocked);
  const immediateAuthorized = Boolean(
    wallet?.immediateWithdrawalAuthorized || store?.immediateWithdrawalEnabled,
  );
  const maxWithdrawable =
    (wallet?.availableBalanceUsd ?? 0) + (immediateAuthorized ? wallet?.lockedEscrowUsd ?? 0 : 0);
  const blockReason =
    wallet?.payoutBlockReason ||
    store?.payoutBlockReason ||
    'Les retraits sont temporairement suspendus par l’administration suite à un litige client pertinent.';

  async function updateSubOrderStatus(subOrderId: string, nextStatus: 'PROCESSING' | 'SHIPPED') {
    await api.patch(`/vendors/stores/${storeId}/orders/${subOrderId}/status`, { status: nextStatus });
    setOrders((prev) => prev.map((o) => (o.id === subOrderId ? { ...o, status: nextStatus } : o)));
    setNotice(
      nextStatus === 'PROCESSING'
        ? 'Commande passée en préparation entrepôt.'
        : 'Colis marqué comme expédié au transporteur.',
    );
    setTimeout(() => setNotice(null), 3500);
  }

  async function markAsShipped(subOrderId: string) {
    await updateSubOrderStatus(subOrderId, 'SHIPPED');
  }

  async function handleRequestPayout(e: FormEvent) {
    e.preventDefault();
    const amount = Number(payoutAmount);
    if (!amount || amount <= 0) return;
    setPayoutSending(true);
    setPayoutError(null);
    setNotice(null);
    try {
      await api.post('/wallets/payout', {
        storeId,
        amountUsd: amount,
        method: payoutMethod,
        destination: payoutDestination,
      });
      setPayoutAmount('');
      setNotice(`Demande de retrait de $${amount.toFixed(2)} envoyée vers ${payoutMethod}.`);
      loadAll();
    } catch (err: any) {
      setPayoutError(
        err?.response?.data?.message ||
          'Retrait refusé : vos retraits sont actuellement bloqués en raison d’un litige ouvert.',
      );
    } finally {
      setPayoutSending(false);
    }
  }

  return (
    <VendorLayout storeId={storeId} storeName={store?.storeName}>
      <div className="max-w-6xl space-y-8">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-encre/10 pb-5">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-nuit uppercase tracking-wider font-display">
              <ShoppingBag className="w-4 h-4 text-safran" />
              <span>Expéditions & Trésorerie Marchande</span>
            </div>
            <h1 className="mt-1 font-display text-2xl lg:text-3xl font-bold text-nuit tracking-tight">
              Commandes, Expéditions & Retraits — {store?.storeName || 'Boutique'}
            </h1>
            <p className="mt-1 text-xs text-encre/70">
              Préparez vos colis, confiez-les aux transporteurs ZandoGo et encaissez vos ventes débloquées par Mobile Money.
            </p>
          </div>
        </div>

        {isPayoutBlocked && (
          <div className="p-4 rounded-card bg-wax/10 border border-wax/40 text-xs text-wax space-y-2" role="alert">
            <div className="flex items-center gap-2 font-display font-bold text-sm">
              <Lock className="w-4 h-4 shrink-0" />
              <span>Retraits Mobile Money temporairement bloqués par l’administration</span>
            </div>
            <p className="text-encre/85">{blockReason}</p>
            {wallet?.blockingDisputes && wallet.blockingDisputes.length > 0 && (
              <div className="pt-1 flex flex-wrap gap-2">
                {wallet.blockingDisputes.map((bd) => (
                  <span
                    key={bd.id}
                    className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded bg-white border border-wax/30 text-[11px] font-mono text-wax"
                  >
                    <AlertTriangle className="w-3 h-3" />
                    <span>{bd.orderNumber} : {bd.reason}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {notice && (
          <div className="p-3.5 rounded-card bg-seve/10 border border-seve/25 text-xs font-medium text-seve flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {payoutError && (
          <div className="p-3.5 rounded-card bg-wax/10 border border-wax/30 text-xs font-medium text-wax flex items-center gap-2">
            <Lock className="w-4 h-4 shrink-0" />
            <span>{payoutError}</span>
          </div>
        )}

        {/* Wallet & Payout Section */}
        <div className="grid lg:grid-cols-[1.1fr_1fr] gap-6">
          <div className="p-6 rounded-card bg-nuit text-brume border border-white/10 space-y-5 shadow-xs">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-2 text-xs font-display font-bold uppercase tracking-wider text-safran">
                <Wallet className="w-4 h-4" />
                <span>Portefeuille Boutique</span>
              </span>
              {isPayoutBlocked ? (
                <span className="inline-flex items-center gap-1 text-[11px] text-wax font-semibold">
                  <Lock className="w-3.5 h-3.5" />
                  <span>Retraits Gelés</span>
                </span>
              ) : immediateAuthorized ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-seve/20 border border-seve/40 text-[11px] text-seve font-display font-bold">
                  <Zap className="w-3.5 h-3.5 text-safran" />
                  <span>Retrait immédiat autorisé par le Super Admin</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-[11px] text-seve font-semibold">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Déblocage 48h dès paiement</span>
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="p-4 rounded-xl bg-white/5 border border-white/10">
                <span className="text-[11px] text-brume/60 block">Disponible au retrait</span>
                <p className="font-display text-2xl font-extrabold text-seve mt-1 tabular-nums">
                  ${(wallet?.availableBalanceUsd ?? 0).toLocaleString('fr-FR', { minimumFractionDigits: 2 })}
                </p>
              </div>
              <div className="p-4 rounded-xl bg-white/5 border border-white/10">
                <span className="text-[11px] text-brume/60 block">En cours sous séquestre</span>
                <p className="font-display text-2xl font-extrabold text-safran mt-1 tabular-nums">
                  ${(wallet?.lockedEscrowUsd ?? 0).toLocaleString('fr-FR', { minimumFractionDigits: 2 })}
                </p>
              </div>
            </div>

            {wallet?.payouts && wallet.payouts.length > 0 && (
              <div className="pt-2 border-t border-white/10 space-y-2 text-xs">
                <span className="text-[10px] uppercase font-mono text-brume/50 block">Derniers retraits</span>
                {wallet.payouts.slice(0, 3).map((p) => (
                  <div key={p.id} className="flex items-center justify-between text-brume/80">
                    <span>{p.method}</span>
                    <span className="font-mono tabular-nums">
                      ${p.amountUsd.toFixed(2)} · <strong className="text-safran">{p.status}</strong>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <form
            onSubmit={handleRequestPayout}
            className="p-6 rounded-card bg-white border border-encre/10 shadow-xs space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display font-bold text-sm text-nuit">Demander un versement (Mobile Money / Banque)</h2>
              <PaymentOperatorStrip compact />
            </div>
            <div className="grid sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block font-semibold text-encre/70 mb-1">
                  Montant ($ USD){immediateAuthorized ? ` — Max $${maxWithdrawable.toFixed(2)}` : ''}
                </label>
                <input
                  required
                  type="number"
                  min={1}
                  max={maxWithdrawable > 0 ? maxWithdrawable : undefined}
                  step="0.5"
                  disabled={isPayoutBlocked}
                  placeholder={immediateAuthorized ? `Jusqu’à ${maxWithdrawable.toFixed(2)}` : 'ex: 250'}
                  value={payoutAmount}
                  onChange={(e) => setPayoutAmount(e.target.value)}
                  className="w-full rounded-card border border-encre/20 bg-brume/30 px-3.5 py-2 font-display font-bold text-nuit outline-none focus:border-safran disabled:opacity-50"
                />
              </div>
              <div>
                <label className="block font-semibold text-encre/70 mb-1">Canal de versement</label>
                <select
                  value={payoutMethod}
                  disabled={isPayoutBlocked}
                  onChange={(e) => setPayoutMethod(e.target.value)}
                  className="w-full rounded-card border border-encre/20 bg-brume/30 px-3 py-2 text-nuit outline-none focus:border-safran disabled:opacity-50"
                >
                  <option value="M-Pesa Vodacom (+243)">M-Pesa Vodacom (+243)</option>
                  <option value="Airtel Money RDC">Airtel Money RDC</option>
                  <option value="Orange Money RDC">Orange Money RDC</option>
                  <option value="MTN MoMo (+243 / +250)">MTN MoMo (+243 / +250)</option>
                  <option value="Virement Rawbank / EquityBCDC">Virement Rawbank / EquityBCDC</option>
                </select>
              </div>
            </div>

            <div className="text-xs">
              <label className="block font-semibold text-encre/70 mb-1">Numéro ou IBAN bénéficiaire</label>
              <input
                required
                disabled={isPayoutBlocked}
                value={payoutDestination}
                onChange={(e) => {
                  const val = e.target.value;
                  setPayoutDestination(val);
                  const detected = detectOperatorFromPhone(val);
                  if (detected === 'MOBILE_MONEY_MPESA') setPayoutMethod('M-Pesa Vodacom (+243)');
                  else if (detected === 'MOBILE_MONEY_AIRTEL') setPayoutMethod('Airtel Money RDC');
                  else if (detected === 'MOBILE_MONEY_ORANGE') setPayoutMethod('Orange Money RDC');
                  else if (detected === 'MOBILE_MONEY_MTN') setPayoutMethod('MTN MoMo (+243 / +250)');
                }}
                className="w-full rounded-card border border-encre/20 bg-brume/30 px-3.5 py-2 font-mono text-nuit outline-none focus:border-safran disabled:opacity-50"
              />
              {(() => {
                const d = detectOperatorFromPhone(payoutDestination);
                return d ? (
                  <p className="mt-1 text-[11px] text-seve font-medium">
                    Opérateur détecté : {OPERATOR_META[d].label}
                  </p>
                ) : null;
              })()}
            </div>

            <button
              type="submit"
              disabled={isPayoutBlocked || payoutSending || !payoutAmount}
              className={`w-full rounded-card font-display font-bold py-2.5 text-xs transition inline-flex items-center justify-center gap-1.5 disabled:opacity-50 ${
                isPayoutBlocked
                  ? 'bg-wax/20 text-wax cursor-not-allowed'
                  : 'bg-safran hover:bg-safran/90 text-nuit'
              }`}
            >
              {isPayoutBlocked ? <Lock className="w-4 h-4" /> : <ArrowUpRight className="w-4 h-4" />}
              <span>
                {isPayoutBlocked
                  ? 'Retraits bloqués suite à un litige'
                  : payoutSending
                  ? 'Traitement…'
                  : 'Initier le retrait sécurisé'}
              </span>
            </button>
          </form>
        </div>

        {/* Default Delivery Agent & Fixed Fee Configuration */}
        <VendorDeliveryConfigCard
          storeId={storeId}
          canEdit={store?.userStoreRole !== 'STAFF'}
          onUpdated={setDeliveryConfig}
        />

        {/* Sub-Orders Table */}
        <div className="space-y-4">
          <h2 className="font-display font-bold text-base text-nuit">
            Commandes Reçues ({orders.length})
          </h2>

          {loading ? (
            <div className="py-16 text-center font-mono text-xs text-encre/50">Chargement des commandes…</div>
          ) : orders.length === 0 ? (
            <div className="p-12 text-center rounded-card bg-white border border-encre/10 text-xs text-encre/60">
              Aucune commande enregistrée pour cette boutique.
            </div>
          ) : (
            <div className="space-y-3">
              {orders.map((ord) => (
                <div
                  key={ord.id}
                  className="p-5 rounded-card bg-white border border-encre/10 shadow-xs flex flex-wrap items-center justify-between gap-4"
                >
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-display font-bold text-sm text-nuit">{ord.orderNumber}</span>
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-display font-bold bg-brume text-nuit border border-encre/15">
                        {ord.status}
                      </span>
                      {ord.isPaid ? (
                        <>
                          <span className="text-[10px] font-semibold text-seve bg-seve/10 px-2 py-0.5 rounded-full">
                            {immediateAuthorized || ord.escrowStatus === 'RELEASED_TO_VENDOR'
                              ? 'Payée · Fonds disponibles'
                              : 'Payée (Séquestre)'}
                          </span>
                          {(() => {
                            if (immediateAuthorized || ord.escrowStatus === 'RELEASED_TO_VENDOR') {
                              return (
                                <span className="text-[10px] font-mono font-bold text-seve bg-safran/25 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                                  <Zap className="w-3 h-3 text-nuit" />
                                  Versement direct immédiat
                                </span>
                              );
                            }

                            const releaseIso =
                              ord.escrowReleaseAt ||
                              (ord.paidAt
                                ? new Date(new Date(ord.paidAt).getTime() + 48 * 3600 * 1000).toISOString()
                                : null);
                            if (!releaseIso) return null;
                            const msLeft = new Date(releaseIso).getTime() - Date.now();
                            if (msLeft <= 0) {
                              return (
                                <span className="text-[10px] font-mono font-semibold text-seve bg-seve/10 px-2 py-0.5 rounded-full">
                                  48h écoulées · Fonds débloqués
                                </span>
                              );
                            }
                            const hrs = Math.floor(msLeft / 3600000);
                            const mins = Math.floor((msLeft % 3600000) / 60000);
                            return (
                              <span className="text-[10px] font-mono font-semibold text-nuit bg-safran/20 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                Déblocage 48h dans {hrs}h {mins}m
                              </span>
                            );
                          })()}
                        </>
                      ) : (
                        <span className="text-[10px] font-semibold text-nuit bg-safran/20 px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          En attente paiement
                        </span>
                      )}
                    </div>

                    <p className="text-xs text-encre/70">
                      Acheteur : <strong className="text-nuit">{ord.buyerName || 'Client ZandoGo'}</strong> · Destination :{' '}
                      <span className="text-seve font-medium">{ord.destinationCity || 'Goma (Nord-Kivu)'}</span>
                    </p>

                    <div className="text-xs text-encre/65 flex flex-wrap gap-2">
                      {ord.items?.map((it) => (
                        <span key={it.id} className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-brume text-[11px]">
                          <Package className="w-3 h-3 text-seve" />
                          {it.quantity || 1} × {it.productTitle}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="text-right mr-2">
                      <span className="block text-[10px] text-encre/50 font-mono">Total</span>
                      <span className="font-display text-base font-extrabold text-nuit tabular-nums">
                        ${Number(ord.total).toFixed(2)}
                      </span>
                    </div>

                    {ord.autoFulfilled || ord.hasDigitalItems ? (
                      <span className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-card bg-seve/10 border border-seve/30 text-seve text-[11px] font-display font-bold">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>
                          {ord.isPaid
                            ? 'Lien PDF envoyé automatiquement par le système'
                            : 'Envoi PDF automatique dès paiement'}
                        </span>
                      </span>
                    ) : (
                      <>
                        {ord.status === 'PENDING' && (
                          <button
                            type="button"
                            onClick={() => updateSubOrderStatus(ord.id, 'PROCESSING')}
                            className="px-4 py-2 rounded-card bg-nuit hover:bg-nuit/90 text-brume text-xs font-display font-bold transition"
                          >
                            Préparer colis
                          </button>
                        )}

                        {((ord.status === 'PROCESSING' || ord.status === 'PENDING') &&
                          ord.isPaid &&
                          ord.deliveryOption?.code !== 'CLICK_AND_COLLECT' &&
                          !ord.delivery) && (
                            <DeliveryAssignmentPanel
                              order={ord}
                              deliveryConfig={deliveryConfig}
                              onAssigned={() => markAsShipped(ord.id)}
                              onRefresh={loadAll}
                            />
                          )}

                        {ord.delivery &&
                          ord.delivery.deliveryOptionCode === 'VENDOR_SELF' &&
                          ord.delivery.status !== 'DELIVERED' && (
                            <VendorSelfDeliveryPanel
                              delivery={ord.delivery}
                              onUpdated={loadAll}
                            />
                          )}

                        {ord.delivery &&
                          ord.delivery.deliveryOptionCode !== 'VENDOR_SELF' &&
                          ord.delivery.status !== 'DELIVERED' &&
                          (ord.status === 'PROCESSING' || ord.status === 'PENDING') &&
                          ord.isPaid && (
                            <DeliveryAssignmentPanel
                              order={ord}
                              deliveryConfig={deliveryConfig}
                              onAssigned={() => markAsShipped(ord.id)}
                              onRefresh={loadAll}
                            />
                          )}
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </VendorLayout>
  );
}

                            interface NearbyDeliveryAgent {
                              id: string;
                              fullName: string;
                              vehicleType: string;
                              distanceKm: number;
                            }

                            function DeliveryAssignmentPanel({
                              order,
                              deliveryConfig,
                              onAssigned,
                              onRefresh,
                            }: {
                              order: VendorOrderRow;
                              deliveryConfig?: StoreDeliveryConfig | null;
                              onAssigned: () => Promise<void>;
                              onRefresh: () => void;
                            }) {
                              const [expanded, setExpanded] = useState(false);
                              const [pickupLat, setPickupLat] = useState('');
                              const [pickupLng, setPickupLng] = useState('');
                              const [deliveryId, setDeliveryId] = useState<string | null>(order.delivery?.id ?? null);
                              const [agents, setAgents] = useState<NearbyDeliveryAgent[]>([]);
                              const [loading, setLoading] = useState(false);
                              const [error, setError] = useState<string | null>(null);
                              const [notice, setNotice] = useState<string | null>(null);

                              useEffect(() => {
                                if (!expanded || !deliveryId || !order.vendorMayChooseAgent || order.delivery?.agentId) return;
                                loadNearbyAgents(deliveryId).catch((err: any) => {
                                  setError(err?.response?.data?.message || 'Impossible de charger les livreurs proches.');
                                });
                              }, [deliveryId, expanded, order.delivery?.agentId, order.vendorMayChooseAgent]);

                              function locatePickup() {
                                setError(null);
                                if (!navigator.geolocation) {
                                  setError('La géolocalisation n’est pas disponible. Saisissez les coordonnées du point de retrait.');
                                  return;
                                }
                                navigator.geolocation.getCurrentPosition(
                                  ({ coords }) => {
                                    setPickupLat(String(coords.latitude));
                                    setPickupLng(String(coords.longitude));
                                    setError(null);
                                  },
                                  () => setError('Position inaccessible. Autorisez le GPS ou saisissez les coordonnées manuellement.'),
                                  { enableHighAccuracy: true, timeout: 12_000 },
                                );
                              }

                              async function loadNearbyAgents(id: string) {
                                const { data } = await api.get<NearbyDeliveryAgent[]>(`/delivery/deliveries/${id}/nearby-agents`);
                                setAgents(data);
                              }

                              async function finishAssignment() {
                                await onAssigned();
                                setExpanded(false);
                              }

                              async function createDelivery(modeOverride?: 'vendor_self' | 'vendor_dedicated') {
                                const lat = Number(pickupLat);
                                const lng = Number(pickupLng);
                                if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
                                  setError('Saisissez des coordonnées GPS valides pour le point de retrait.');
                                  return;
                                }

                                const mode = modeOverride ?? (order.vendorMayChooseAgent ? 'vendor_choose' : 'pool');
                                setLoading(true);
                                setError(null);
                                try {
                                  const { data } = await api.post<{ id: string; agentId?: string | null; deliveryOptionCode?: string | null }>('/delivery/deliveries', {
                                    subOrderId: order.id,
                                    pickupLat: lat,
                                    pickupLng: lng,
                                    mode,
                                    ...(mode === 'vendor_dedicated' && deliveryConfig?.defaultAgentId
                                      ? { dedicatedAgentId: deliveryConfig.defaultAgentId }
                                      : {}),
                                  });
                                  if (mode === 'vendor_self') {
                                    await onAssigned();
                                    onRefresh();
                                    setExpanded(false);
                                  } else if (mode === 'vendor_dedicated' && data.agentId) {
                                    await finishAssignment();
                                    onRefresh();
                                  } else if (order.vendorMayChooseAgent) {
                                    setDeliveryId(data.id);
                                    setNotice('Course créée. Choisissez un livreur disponible près du point de retrait.');
                                  } else if (data.agentId) {
                                    await finishAssignment();
                                  } else {
                                    setDeliveryId(data.id);
                                    setNotice('Course créée, aucun coursier disponible pour le moment. Relancez la recherche plus tard.');
                                  }
                                } catch (err: any) {
                                  setError(err?.response?.data?.message || 'Impossible de créer la course.');
                                } finally {
                                  setLoading(false);
                                }
                              }

                              async function assignAgent(agentId: string) {
                                if (!deliveryId) return;
                                setLoading(true);
                                setError(null);
                                try {
                                  await api.post(`/delivery/deliveries/${deliveryId}/assign/${agentId}`);
                                  await finishAssignment();
                                } catch (err: any) {
                                  setError(err?.response?.data?.message || 'Ce livreur n’est plus disponible. Actualisez la liste.');
                                } finally {
                                  setLoading(false);
                                }
                              }

                              async function retryNearestAssignment() {
                                if (!deliveryId) return;
                                setLoading(true);
                                setError(null);
                                try {
                                  const { data } = await api.post<{ agentId?: string | null }>(
                                    `/delivery/deliveries/${deliveryId}/assign-nearest`,
                                  );
                                  if (data.agentId) await finishAssignment();
                                  else setNotice('Aucun coursier disponible pour le moment. Vous pourrez relancer la recherche.');
                                } catch (err: any) {
                                  setError(err?.response?.data?.message || 'Impossible de relancer l’assignation automatique.');
                                } finally {
                                  setLoading(false);
                                }
                              }

                              async function refreshAgents() {
                                if (!deliveryId) return;
                                setLoading(true);
                                setError(null);
                                try {
                                  await loadNearbyAgents(deliveryId);
                                } catch (err: any) {
                                  setError(err?.response?.data?.message || 'Impossible d’actualiser les livreurs proches.');
                                } finally {
                                  setLoading(false);
                                }
                              }

                              return (
                                <div className="relative">
                                  <button
                                    type="button"
                                    onClick={() => setExpanded((open) => !open)}
                                    className="inline-flex min-h-10 items-center gap-1.5 rounded-card bg-seve px-3 py-2 text-xs font-display font-bold text-brume transition hover:bg-seve/90"
                                  >
                                    <Truck className="h-3.5 w-3.5" />
                                    <span>{order.delivery ? 'Gérer la course' : 'Créer la course'}</span>
                                  </button>
                                  {expanded && (
                                    <div className="mt-3 w-full min-w-[min(22rem,calc(100vw-2rem))] max-w-lg rounded-card border border-encre/10 bg-white p-4 text-left shadow-md sm:absolute sm:right-0 sm:z-20">
                                      <div className="flex items-start justify-between gap-3">
                                        <div>
                                          <h3 className="font-display font-bold text-nuit">Point de retrait</h3>
                                          <p className="mt-1 text-xs text-encre/60">
                                            Utilisez le GPS du téléphone ou saisissez les coordonnées de la boutique.
                                          </p>
                                        </div>
                                        <button type="button" onClick={locatePickup} className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-card border border-encre/15 px-2.5 text-xs font-semibold text-nuit">
                                          <LocateFixed className="h-3.5 w-3.5" />
                                          Ma position
                                        </button>
                                      </div>

                                      {!deliveryId && (
                                        <div className="mt-3 grid grid-cols-2 gap-2">
                                          <label className="text-[11px] font-semibold text-encre/70">
                                            Latitude
                                            <input
                                              type="number"
                                              step="any"
                                              value={pickupLat}
                                              onChange={(event) => setPickupLat(event.target.value)}
                                              className="mt-1 min-h-10 w-full rounded-card border border-encre/15 px-2 text-sm text-nuit"
                                            />
                                          </label>
                                          <label className="text-[11px] font-semibold text-encre/70">
                                            Longitude
                                            <input
                                              type="number"
                                              step="any"
                                              value={pickupLng}
                                              onChange={(event) => setPickupLng(event.target.value)}
                                              className="mt-1 min-h-10 w-full rounded-card border border-encre/15 px-2 text-sm text-nuit"
                                            />
                                          </label>
                                        </div>
                                      )}

                                      {order.vendorMayChooseAgent && (
                                        <p className="mt-3 flex items-start gap-2 rounded-card bg-seve/5 p-2 text-xs text-encre/70">
                                          <UserRound className="mt-0.5 h-4 w-4 shrink-0 text-seve" />
                                          Le client a autorisé la boutique à choisir parmi les livreurs disponibles les plus proches.
                                        </p>
                                      )}

                                      {notice && <p className="mt-3 text-xs font-medium text-seve">{notice}</p>}
                                      {error && <p className="mt-3 text-xs text-wax" role="alert">{error}</p>}

                                      {!deliveryId ? (
                                        <div className="mt-3 space-y-2">
                                          {deliveryConfig?.defaultAgentId && (
                                            <button
                                              type="button"
                                              onClick={() => createDelivery('vendor_dedicated')}
                                              disabled={loading}
                                              className="min-h-11 w-full rounded-card bg-seve px-4 text-sm font-bold text-brume hover:bg-seve/90 disabled:opacity-50"
                                            >
                                              {loading
                                                ? 'Assignation…'
                                                : `Assigner mon livreur par défaut (${deliveryConfig.defaultAgentName || 'Livreur boutique'})`}
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            onClick={() => createDelivery()}
                                            disabled={loading}
                                            className="min-h-11 w-full rounded-card bg-nuit px-4 text-sm font-bold text-brume disabled:opacity-50"
                                          >
                                            {loading ? 'Création…' : order.vendorMayChooseAgent ? 'Voir les livreurs proches' : 'Confier à un livreur ZandoGo'}
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => createDelivery('vendor_self')}
                                            disabled={loading}
                                            className="min-h-11 w-full rounded-card border border-seve bg-seve/10 px-4 text-sm font-bold text-seve hover:bg-seve/15 disabled:opacity-50"
                                          >
                                            Livrer moi-même (boutique)
                                          </button>
                                        </div>
                                      ) : order.delivery?.agentId ? (
                                        <button
                                          type="button"
                                          onClick={finishAssignment}
                                          disabled={loading}
                                          className="mt-3 min-h-11 w-full rounded-card bg-seve px-4 text-sm font-bold text-brume disabled:opacity-50"
                                        >
                                          Confirmer la remise au livreur
                                        </button>
                                      ) : order.vendorMayChooseAgent ? (
                                        <div className="mt-3 space-y-2">
                                          <div className="flex items-center justify-between gap-2">
                                            <span className="text-xs font-semibold text-nuit">Livreurs proches</span>
                                            <button type="button" onClick={refreshAgents} disabled={loading} className="min-h-10 px-2 text-xs font-semibold text-seve disabled:opacity-50">
                                              Actualiser
                                            </button>
                                          </div>
                                          {agents.length === 0 ? (
                                            <p className="text-xs text-encre/60">Aucun coursier disponible avec une position récente.</p>
                                          ) : (
                                            agents.map((agent) => (
                                              <button
                                                key={agent.id}
                                                type="button"
                                                disabled={loading}
                                                onClick={() => assignAgent(agent.id)}
                                                className="flex min-h-12 w-full items-center justify-between gap-2 rounded-card border border-encre/10 px-3 py-2 text-left hover:border-seve disabled:opacity-50"
                                              >
                                                <span className="min-w-0">
                                                  <span className="block truncate text-xs font-semibold text-nuit">{agent.fullName}</span>
                                                  <span className="block text-[11px] text-encre/55">{agent.vehicleType}</span>
                                                </span>
                                                <span className="inline-flex shrink-0 items-center gap-1 text-xs font-bold text-seve">
                                                  <MapPin className="h-3.5 w-3.5" /> {agent.distanceKm} km à vol d’oiseau
                                                </span>
                                              </button>
                                            ))
                                          )}
                                        </div>
                                      ) : (
                                        <button
                                          type="button"
                                          onClick={retryNearestAssignment}
                                          disabled={loading}
                                          className="mt-3 min-h-11 w-full rounded-card bg-nuit px-4 text-sm font-bold text-brume disabled:opacity-50"
                                        >
                                          {loading ? 'Recherche…' : 'Relancer l’assignation automatique'}
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            }

function VendorSelfDeliveryPanel({
  delivery,
  onUpdated,
}: {
  delivery: NonNullable<VendorOrderRow['delivery']>;
  onUpdated: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [proofType, setProofType] = useState<'OTP_CODE' | 'PHOTO'>('OTP_CODE');
  const [otp, setOtp] = useState('');
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoPreview, setPhotoPreview] = useState('');
  const [photoStats, setPhotoStats] = useState<CompressedImageResult | null>(null);
  const [optimizingPhoto, setOptimizingPhoto] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const hasDropoff =
    typeof delivery.dropoffLat === 'number' &&
    Number.isFinite(delivery.dropoffLat) &&
    typeof delivery.dropoffLng === 'number' &&
    Number.isFinite(delivery.dropoffLng);
  const dropoffRouteUrl = hasDropoff
    ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
        `${delivery.dropoffLat},${delivery.dropoffLng}`,
      )}&travelmode=driving`
    : null;

  async function updateStatus(next: 'PICKED_UP' | 'IN_TRANSIT') {
    setBusy(true);
    setError(null);
    try {
      await api.patch(`/delivery/deliveries/${delivery.id}/status`, { status: next });
      onUpdated();
    } catch (err: any) {
      setError(err?.response?.data?.message || 'Impossible de mettre à jour le statut.');
    } finally {
      setBusy(false);
    }
  }

  async function completeSelfDelivery() {
    setBusy(true);
    setError(null);
    try {
      let fileUrl: string | undefined;
      if (proofType === 'PHOTO') {
        if (!photoFile) {
          setError('Sélectionnez une photo de preuve.');
          setBusy(false);
          return;
        }
        fileUrl = isRealApiMode ? await uploadFile(photoFile, 'DELIVERY_PROOF') : photoPreview;
      } else if (!otp.trim()) {
        setError('Saisissez le code OTP remis par le client.');
        setBusy(false);
        return;
      }
      await api.post(`/delivery/deliveries/${delivery.id}/complete`, {
        proofType,
        otpValue: proofType === 'OTP_CODE' ? otp.trim() : undefined,
        fileUrl,
        lat: delivery.dropoffLat ?? 0,
        lng: delivery.dropoffLng ?? 0,
      });
      setExpanded(false);
      onUpdated();
    } catch (err: any) {
      setError(err?.response?.data?.message || 'Impossible de clôturer la livraison.');
    } finally {
      setBusy(false);
    }
  }

  const statusLabels: Record<string, string> = {
    ASSIGNED: 'À préparer',
    PICKED_UP: 'Pris en charge',
    IN_TRANSIT: 'En route',
    FAILED: 'Échec',
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        className="inline-flex min-h-10 items-center gap-1.5 rounded-card border border-seve bg-seve/10 px-3 py-2 text-xs font-display font-bold text-seve hover:bg-seve/15"
      >
        <Truck className="h-3.5 w-3.5" />
        <span>Auto-livraison · {statusLabels[delivery.status] ?? delivery.status}</span>
      </button>
      {expanded && (
        <div className="mt-2 w-full min-w-[min(20rem,calc(100vw-2rem))] max-w-md rounded-card border border-encre/10 bg-white p-4 text-left shadow-md sm:absolute sm:right-0 sm:z-20 space-y-3">
          <div>
            <h3 className="font-display text-sm font-bold text-nuit">Livraison assurée par la boutique</h3>
            <p className="text-[11px] text-encre/60">
              Suivez les étapes jusqu’à la remise au client avec preuve.
            </p>
          </div>
          {dropoffRouteUrl && (
            <a
              href={dropoffRouteUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-card bg-seve/10 px-3 py-1.5 text-xs font-bold text-seve hover:bg-seve/20"
            >
              <MapPin className="h-3.5 w-3.5" />
              Itinéraire vers le client ↗
            </a>
          )}
          <div className="flex flex-wrap gap-2">
            {delivery.status === 'ASSIGNED' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => updateStatus('PICKED_UP')}
                className="rounded-card bg-nuit px-3 py-1.5 text-xs font-bold text-brume disabled:opacity-50"
              >
                Colis pris en charge
              </button>
            )}
            {delivery.status === 'PICKED_UP' && (
              <button
                type="button"
                disabled={busy}
                onClick={() => updateStatus('IN_TRANSIT')}
                className="rounded-card bg-nuit px-3 py-1.5 text-xs font-bold text-brume disabled:opacity-50"
              >
                En route vers le client
              </button>
            )}
          </div>
          {(delivery.status === 'PICKED_UP' || delivery.status === 'IN_TRANSIT') && (
            <div className="border-t border-encre/10 pt-3 space-y-2">
              <div className="flex gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setProofType('OTP_CODE')}
                  className={`rounded-card px-2.5 py-1 font-semibold border ${
                    proofType === 'OTP_CODE'
                      ? 'border-seve bg-seve/10 text-seve'
                      : 'border-encre/15 text-encre/60'
                  }`}
                >
                  Code OTP client
                </button>
                <button
                  type="button"
                  onClick={() => setProofType('PHOTO')}
                  className={`rounded-card px-2.5 py-1 font-semibold border ${
                    proofType === 'PHOTO'
                      ? 'border-seve bg-seve/10 text-seve'
                      : 'border-encre/15 text-encre/60'
                  }`}
                >
                  Photo de remise
                </button>
              </div>
              {proofType === 'OTP_CODE' ? (
                <input
                  type="text"
                  inputMode="numeric"
                  placeholder="Code OTP à 6 chiffres"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                  className="min-h-10 w-full rounded-card border border-encre/15 px-3 text-sm text-nuit"
                />
              ) : (
                <div className="space-y-2">
                  <input
                    type="file"
                    accept={acceptAttribute('DELIVERY_PROOF')}
                    disabled={optimizingPhoto || busy}
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      const err = validateFile(file, 'DELIVERY_PROOF');
                      if (err) {
                        setError(err);
                        return;
                      }
                      setOptimizingPhoto(true);
                      setError(null);
                      try {
                        const result = await compressImageFileWithStats(file);
                        setPhotoFile(result.file);
                        setPhotoPreview(result.stats.dataUrl);
                        setPhotoStats(result.stats);
                      } catch {
                        setPhotoFile(file);
                        setPhotoStats(null);
                        setError("Impossible d'optimiser cette photo. Essayez une autre image.");
                      } finally {
                        setOptimizingPhoto(false);
                      }
                    }}
                    className="block w-full text-xs text-encre/70"
                  />
                  <p className="text-[11px] text-encre/55">
                    JPEG, PNG ou WebP · max 5 Mo. Optimisation automatique WebP/JPEG avant envoi.
                  </p>
                  {optimizingPhoto && (
                    <p className="text-[11px] font-medium text-seve">Optimisation de la photo en cours…</p>
                  )}
                  {photoPreview && (
                    <div className="flex items-center gap-2.5 rounded-card border border-seve/25 bg-seve/5 p-2">
                      <img
                        src={photoPreview}
                        alt="Aperçu de la preuve de remise"
                        className="h-12 w-12 rounded-lg object-cover border border-encre/10 shrink-0"
                      />
                      <div className="min-w-0 text-[11px]">
                        <p className="font-semibold text-seve">
                          {photoStats?.compressed ? 'Photo optimisée et prête' : 'Photo prête à envoyer'}
                        </p>
                        {photoStats && (
                          <p className="text-encre/70 font-mono text-[10px]">
                            {formatCompressionSummary(photoStats)}
                          </p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
              <button
                type="button"
                disabled={busy || optimizingPhoto}
                onClick={completeSelfDelivery}
                className="min-h-10 w-full rounded-card bg-seve px-4 text-xs font-bold text-white hover:bg-seve/90 disabled:opacity-50"
              >
                {busy ? 'Validation…' : optimizingPhoto ? 'Optimisation…' : 'Confirmer la livraison'}
              </button>
            </div>
          )}
          {error && <p className="text-xs text-wax" role="alert">{error}</p>}
        </div>
      )}
    </div>
  );
}
