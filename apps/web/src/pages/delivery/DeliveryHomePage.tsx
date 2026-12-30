import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth-context';
import { DeliveryCard } from '../../components/DeliveryCard';
import {
  flushDeliveryProofQueue,
  listQueuedDeliveryProofs,
} from '../../lib/offline-delivery-queue';
import type { AgentProfile, DeliveryAgentWallet, DeliveryJob } from '../../lib/types';

const POLL_INTERVAL_MS = 15_000;
const LOCATION_INTERVAL_MS = 20_000;
const ACTIVE = ['ASSIGNED', 'PICKED_UP', 'IN_TRANSIT'];

export function DeliveryHomePage() {
  const { user, refreshUser } = useAuth();
  const isAgent = user?.roles.some((r) => r.role === 'DELIVERY_AGENT') ?? false;

  // undefined = chargement, null = aucune candidature
  const [profile, setProfile] = useState<AgentProfile | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadProfile = useCallback(async () => {
    try {
      const { data } = await api.get<AgentProfile>('/delivery/agents/me');
      setProfile(data);
      setLoadError(null);
    } catch (err: any) {
      if (err?.response?.status === 404) setProfile(null);
      else setLoadError('Impossible de charger votre profil livreur.');
    }
  }, []);

  useEffect(() => {
    // Le rôle DELIVERY_AGENT est attribué à l'approbation : on relit
    // l'utilisateur pour que la page reflète une approbation récente.
    void refreshUser();
    void loadProfile();
  }, []);

  if (loadError) return <div className="mx-auto max-w-2xl px-3 py-8 text-wax sm:px-6 sm:py-20">{loadError}</div>;
  if (profile === undefined) return <div className="mx-auto max-w-2xl px-3 py-8 text-encre/50 sm:px-6 sm:py-20">Chargement…</div>;

  if (profile === null) return <ApplyForm onApplied={loadProfile} />;

  if (!isAgent) {
    return (
      <div className="mx-auto max-w-xl px-3 py-6 sm:px-6 sm:py-14">
        <h1 className="font-display text-3xl font-semibold">Candidature en cours d'examen</h1>
        <p className="mt-3 text-encre/70">
          Un administrateur doit valider votre pièce avant que vous puissiez recevoir des courses. Vous manipulerez
          de l'argent pour le compte de tiers, ce contrôle est donc obligatoire.
        </p>
        <Link
          to="/kyc"
          className="mt-6 inline-block bg-nuit text-brume font-medium px-6 py-2.5 hover:bg-nuit/90 transition-colors"
        >
          Envoyer ou suivre mon permis / ma pièce
        </Link>
      </div>
    );
  }

  return <Dashboard profile={profile} onProfileChanged={loadProfile} />;
}

function ApplyForm({ onApplied }: { onApplied: () => void }) {
  const [vehicleType, setVehicleType] = useState('moto');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post('/delivery/agents/apply', { vehicleType });
      onApplied();
    } catch (err: any) {
      setError(err?.response?.data?.message ?? 'Impossible d\'envoyer la candidature.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md px-3 py-6 sm:px-6 sm:py-14">
      <h1 className="font-display text-3xl font-semibold">Devenir livreur</h1>
      <p className="mt-2 text-encre/60">
        Recevez des courses près de vous et suivez vos gains. Votre candidature sera validée après
        vérification de votre pièce.
      </p>

      <form onSubmit={handleSubmit} className="mt-8 space-y-5">
        <div>
          <label className="block text-sm font-medium mb-1.5" htmlFor="vehicle">
            Votre moyen de transport
          </label>
          <select
            id="vehicle"
            value={vehicleType}
            onChange={(e) => setVehicleType(e.target.value)}
            className="w-full border border-encre/20 px-4 py-2.5"
          >
            <option value="moto">Moto</option>
            <option value="velo">Vélo</option>
            <option value="voiture">Voiture</option>
            <option value="tricycle">Tricycle</option>
          </select>
        </div>

        {error && <p className="text-sm text-wax">{error}</p>}

        <button
          type="submit"
          disabled={busy}
          className="w-full bg-nuit text-brume font-medium py-3 hover:bg-nuit/90 transition-colors disabled:opacity-60"
        >
          {busy ? 'Envoi…' : 'Envoyer ma candidature'}
        </button>
      </form>
    </div>
  );
}

function Dashboard({ profile, onProfileChanged }: { profile: AgentProfile; onProfileChanged: () => void }) {
  const [jobs, setJobs] = useState<DeliveryJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [toggling, setToggling] = useState(false);
  const [geoError, setGeoError] = useState<string | null>(null);
  const [wallet, setWallet] = useState<DeliveryAgentWallet | null>(null);
  const [walletPage, setWalletPage] = useState(1);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [offlinePendingCount, setOfflinePendingCount] = useState(() => listQueuedDeliveryProofs().length);
  const [syncBanner, setSyncBanner] = useState<string | null>(null);

  const loadJobs = useCallback(() => {
    api
      .get<DeliveryJob[]>('/delivery/deliveries/mine')
      .then(({ data }) => setJobs(data))
      .finally(() => setLoading(false));
  }, []);

  const loadWallet = useCallback(() => {
    api
      .get<DeliveryAgentWallet>(`/wallets/agent/mine?page=${walletPage}`)
      .then(({ data }) => {
        setWallet(data);
        setWalletError(null);
      })
      .catch(() => setWalletError('Impossible de charger l’historique de votre portefeuille.'))
  }, [walletPage]);

  function refreshAll() {
    loadJobs();
    loadWallet();
    onProfileChanged();
  }

  // Aucune notification en direct n'est encore envoyée au livreur : une course
  // qui lui est assignée apparaît donc via ce rafraîchissement périodique.
  useEffect(() => {
    loadJobs();
    loadWallet();
    const runFlush = () => {
      void flushDeliveryProofQueue().then(({ synced, remaining }) => {
        setOfflinePendingCount(remaining);
        if (synced > 0) {
          setSyncBanner(`${synced} preuve${synced > 1 ? 's' : ''} hors-ligne synchronisée${synced > 1 ? 's' : ''}.`);
          loadJobs();
          loadWallet();
        }
      });
    };
    runFlush();
    window.addEventListener('online', runFlush);
    const timer = window.setInterval(() => {
      loadJobs();
      loadWallet();
      onProfileChanged();
    }, POLL_INTERVAL_MS);
    return () => {
      window.removeEventListener('online', runFlush);
      window.clearInterval(timer);
    };
  }, [loadJobs, loadWallet, onProfileChanged]);

  // Un livreur disponible doit être localisable, sinon l'assignation
  // automatique ne peut jamais le choisir (elle ne retient que les positions connues).
  useEffect(() => {
    if (profile.status !== 'AVAILABLE') return;

    let lastSent = 0;
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        setGeoError(null);
        const now = Date.now();
        if (now - lastSent < LOCATION_INTERVAL_MS) return;
        lastSent = now;
        api
          .patch('/delivery/agents/me/location', { lat: pos.coords.latitude, lng: pos.coords.longitude })
          .catch(() => {});
      },
      () => setGeoError('Activez la géolocalisation : sans position, aucune course ne peut vous être proposée.'),
      { enableHighAccuracy: true },
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, [profile.status]);

  async function toggleAvailability() {
    setToggling(true);
    try {
      await api.patch('/delivery/agents/me/availability', {
        status: profile.status === 'AVAILABLE' ? 'OFFLINE' : 'AVAILABLE',
      });
      onProfileChanged();
    } finally {
      setToggling(false);
    }
  }

  const activeJobs = jobs.filter((j) => ACTIVE.includes(j.status));
  const pastJobs = jobs.filter((j) => !ACTIVE.includes(j.status));

  return (
    <div className="mx-auto max-w-3xl px-3 py-5 sm:px-6 sm:py-10">
      <div className="flex items-center justify-between gap-6 rounded-card border border-encre/10 bg-white p-5 shadow-xs">
        <div>
          <p className="text-sm text-encre/50">Votre statut</p>
          <p className="font-display text-xl font-semibold text-nuit">
            {profile.status === 'AVAILABLE' && 'Disponible'}
            {profile.status === 'BUSY' && 'En course'}
            {profile.status === 'OFFLINE' && 'Hors ligne'}
          </p>
        </div>
        <button
          onClick={toggleAvailability}
          disabled={toggling || profile.status === 'BUSY'}
          className={`text-sm font-display font-medium px-5 py-2.5 rounded-card transition-colors disabled:opacity-50 ${
            profile.status === 'AVAILABLE' ? 'border border-encre/30 hover:bg-encre/5 text-nuit' : 'bg-seve text-brume hover:bg-seve/90'
          }`}
        >
          {profile.status === 'AVAILABLE' ? 'Passer hors ligne' : 'Me rendre disponible'}
        </button>
      </div>

      {geoError && <p className="mt-3 text-sm text-wax">{geoError}</p>}
      {(offlinePendingCount > 0 || syncBanner) && (
        <div className="mt-3 rounded-card border border-safran/40 bg-safran/15 px-3.5 py-2 text-xs text-nuit">
          {syncBanner || `${offlinePendingCount} preuve(s) de livraison en attente de réseau — envoi automatique dès reconnexion.`}
        </div>
      )}

      <section className="mt-6 rounded-card border border-encre/10 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="text-sm text-encre/55">Solde disponible</p>
            <p className="mt-1 font-display text-2xl font-bold text-seve">
              ${Number(wallet?.availableBalance ?? 0).toFixed(2)} {wallet?.currency ?? 'USD'}
            </p>
          </div>
          <p className="text-xs text-encre/55">Les frais convenus sont crédités après confirmation de livraison.</p>
        </div>
        <h2 className="mt-5 border-t border-encre/10 pt-4 font-display text-lg font-semibold">Historique des transactions</h2>
        {walletError ? (
          <p className="mt-3 text-sm text-wax" role="alert">{walletError}</p>
        ) : wallet?.transactions.length ? (
          <div className="mt-3 divide-y divide-encre/10">
            {wallet.transactions.map((transaction) => (
              <div key={transaction.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
                <div>
                  <p className="font-medium text-nuit">
                    {transaction.referenceType === 'DELIVERY_FEE' ? 'Gain de livraison' : transaction.referenceType}
                  </p>
                  <p className="text-xs text-encre/55">
                    {new Date(transaction.createdAt).toLocaleString('fr-FR')} · {transaction.status}
                  </p>
                </div>
                <span className={`font-display font-bold tabular-nums ${transaction.type === 'CREDIT' ? 'text-seve' : 'text-wax'}`}>
                  {transaction.type === 'CREDIT' ? '+' : '−'}${Number(transaction.amount).toFixed(2)}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="mt-3 text-sm text-encre/55">Aucune transaction pour le moment.</p>
        )}
        {wallet && (wallet.page > 1 || wallet.hasMore) && (
          <div className="mt-3 flex items-center justify-between border-t border-encre/10 pt-3">
            <button
              type="button"
              onClick={() => setWalletPage((page) => Math.max(1, page - 1))}
              disabled={wallet.page <= 1}
              className="min-h-10 rounded-card border border-encre/15 px-3 text-sm disabled:opacity-40"
            >
              Précédent
            </button>
            <span className="text-xs text-encre/55">Page {wallet.page}</span>
            <button
              type="button"
              onClick={() => setWalletPage((page) => page + 1)}
              disabled={!wallet.hasMore}
              className="min-h-10 rounded-card border border-encre/15 px-3 text-sm disabled:opacity-40"
            >
              Suivant
            </button>
          </div>
        )}
      </section>

      <h2 className="mt-10 font-display text-2xl font-semibold">Courses en cours</h2>
      {loading ? (
        <p className="mt-4 text-encre/50">Chargement…</p>
      ) : activeJobs.length === 0 ? (
        <p className="mt-4 text-encre/50">
          {profile.status === 'AVAILABLE'
            ? "Aucune course pour l'instant. La prochaine assignée apparaîtra ici."
            : 'Passez en disponible pour recevoir des courses.'}
        </p>
      ) : (
        <div className="mt-4 space-y-4">
          {activeJobs.map((job) => (
            <DeliveryCard key={job.id} job={job} onChanged={refreshAll} />
          ))}
        </div>
      )}

      {pastJobs.length > 0 && (
        <>
          <h2 className="mt-12 font-display text-2xl font-semibold">Historique</h2>
          <div className="mt-4 space-y-4">
            {pastJobs.map((job) => (
              <DeliveryCard key={job.id} job={job} onChanged={refreshAll} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
