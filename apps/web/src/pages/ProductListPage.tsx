import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Search, Package, Sparkles, Layers, Scale, X } from 'lucide-react';
import { ProductCard } from '../components/ProductCard';
import { api } from '../lib/api';
import { useStore } from '../lib/store-context';
import type { Product } from '../lib/types';

type TypeFilter = 'ALL' | 'PHYSICAL' | 'DIGITAL' | 'SERVICE';
type AudienceFilter = 'ALL' | 'WOMEN' | 'MEN' | 'PRO';
type SortKey = 'RELEVANCE' | 'PRICE_ASC' | 'PRICE_DESC' | 'RATING';

export function ProductListPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const urlQuery = searchParams.get('q') || '';
  const urlType = (searchParams.get('type')?.toUpperCase() || 'ALL') as TypeFilter;
  const urlCategory = searchParams.get('category') || 'ALL';
  const urlAudience = (searchParams.get('audience')?.toUpperCase() || 'ALL') as AudienceFilter;
  const urlFavorites = searchParams.get('favorites') === '1';
  const urlStoreId = searchParams.get('storeId') || '';

  const { wishlistIds, compareProducts, setCompareOpen } = useStore();
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<{ id: string; name: string }[]>([]);
  const [search, setSearch] = useState(urlQuery);
  const [query, setQuery] = useState(urlQuery);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>(
    ['ALL', 'PHYSICAL', 'DIGITAL', 'SERVICE'].includes(urlType) ? urlType : 'ALL',
  );
  const [selectedCategory, setSelectedCategory] = useState<string>(urlCategory);
  const [audienceFilter, setAudienceFilter] = useState<AudienceFilter>(
    ['ALL', 'WOMEN', 'MEN', 'PRO'].includes(urlAudience) ? urlAudience : 'ALL',
  );
  const [selectedCity, setSelectedCity] = useState<string>('ALL');
  const [sortBy, setSortBy] = useState<SortKey>('RELEVANCE');
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(urlFavorites);
  const [transportOnly, setTransportOnly] = useState<boolean>(searchParams.get('transport') === '1');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [maxPriceUsd, setMaxPriceUsd] = useState<number | null>(null);
  const [aiSearching, setAiSearching] = useState(false);
  const [aiSearchBanner, setAiSearchBanner] = useState<{
    explanation: string;
  } | null>(null);
  const [aiSearchError, setAiSearchError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSearch(urlQuery);
    setQuery(urlQuery);
  }, [urlQuery]);

  useEffect(() => {
    if (['ALL', 'PHYSICAL', 'DIGITAL', 'SERVICE'].includes(urlType)) {
      setTypeFilter(urlType);
    }
  }, [urlType]);

  useEffect(() => {
    setSelectedCategory(urlCategory);
  }, [urlCategory]);

  useEffect(() => {
    if (['ALL', 'WOMEN', 'MEN', 'PRO'].includes(urlAudience)) {
      setAudienceFilter(urlAudience);
    }
  }, [urlAudience]);

  useEffect(() => {
    setFavoritesOnly(urlFavorites);
  }, [urlFavorites]);

  useEffect(() => {
    api
      .get<{ id: string; name: string }[]>('/categories')
      .then(({ data }) => setCategories(data || []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api
      .get<Product[]>('/products', { params: { ...(query ? { search: query } : {}), ...(urlStoreId ? { storeId: urlStoreId } : {}) } })
      .then(({ data }) => {
        if (active) setProducts(data || []);
      })
      .catch(() => {
        if (active) setError('Impossible de charger les produits. Vérifiez votre connexion puis réessayez.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [query, retryKey, urlStoreId]);

  function submit(event: FormEvent) {
    event.preventDefault();
    setAiSearchError(null);
    setAiSearchBanner(null);
    const trimmed = search.trim();
    setQuery(trimmed);
    const next = new URLSearchParams(searchParams);
    if (trimmed) next.set('q', trimmed);
    else next.delete('q');
    setSearchParams(next);
  }

  async function handleSmartSearch() {
    const trimmed = search.trim();
    if (trimmed.length < 2) {
      setAiSearchError('Décrivez votre besoin en au moins 2 caractères (ex : "livre pdf à moins de 20$").');
      return;
    }
    setAiSearching(true);
    setAiSearchError(null);
    try {
      const { data } = await api.post<{
        searchQuery: string;
        productType: TypeFilter;
        audience: AudienceFilter;
        maxPriceUsd: number | null;
        transportOnly: boolean;
        categoryId: string;
        explanation: string;
      }>('/assistant/smart-search', {
        query: trimmed,
      });

      setQuery(data.searchQuery || '');
      setTypeFilter(data.productType || 'ALL');
      setAudienceFilter(data.audience || 'ALL');
      setSelectedCategory(data.categoryId || 'ALL');
      setTransportOnly(Boolean(data.transportOnly));
      setMaxPriceUsd(typeof data.maxPriceUsd === 'number' && data.maxPriceUsd > 0 ? data.maxPriceUsd : null);
      setAiSearchBanner({
        explanation: data.explanation,
      });

      const next = new URLSearchParams();
      if (data.searchQuery) next.set('q', data.searchQuery);
      if (data.productType && data.productType !== 'ALL') next.set('type', data.productType);
      if (data.categoryId && data.categoryId !== 'ALL') next.set('category', data.categoryId);
      if (data.audience && data.audience !== 'ALL') next.set('audience', data.audience);
      if (data.transportOnly) next.set('transport', '1');
      if (urlStoreId) next.set('storeId', urlStoreId);
      setSearchParams(next);
    } catch (err: any) {
      setAiSearchError(
        err?.response?.data?.message ||
          "Recherche assistée momentanément indisponible. Essayez une recherche classique ou réessayez plus tard.",
      );
    } finally {
      setAiSearching(false);
    }
  }

  function resetAllFilters() {
    setSearch('');
    setQuery('');
    setTypeFilter('ALL');
    setSelectedCategory('ALL');
    setAudienceFilter('ALL');
    setSelectedCity('ALL');
    setFavoritesOnly(false);
    setTransportOnly(false);
    setFiltersOpen(false);
    setMaxPriceUsd(null);
    setAiSearchBanner(null);
    setAiSearchError(null);
    setSearchParams(new URLSearchParams());
  }

  function handleSelectType(nextType: TypeFilter) {
    setTypeFilter(nextType);
    const next = new URLSearchParams(searchParams);
    if (nextType === 'ALL') next.delete('type');
    else next.set('type', nextType);
    setSearchParams(next);
  }

  function handleSelectCategory(catId: string) {
    setSelectedCategory(catId);
    const next = new URLSearchParams(searchParams);
    if (catId === 'ALL') next.delete('category');
    else next.set('category', catId);
    setSearchParams(next);
  }

  function handleSelectAudience(aud: AudienceFilter) {
    setAudienceFilter(aud);
    const next = new URLSearchParams(searchParams);
    if (aud === 'ALL') next.delete('audience');
    else next.set('audience', aud);
    setSearchParams(next);
  }

  const cities = Array.from(
    new Set(products.map((p) => p.store.city).filter((c): c is string => Boolean(c))),
  );

  const activeFilterCount = [typeFilter !== 'ALL', selectedCategory !== 'ALL', audienceFilter !== 'ALL', selectedCity !== 'ALL', favoritesOnly, transportOnly, maxPriceUsd !== null].filter(Boolean).length;

  const filteredProducts = products
    .filter((p) => {
      if (typeFilter !== 'ALL' && p.productType !== typeFilter) return false;
      if (selectedCategory !== 'ALL' && p.category?.id !== selectedCategory) return false;
      if (audienceFilter !== 'ALL' && p.audience !== audienceFilter) return false;
      if (selectedCity !== 'ALL' && p.store.city !== selectedCity) return false;
      if (favoritesOnly && !wishlistIds.includes(p.id)) return false;
      if (maxPriceUsd !== null && Number(p.basePriceUsd) > maxPriceUsd) return false;
      if (
        transportOnly &&
        !(p.store.isTransportAgency || (p.store.transportDestinations && p.store.transportDestinations.length > 0))
      ) {
        return false;
      }
      return true;
    })
    .slice()
    .sort((a, b) => {
      if (sortBy === 'PRICE_ASC') return Number(a.basePriceUsd) - Number(b.basePriceUsd);
      if (sortBy === 'PRICE_DESC') return Number(b.basePriceUsd) - Number(a.basePriceUsd);
      const adDiff = (b.isSponsored ? 1 : 0) - (a.isSponsored ? 1 : 0);
      if (adDiff !== 0) return adDiff;
      if (sortBy === 'RATING') return (b.rating ?? b.store.rating ?? 0) - (a.rating ?? a.store.rating ?? 0);
      return (b.store.isCertified ? 1 : 0) - (a.store.isCertified ? 1 : 0);
    });

  return (
    <section className="mx-auto max-w-7xl px-2.5 py-2 sm:px-5 sm:py-3">
      <div className="flex flex-wrap items-end justify-between gap-2 border-b border-encre/10 pb-2">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold text-seve uppercase tracking-wider">
            <span className="px-2.5 py-0.5 rounded-full bg-seve/10 border border-seve/25 text-seve flex items-center gap-1.5 font-bold text-[10px]">
              <Layers className="w-3 h-3 text-seve" />
              <span>Place de Marché Universelle ZandoGo</span>
            </span>
          </div>
          <h1 className="mt-1.5 font-display text-2xl md:text-3xl font-extrabold text-nuit tracking-tight">
            Offres & Catalogues RDC
          </h1>
          <p className="mt-1 text-xs text-encre/70 max-w-xl">
            Fournisseurs et commerçants vérifiés basés à Goma (Nord-Kivu) avec expédition vers Bukavu, Butembo, Beni, Sake, Lubumbashi et Kinshasa. Vente au détail dès 1 pièce et en gros avec transport suivi.
          </p>
        </div>

        <form onSubmit={submit} className="flex flex-wrap sm:flex-nowrap w-full max-w-xl gap-2">
          <div className="relative flex-1 min-w-0 basis-full sm:basis-auto">
            <Search className="absolute left-3.5 top-3 w-4 h-4 text-encre/40" />
            <input
              id="product-search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Ex : livre pdf gestion à moins de 20$, transport Goma..."
              className="w-full rounded-card border border-encre/20 bg-white pl-10 pr-4 py-2.5 text-xs text-encre outline-none focus:border-seve focus:ring-1 focus:ring-seve transition shadow-xs"
            />
          </div>
          <button
            type="submit"
            className="rounded-card bg-seve px-4 py-2.5 text-xs font-display font-bold text-brume hover:bg-seve/90 transition shadow-xs shrink-0"
          >
            Rechercher
          </button>
          <button
            type="button"
            disabled={aiSearching}
            onClick={handleSmartSearch}
            title="Interpréter votre phrase en langage naturel et appliquer les filtres automatiquement"
            className="inline-flex items-center gap-1.5 rounded-card bg-nuit px-4 py-2.5 text-xs font-display font-bold text-safran border border-safran/35 hover:bg-nuit/90 transition shadow-xs shrink-0 disabled:opacity-50"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>{aiSearching ? 'Analyse…' : 'Recherche IA'}</span>
          </button>
        </form>
      </div>

      {aiSearchError && (
        <div className="mt-4 rounded-card border border-wax/30 bg-wax/10 px-4 py-2.5 text-xs text-wax flex items-center justify-between gap-3">
          <span>{aiSearchError}</span>
          <button type="button" onClick={() => setAiSearchError(null)} className="text-wax/80 hover:text-wax">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {aiSearchBanner && (
        <div className="mt-4 rounded-card border border-safran/45 bg-nuit text-brume px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3 shadow-xs">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-safran/20 text-safran font-display font-bold">
              <Sparkles className="w-3.5 h-3.5" />
              <span>Recherche IA</span>
            </span>
            <span>{aiSearchBanner.explanation}</span>
            {maxPriceUsd !== null && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-seve/25 text-seve border border-seve/40 font-mono font-bold">
                Budget ≤ ${maxPriceUsd}
              </span>
            )}
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={resetAllFilters}
              className="text-[11px] font-semibold text-safran hover:underline"
            >
              Réinitialiser
            </button>
          </div>
        </div>
      )}

      {/* One compact, expandable catalogue filter bar */}
      <div className="sticky top-[var(--zandogo-header-h,calc(10.9rem+env(safe-area-inset-top)))] z-20 -mx-2.5 mt-2 border-y border-encre/10 bg-brume/95 px-2.5 py-1 shadow-sm backdrop-blur-md sm:top-[var(--zandogo-header-h,calc(9.75rem+env(safe-area-inset-top)))] sm:-mx-5 sm:px-5 lg:static lg:mx-0 lg:rounded-xl lg:border lg:bg-white/95 lg:px-2.5 lg:shadow-xs">
        <div className="flex min-h-10 items-center gap-2">
          <label className="sr-only" htmlFor="catalogue-type-filter">Type d’offre</label>
          <select id="catalogue-type-filter" value={typeFilter} onChange={(event) => handleSelectType(event.target.value as TypeFilter)} className="min-h-10 max-w-[9rem] rounded-lg border border-encre/15 bg-white px-2.5 text-xs font-semibold text-nuit outline-none focus:border-seve">
            <option value="ALL">Tous les types</option>
            <option value="PHYSICAL">Produits ({products.filter((product) => product.productType === 'PHYSICAL').length})</option>
            <option value="DIGITAL">PDF & numériques ({products.filter((product) => product.productType === 'DIGITAL').length})</option>
            <option value="SERVICE">Services ({products.filter((product) => product.productType === 'SERVICE').length})</option>
          </select>
          <button type="button" onClick={() => setFiltersOpen((open) => !open)} aria-expanded={filtersOpen} aria-controls="catalogue-more-filters" className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-lg border border-encre/15 bg-white px-3 text-xs font-semibold text-nuit hover:border-seve">
            <Layers className="h-3.5 w-3.5 text-seve" />
            Filtres{activeFilterCount > 0 ? ' (' + activeFilterCount + ')' : ''}
          </button>
          <span className="ml-auto shrink-0 text-[11px] font-medium text-encre/60" aria-live="polite">
            {filteredProducts.length} résultat{filteredProducts.length > 1 ? 's' : ''}
          </span>
          {activeFilterCount > 0 && <button type="button" onClick={resetAllFilters} className="min-h-10 shrink-0 px-2 text-[11px] font-semibold text-seve hover:underline">Effacer</button>}
        </div>
        {filtersOpen && (
          <div id="catalogue-more-filters" className="mt-1.5 grid grid-cols-1 gap-2 border-t border-encre/10 pt-2 sm:grid-cols-2 lg:grid-cols-4">
            <label className="text-[10px] font-semibold text-encre/60">
              Catégorie
              <select value={selectedCategory} onChange={(event) => handleSelectCategory(event.target.value)} className="mt-1 min-h-10 w-full rounded-lg border border-encre/15 bg-white px-2.5 text-xs text-nuit outline-none focus:border-seve">
                <option value="ALL">Toutes les catégories</option>
                {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
              </select>
            </label>
            <label className="text-[10px] font-semibold text-encre/60">
              Ville de la boutique
              <select value={selectedCity} onChange={(event) => setSelectedCity(event.target.value)} className="mt-1 min-h-10 w-full rounded-lg border border-encre/15 bg-white px-2.5 text-xs text-nuit outline-none focus:border-seve">
                <option value="ALL">Toutes les villes</option>
                {cities.map((city) => <option key={city} value={city}>{city}</option>)}
              </select>
            </label>
            <label className="text-[10px] font-semibold text-encre/60">
              Segment
              <select value={audienceFilter} onChange={(event) => handleSelectAudience(event.target.value as AudienceFilter)} className="mt-1 min-h-10 w-full rounded-lg border border-encre/15 bg-white px-2.5 text-xs text-nuit outline-none focus:border-seve">
                <option value="ALL">Tous les segments</option>
                <option value="WOMEN">Mode & habits femme</option>
                <option value="MEN">Mode & habits homme</option>
                <option value="PRO">Services, livres & entreprises</option>
              </select>
            </label>
            <label className="text-[10px] font-semibold text-encre/60">
              Trier par
              <select value={sortBy} onChange={(event) => setSortBy(event.target.value as SortKey)} className="mt-1 min-h-10 w-full rounded-lg border border-encre/15 bg-white px-2.5 text-xs text-nuit outline-none focus:border-seve">
                <option value="RELEVANCE">Pertinence</option>
                <option value="PRICE_ASC">Prix croissant</option>
                <option value="PRICE_DESC">Prix décroissant</option>
                <option value="RATING">Mieux notés</option>
              </select>
            </label>
            <label className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border border-encre/10 bg-white px-3 text-xs font-medium text-encre/80">
              <input type="checkbox" checked={favoritesOnly} onChange={(event) => setFavoritesOnly(event.target.checked)} className="h-4 w-4 accent-[#176B4D]" />
              Favoris uniquement ({wishlistIds.length})
            </label>
            <label className="flex min-h-10 cursor-pointer items-center gap-2 rounded-lg border border-encre/10 bg-white px-3 text-xs font-medium text-encre/80">
              <input type="checkbox" checked={transportOnly} onChange={(event) => setTransportOnly(event.target.checked)} className="h-4 w-4 accent-[#176B4D]" />
              Agences de transport
            </label>
          </div>
        )}
      </div>

      {error && (
        <div className="mt-8 rounded-card border border-wax/30 bg-wax/10 p-4 text-xs text-wax flex items-center justify-between">
          <span>{error}</span>
          <button className="underline font-semibold" onClick={() => setRetryKey((value) => value + 1)}>
            Réessayer
          </button>
        </div>
      )}

      {loading ? (
        <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-2.5 lg:grid-cols-4 xl:grid-cols-5">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((k) => (
            <div key={k} className="h-56 rounded-card bg-encre/5 animate-pulse" />
          ))}
        </div>
      ) : filteredProducts.length > 0 ? (
        <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-2.5 lg:grid-cols-4 xl:grid-cols-5">
          {filteredProducts.map((product) => (
            <ProductCard key={product.id} product={product} />
          ))}
        </div>
      ) : (
        !error && (
          <div className="py-12 text-center rounded-card border border-dashed border-encre/20 bg-white p-6 mt-5">
            <Package className="w-12 h-12 text-encre/30 mx-auto mb-3" />
            <h3 className="text-base font-display font-semibold text-nuit">Aucune offre trouvée</h3>
            <p className="mt-1 text-xs text-encre/60">Modifiez vos critères de recherche ou réinitialisez les filtres.</p>
            <button
              onClick={resetAllFilters}
              className="mt-4 px-5 py-2.5 rounded-card bg-seve text-brume font-display font-medium text-xs hover:bg-seve/90 transition"
            >
              Afficher tout le catalogue
            </button>
          </div>
        )
      )}

      {/* Floating Compare Bar */}
      {compareProducts.length > 0 && (
        <div className="fixed bottom-[calc(4.9rem+env(safe-area-inset-bottom))] left-3 right-16 z-30 flex flex-wrap items-center justify-between gap-2 rounded-card border border-white/15 bg-nuit px-3 py-2 text-xs text-brume shadow-2xl sm:left-1/2 sm:right-auto sm:max-w-[calc(100vw-8rem)] sm:-translate-x-1/2 sm:flex-nowrap sm:justify-center sm:gap-4 sm:px-5 sm:py-3 lg:bottom-5">
          <div className="flex items-center gap-2">
            <Scale className="w-4 h-4 text-safran" />
            <span className="font-display font-semibold">
              {compareProducts.length} offre{compareProducts.length > 1 ? 's' : ''} sélectionnée{compareProducts.length > 1 ? 's' : ''}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setCompareOpen(true)}
            className="px-3.5 py-1.5 rounded-lg bg-safran text-nuit font-display font-bold hover:bg-safran/90 transition"
          >
            Comparer maintenant
          </button>
        </div>
      )}
    </section>
  );
}
