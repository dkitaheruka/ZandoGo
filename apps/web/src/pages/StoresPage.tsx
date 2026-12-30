import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { BadgeCheck, MapPin, MessageSquare, Package, Search, Store, Truck } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth-context';

interface PublicStore {
  id: string;
  storeName: string;
  slug: string;
  description?: string | null;
  city?: string | null;
  province?: string | null;
  country?: string | null;
  logoUrl?: string | null;
  isCertified: boolean;
  isTransportAgency: boolean;
  productCount: number;
  transportDestinations: { originCity: string; destinationCity: string }[];
}

export function StoresPage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const agenciesOnly = searchParams.get('agencies') === '1';
  const [stores, setStores] = useState<PublicStore[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [chatBusyId, setChatBusyId] = useState<string | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);

  async function handleDiscussStore(store: PublicStore) {
    if (!user) {
      navigate(`/login?redirect=${encodeURIComponent(window.location.pathname + window.location.search)}`);
      return;
    }
    setChatBusyId(store.id);
    setChatError(null);
    try {
      const { data } = await api.post<{ id: string }>('/chat/conversations', {
        type: 'CUSTOMER_VENDOR',
        storeId: store.id,
        storeName: store.storeName,
        productTitle: store.isTransportAgency
          ? `Transport · ${store.storeName}`
          : `Boutique · ${store.storeName}`,
      });
      navigate('/chat', { state: { conversationId: data.id } });
    } catch {
      setChatError(`Impossible d’ouvrir la conversation avec ${store.storeName}.`);
    } finally {
      setChatBusyId(null);
    }
  }

  useEffect(() => {
    let active = true;
    api.get<PublicStore[]>('/vendors/stores/public')
      .then(({ data }) => { if (active) setStores(Array.isArray(data) ? data : []); })
      .catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const filteredStores = useMemo(() => stores.filter((store) => {
    if (agenciesOnly && !store.isTransportAgency) return false;
    const query = search.trim().toLocaleLowerCase();
    if (!query) return true;
    return [store.storeName, store.city, store.province, store.country]
      .some((value) => value?.toLocaleLowerCase().includes(query));
  }), [agenciesOnly, search, stores]);

  return (
    <section className="mx-auto max-w-7xl px-2.5 py-2 sm:px-5 sm:py-3">
      <div className="flex flex-col gap-2 border-b border-encre/10 pb-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="mb-1 inline-flex items-center gap-1.5 rounded-full bg-seve/10 px-2.5 py-0.5 text-[10px] font-semibold text-seve">
            <Store className="h-3 w-3" /> Boutiques ZandoGo
          </div>
          <h1 className="font-display text-xl sm:text-2xl font-extrabold tracking-tight text-nuit">
            {agenciesOnly ? 'Agences de transport' : 'Découvrir les boutiques'}
          </h1>
          <p className="mt-0.5 max-w-2xl text-xs leading-snug text-encre/65">
            Parcourez les vendeurs actifs, repérez leur ville et découvrez leurs offres.
          </p>
        </div>
        <label className="flex min-h-10 w-full items-center gap-2 rounded-xl border border-encre/15 bg-white px-3 sm:max-w-sm">
          <Search className="h-4 w-4 shrink-0 text-seve" />
          <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Ville ou nom de boutique" aria-label="Rechercher une boutique" className="min-w-0 flex-1 bg-transparent text-xs sm:text-sm outline-none placeholder:text-encre/45" />
        </label>
      </div>

      {error && <div role="alert" className="mt-3 rounded-xl border border-wax/25 bg-wax/10 p-3 text-xs sm:text-sm text-wax">Les boutiques ne sont pas accessibles pour le moment. Réessayez plus tard.</div>}
      {chatError && <div role="alert" className="mt-3 rounded-xl border border-wax/25 bg-wax/10 p-3 text-xs sm:text-sm text-wax">{chatError}</div>}

      {loading ? (
        <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {[1, 2, 3, 4, 5, 6].map((item) => <div key={item} className="h-36 animate-pulse rounded-card bg-encre/5" />)}
        </div>
      ) : filteredStores.length ? (
        <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {filteredStores.map((store) => {
            const location = [store.city, store.province, store.country].filter(Boolean).join(', ');
            return (
              <article key={store.id} className="flex min-w-0 flex-col rounded-card border border-encre/10 bg-white p-3 shadow-xs">
                <div className="flex min-w-0 items-center gap-2.5">
                  {store.logoUrl ? <img src={store.logoUrl} alt="" className="h-11 w-11 shrink-0 rounded-xl object-cover" /> : <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-seve/10 text-seve"><Store className="h-5 w-5" /></div>}
                  <div className="min-w-0 flex-1">
                    <h2 className="truncate font-display text-sm sm:text-base font-bold text-nuit">{store.storeName}</h2>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-encre/55">
                      {store.isCertified && <span className="inline-flex items-center gap-1 text-seve"><BadgeCheck className="h-3.5 w-3.5" />Certifiée</span>}
                      {store.isTransportAgency && <span className="inline-flex items-center gap-1 rounded-full bg-safran/15 px-2 py-0.5 text-nuit"><Truck className="h-3 w-3" />Transport</span>}
                    </div>
                  </div>
                </div>
                {location && <p className="mt-2 flex items-center gap-1.5 text-xs text-encre/65"><MapPin className="h-3.5 w-3.5 shrink-0 text-seve" /><span className="truncate" title={location}>{location}</span></p>}
                {store.description && <p className="mt-1 line-clamp-1 text-xs leading-snug text-encre/65">{store.description}</p>}
                {store.isTransportAgency && store.transportDestinations.length > 0 && <p className="mt-1 line-clamp-1 text-[11px] text-seve">Lignes : {store.transportDestinations.slice(0, 3).map((route) => `${route.originCity}–${route.destinationCity}`).join(' · ')}</p>}
                <div className="mt-auto flex items-center justify-between gap-2 pt-2.5">
                  <span className="inline-flex items-center gap-1 text-xs text-encre/55"><Package className="h-3.5 w-3.5" />{store.productCount} offre{store.productCount === 1 ? '' : 's'}</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={chatBusyId === store.id}
                      onClick={() => void handleDiscussStore(store)}
                      className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-nuit px-2.5 text-xs font-semibold text-safran hover:bg-nuit/90 disabled:opacity-60"
                    >
                      <MessageSquare className="h-3.5 w-3.5" />
                      <span>{chatBusyId === store.id ? '…' : 'Discuter'}</span>
                    </button>
                    <Link to={`/products?storeId=${encodeURIComponent(store.id)}`} className="inline-flex min-h-9 items-center rounded-lg bg-seve px-3 text-xs font-semibold text-white hover:bg-seve/90">Voir les offres</Link>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        !error && <div className="mt-6 rounded-card border border-dashed border-encre/20 bg-white p-8 text-center text-sm text-encre/60">Aucune boutique active ne correspond à votre recherche.</div>
      )}
    </section>
  );
}
