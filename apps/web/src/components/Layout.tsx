import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ShoppingCart,
  MessageSquare,
  Package,
  Store,
  Search,
  ShieldCheck,
  Globe,
  LogOut,
  Layers,
  Sparkles,
  FileText,
  Truck,
  User,
  Heart,
  ChevronDown,
  Bike,
  Scale,
  Home,
  CircleUserRound,
  LifeBuoy,
} from 'lucide-react';
import { useAuth } from '../lib/auth-context';
import { useStore } from '../lib/store-context';
import { NotificationsBell } from './NotificationsBell';
import { CartDrawer } from './CartDrawer';
import { CompareDrawer } from './CompareDrawer';
import { PaymentOperatorStrip } from './PaymentOperatorLogos';
import { PWAInstallButton } from './PWAInstallButton';
import { translateInterface } from '../lib/interface-translation';
import { LANGUAGE_SUGGESTIONS } from '../lib/language-suggestions';

export function Layout({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { user, logout } = useAuth();
  const {
    currency,
    setCurrency,
    exchangeRate,
    cartCount,
    openCart,
    isCartOpen,
    wishlistIds,
    compareProducts,
    setCompareOpen,
  } = useStore();
  const navigate = useNavigate();
  const [searchQuery, setSearchQuery] = useState('');
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [interfaceLanguage, setInterfaceLanguage] = useState(() => {
    try { return localStorage.getItem('zandogo_interface_language') || 'français'; } catch { return 'français'; }
  });
  const [interfaceLanguageDraft, setInterfaceLanguageDraft] = useState(interfaceLanguage);
  const [translationUnavailable, setTranslationUnavailable] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const stickyChromeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTranslationUnavailable(false);
    return translateInterface(interfaceLanguage, () => setTranslationUnavailable(true));
  }, [interfaceLanguage, location.pathname]);

  useEffect(() => {
    const normalizedLanguage = interfaceLanguage.trim().toLowerCase();
    const languageTags: Record<string, string> = {
      français: 'fr', francais: 'fr', french: 'fr', english: 'en', anglais: 'en', kiswahili: 'sw', swahili: 'sw',
      lingala: 'ln', kinyarwanda: 'rw', kirundi: 'rn', spanish: 'es', español: 'es', espanol: 'es', portuguese: 'pt',
      português: 'pt', portugues: 'pt', german: 'de', deutsch: 'de', italian: 'it', italiano: 'it', arabic: 'ar',
      'العربية': 'ar', chinese: 'zh', '中文': 'zh', hindi: 'hi', 'हिन्दी': 'hi', japanese: 'ja', '日本語': 'ja',
      korean: 'ko', '한국어': 'ko', russian: 'ru', 'русский': 'ru', urdu: 'ur', 'اردو': 'ur', persian: 'fa',
      'فارسی': 'fa', hebrew: 'he', 'עברית': 'he', dutch: 'nl', nederlands: 'nl', turkish: 'tr', türkçe: 'tr',
    };
    const rtl = /^(arabic|العربية|فارسی|persian|urdu|اردو|hebrew|עברית|pashto|پښتو|dari|kurdish)/i.test(normalizedLanguage);
    document.documentElement.dir = rtl ? 'rtl' : 'ltr';
    document.documentElement.lang = languageTags[normalizedLanguage] || (/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(normalizedLanguage) ? normalizedLanguage : 'und');
  }, [interfaceLanguage]);

  function changeInterfaceLanguage(value: string) {
    const next = value.trim().slice(0, 80) || 'français';
    setTranslationUnavailable(false);
    setInterfaceLanguage(next);
    setInterfaceLanguageDraft(next);
    try { localStorage.setItem('zandogo_interface_language', next); } catch { /* Browser storage may be unavailable. */ }
  }

  const isConsoleRoute = location.pathname.startsWith('/admin') || location.pathname.startsWith('/vendor');
  const isChatRoute = location.pathname.startsWith('/chat');

  // Keyboard shortcut Cmd/Ctrl+K to focus search
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Close account menu when clicking outside
  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (accountMenuRef.current && !accountMenuRef.current.contains(e.target as Node)) {
        setAccountMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, []);

  // Keep sticky filter bars aligned directly beneath the fixed top chrome (utility bar + header)
  useEffect(() => {
    if (isConsoleRoute) return;
    const el = stickyChromeRef.current;
    if (!el) return;
    const syncHeight = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      if (h > 0) {
        document.documentElement.style.setProperty('--zandogo-header-h', `${h}px`);
      }
    };
    syncHeight();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncHeight) : null;
    ro?.observe(el);
    window.addEventListener('resize', syncHeight);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', syncHeight);
    };
  }, [isConsoleRoute, user, location.pathname]);

  if (isConsoleRoute) {
    return <>{children}</>;
  }

  async function handleLogout() {
    setAccountMenuOpen(false);
    await logout();
    navigate('/');
  }

  function handleSearchSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (searchQuery.trim()) {
      navigate(`/?q=${encodeURIComponent(searchQuery.trim())}`);
    } else {
      navigate('/');
    }
  }

  const isAdmin = Boolean(user?.roles?.some((r) => r.role === 'ADMIN' || r.role === 'SUPER_ADMIN'));
  const isVendor = Boolean(user?.roles?.some((r) => r.role === 'VENDOR_OWNER' || r.role === 'VENDOR_STAFF'));
  const isDeliveryAgent = Boolean(user?.roles?.some((r) => r.role === 'DELIVERY_AGENT'));
  const accountHref = isAdmin ? '/admin' : isVendor ? '/vendor' : isDeliveryAgent ? '/delivery' : user ? '/profile' : '/login';
  const accountLabel = isAdmin ? 'Admin' : isVendor ? 'Vendeur' : isDeliveryAgent ? 'Livreur' : 'Compte';
  const AccountIcon = isAdmin ? ShieldCheck : isVendor ? Store : isDeliveryAgent ? Bike : CircleUserRound;
  const isAccountTabActive =
    accountHref === '/profile'
      ? location.pathname.startsWith('/profile')
      : location.pathname === accountHref || location.pathname.startsWith(`${accountHref}/`);

  const searchParams = new URLSearchParams(location.search);
  const currentType = searchParams.get('type');
  const isAgenciesView = location.pathname === '/stores' && searchParams.get('agencies') === '1';
  const navActive = {
    catalog:
      location.pathname === '/' ||
      (location.pathname === '/products' && currentType !== 'DIGITAL' && currentType !== 'SERVICE') ||
      location.pathname.startsWith('/products/'),
    stores: location.pathname === '/stores' && !isAgenciesView,
    agencies: isAgenciesView,
    digital: location.pathname === '/products' && currentType === 'DIGITAL',
    service: location.pathname === '/products' && currentType === 'SERVICE',
    vendor: location.pathname.startsWith('/vendor'),
    support: location.pathname === '/support',
  };
  const mobilePillClass = (active: boolean) =>
    `inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 font-semibold transition-colors ${
      active ? 'bg-seve text-white shadow-xs' : 'bg-brume text-nuit hover:bg-seve/10'
    }`;
  const desktopNavClass = (active: boolean) =>
    `whitespace-nowrap flex items-center gap-1.5 transition-colors ${
      active ? 'font-bold text-seve' : 'text-encre/70 hover:text-seve'
    }`;

  return (
    <div
      className={`flex flex-col overflow-x-clip bg-brume text-encre antialiased font-sans ${
        isChatRoute ? 'h-dvh overflow-hidden' : 'min-h-screen'
      }`}
    >
      {/* Sticky Top Chrome: Utility Bar (Langue + Taux USD-CDF) + Main Header */}
      <div ref={stickyChromeRef} className={`${isChatRoute ? 'shrink-0' : 'sticky top-0'} z-30 shadow-xs`}>
        {/* Top Utility Bar — always visible & fixed on mobile, tablet and desktop */}
        <div className="bg-nuit text-brume/90 text-[11px] font-sans border-b border-white/10 pt-[env(safe-area-inset-top)]">
          <div className="mx-auto max-w-7xl px-2.5 sm:px-6 h-8 flex items-center justify-between gap-2 sm:gap-3">
            <div className="hidden sm:flex items-center gap-4 min-w-0">
              <span className="inline-flex items-center gap-1.5 text-safran font-semibold truncate">
                <ShieldCheck className="w-3.5 h-3.5 text-safran shrink-0" />
                <span>Protection Acheteur ZandoGo : Séquestre 100% Garanti</span>
              </span>
              <span className="hidden lg:inline text-white/20">|</span>
              <span className="hidden lg:inline-flex items-center gap-1 text-brume/75 truncate">
                <Globe className="w-3 h-3 text-seve shrink-0" />
                <span>Siège Goma (Nord-Kivu) · Vente & livraison dans toute la RDC et ses environs</span>
              </span>
            </div>

            <div className="flex w-full sm:w-auto items-center justify-between sm:justify-end gap-1.5 sm:gap-3 text-brume/80 min-w-0">
              <span className="font-mono text-[10px] sm:text-[11px] text-safran tabular-nums shrink-0 whitespace-nowrap">
                <span className="sm:hidden">1$ = {exchangeRate.toLocaleString('fr-FR')} FC</span>
                <span className="hidden sm:inline">1 USD = {exchangeRate.toLocaleString('fr-FR')} CDF</span>
              </span>

              <div className="flex items-center gap-1.5 sm:gap-3 shrink-0">
                <label
                  className="flex items-center gap-1 rounded-md bg-white/10 sm:bg-transparent border border-white/15 sm:border-0 px-1.5 py-0.5 sm:p-0 text-brume/85 sm:text-brume/75"
                  title="Langue de toute la plateforme"
                >
                  <Globe className="h-3 w-3 sm:h-3.5 sm:w-3.5 text-seve shrink-0" aria-hidden="true" />
                  <input
                    list="zandogo-interface-languages"
                    value={interfaceLanguageDraft}
                    onChange={(event) => setInterfaceLanguageDraft(event.target.value)}
                    onBlur={() => changeInterfaceLanguage(interfaceLanguageDraft)}
                    onKeyDown={(event) => { if (event.key === 'Enter') changeInterfaceLanguage(interfaceLanguageDraft); }}
                    aria-label="Langue de l’interface"
                    placeholder="Langue"
                    className="w-[4.75rem] sm:w-28 bg-transparent text-[10px] text-brume outline-none placeholder:text-brume/50"
                  />
                  <datalist id="zandogo-interface-languages">
                    {LANGUAGE_SUGGESTIONS.map((language) => <option key={language} value={language} />)}
                  </datalist>
                </label>

                {/* Live Currency Toggle */}
                <div className="inline-flex items-center rounded-md bg-white/10 p-0.5 border border-white/15 shrink-0" role="group" aria-label="Devise d'affichage">
                  <button
                    type="button"
                    onClick={() => setCurrency('USD')}
                    aria-pressed={currency === 'USD'}
                    className={`px-1.5 sm:px-2 py-0.5 rounded text-[10px] font-display font-bold transition ${
                      currency === 'USD' ? 'bg-safran text-nuit' : 'text-brume/75 hover:text-brume'
                    }`}
                  >
                    <span className="sm:hidden">USD</span>
                    <span className="hidden sm:inline">USD $</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCurrency('CDF')}
                    aria-pressed={currency === 'CDF'}
                    className={`px-1.5 sm:px-2 py-0.5 rounded text-[10px] font-display font-bold transition ${
                      currency === 'CDF' ? 'bg-safran text-nuit' : 'text-brume/75 hover:text-brume'
                    }`}
                  >
                    CDF
                  </button>
                </div>

                {isAdmin && (
                  <Link to="/admin" className="hidden md:inline text-safran hover:underline font-semibold font-display">
                    Admin ↗
                  </Link>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Main Header Bar */}
        <header className="border-b border-encre/10 bg-white/95 backdrop-blur-md">
          <div className="mx-auto max-w-7xl px-3 sm:px-6 h-14 lg:h-15 flex items-center justify-between gap-2 sm:gap-3 lg:gap-4">
          {/* Logo */}
          <Link to="/" className="flex items-center gap-2 sm:gap-2.5 shrink-0 group min-w-0">
            <div className="h-8 w-8 sm:h-9 sm:w-9 rounded-card bg-nuit text-safran font-bold flex items-center justify-center font-display text-base sm:text-lg shadow-xs group-hover:scale-105 transition-transform shrink-0">
              ZG
            </div>
            <div className="min-w-0">
              <span className="text-lg sm:text-2xl font-display font-extrabold tracking-tight text-nuit">
                Zando<span className="text-seve">Go</span>
              </span>
              <span className="block text-[9px] font-display font-semibold uppercase tracking-wider text-encre/50 -mt-1 truncate">
                RDC & Environs
              </span>
            </div>
          </Link>

          {/* Global Search Bar */}
          <form
            onSubmit={handleSearchSubmit}
            className="hidden sm:flex flex-1 max-w-xl items-center rounded-card border border-encre/20 bg-white overflow-hidden shadow-xs focus-within:border-seve focus-within:ring-1 focus-within:ring-seve transition"
          >
            <div className="px-3.5 py-2 text-xs font-semibold text-encre/70 bg-brume/70 border-r border-encre/10 shrink-0 hidden lg:block">
              Toute la RDC
            </div>
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Rechercher partout en RDC : wax, café du Kivu, smartphone, guide PDF… (Ctrl+K)"
              className="w-full px-3.5 py-2 text-xs text-encre placeholder-encre/40 outline-none bg-transparent"
            />
            <button
              type="submit"
              className="bg-seve hover:bg-seve/90 text-brume px-4 py-2 text-xs font-bold transition flex items-center justify-center shrink-0"
              title="Lancer la recherche"
            >
              <Search className="w-4 h-4" />
            </button>
          </form>

          {/* Navigation Icons */}
          <div className="flex items-center gap-1 sm:gap-1.5 md:gap-2.5 shrink-0">
            <PWAInstallButton variant="header" compact />

            <Link
              to={isVendor ? '/vendor' : '/vendor/new'}
              className="hidden lg:inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-card border border-encre/15 hover:border-seve text-xs font-semibold text-encre hover:text-seve bg-brume/50 transition"
            >
              <Store className="w-4 h-4 text-seve" />
              <span>{isVendor ? 'Espace Vendeur' : 'Vendre sur ZandoGo'}</span>
            </Link>

            {compareProducts.length > 0 && (
              <button
                type="button"
                onClick={() => setCompareOpen(true)}
                className="hidden lg:inline-flex p-2 rounded-xl text-encre/70 hover:text-nuit hover:bg-encre/5 transition relative"
                title="Comparer les produits sélectionnés"
              >
                <Scale className="w-5 h-5" />
                <span className="absolute -top-0.5 -right-0.5 bg-safran text-nuit font-bold font-display text-[10px] rounded-full h-4 min-w-4 px-1 flex items-center justify-center">
                  {compareProducts.length}
                </span>
              </button>
            )}

            <Link
              to="/chat"
              className="hidden lg:inline-flex p-2 rounded-xl text-encre/70 hover:text-encre hover:bg-encre/5 transition relative"
              title="Messagerie & Négociations"
              aria-label="Messagerie"
            >
              <MessageSquare className="w-5 h-5" />
            </Link>

            <Link
              to="/orders"
              className="hidden lg:inline-flex p-2 rounded-xl text-encre/70 hover:text-encre hover:bg-encre/5 transition relative"
              title="Mes Commandes"
              aria-label="Commandes"
            >
              <Package className="w-5 h-5" />
            </Link>

            {/* Quick Cart Drawer Trigger */}
            <button
              type="button"
              onClick={openCart}
              className="hidden lg:inline-flex p-2 rounded-xl text-encre/70 hover:text-encre hover:bg-encre/5 transition relative"
              title="Ouvrir le panier rapide"
              aria-label="Panier"
            >
              <ShoppingCart className="w-5 h-5" />
              {cartCount > 0 && (
                <span className="absolute -top-0.5 -right-0.5 bg-wax text-brume font-bold font-display text-[10px] rounded-full h-4 min-w-4 px-1 flex items-center justify-center shadow-xs tabular-nums">
                  {cartCount}
                </span>
              )}
            </button>

            <div className="hidden lg:block h-5 w-px bg-encre/10 mx-1" />

            {/* Notifications right next to the profile/account icon on mobile, tablet & desktop */}
            {user && <span className="inline-flex"><NotificationsBell /></span>}

            {/* User Account Dropdown */}
            {user ? (
              <div className="relative" ref={accountMenuRef}>
                <button
                  type="button"
                  onClick={() => setAccountMenuOpen((v) => !v)}
                  className="flex items-center gap-1.5 sm:gap-2 p-1 sm:pr-2 rounded-full hover:bg-encre/5 transition"
                >
                  <div className="h-8 w-8 rounded-full bg-nuit text-safran font-display font-bold text-xs flex items-center justify-center shrink-0 border border-white/10">
                    {(user.fullName || 'U')[0]}
                  </div>
                  <ChevronDown className="w-3.5 h-3.5 text-encre/50 hidden sm:block" />
                </button>

                {accountMenuOpen && (
                  <div className="absolute right-0 mt-2 w-64 rounded-card bg-white border border-encre/10 shadow-xl py-2 z-40 text-xs">
                    <div className="px-4 py-2.5 border-b border-encre/10">
                      <p className="font-display font-bold text-nuit truncate">{user.fullName}</p>
                      <p className="text-[11px] text-encre/55 truncate font-mono">{user.email || user.phone}</p>
                    </div>

                    <div className="py-1">
                      <Link
                        to="/profile"
                        onClick={() => setAccountMenuOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-2 text-encre hover:bg-brume font-medium"
                      >
                        <User className="w-4 h-4 text-seve" />
                        <span>Mon profil & Adresses RDC</span>
                      </Link>
                      <Link
                        to="/products?favorites=1"
                        onClick={() => setAccountMenuOpen(false)}
                        className="flex items-center justify-between px-4 py-2 text-encre hover:bg-brume font-medium"
                      >
                        <span className="flex items-center gap-2.5">
                          <Heart className="w-4 h-4 text-wax" />
                          <span>Mes Favoris</span>
                        </span>
                        {wishlistIds.length > 0 && (
                          <span className="px-1.5 py-0.5 rounded bg-brume font-mono text-[10px] text-nuit">
                            {wishlistIds.length}
                          </span>
                        )}
                      </Link>
                      <Link
                        to="/orders"
                        onClick={() => setAccountMenuOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-2 text-encre hover:bg-brume font-medium"
                      >
                        <Package className="w-4 h-4 text-seve" />
                        <span>Commandes & Factures</span>
                      </Link>
                      <Link
                        to="/kyc"
                        onClick={() => setAccountMenuOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-2 text-encre hover:bg-brume font-medium"
                      >
                        <ShieldCheck className="w-4 h-4 text-seve" />
                        <span>Vérification d’identité (KYC)</span>
                      </Link>
                    </div>

                    <div className="border-t border-encre/10 py-1">
                      <Link
                        to="/vendor"
                        onClick={() => setAccountMenuOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-2 text-encre hover:bg-brume font-medium"
                      >
                        <Store className="w-4 h-4 text-seve" />
                        <span>Espace Vendeur Pro</span>
                      </Link>
                      <Link
                        to="/delivery"
                        onClick={() => setAccountMenuOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-2 text-encre hover:bg-brume font-medium"
                      >
                        <Bike className="w-4 h-4 text-safran" />
                        <span>Portail Livreur / Coursier</span>
                      </Link>
                      {isAdmin && (
                        <Link
                          to="/admin"
                          onClick={() => setAccountMenuOpen(false)}
                          className="flex items-center gap-2.5 px-4 py-2 text-nuit hover:bg-brume font-semibold"
                        >
                          <ShieldCheck className="w-4 h-4 text-safran" />
                          <span>Console Administration</span>
                        </Link>
                      )}
                    </div>

                    <div className="border-t border-encre/10 pt-1">
                      <button
                        type="button"
                        onClick={handleLogout}
                        className="w-full flex items-center gap-2.5 px-4 py-2 text-wax hover:bg-wax/10 font-medium text-left"
                      >
                        <LogOut className="w-4 h-4" />
                        <span>Se déconnecter</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex items-center gap-1 sm:gap-2">
                <Link to="/login" className="px-2 sm:px-3 py-1.5 text-[11px] sm:text-xs text-encre/80 hover:text-encre font-semibold">
                  Connexion
                </Link>
                <Link
                  to="/register"
                  className="hidden sm:inline-flex px-4 py-1.5 rounded-card bg-seve text-brume text-xs font-semibold hover:bg-seve/90 transition shadow-xs"
                >
                  S'inscrire
                </Link>
              </div>
            )}
          </div>
        </div>

        {!isChatRoute && (
          <form
            onSubmit={handleSearchSubmit}
            role="search"
            className="sm:hidden mx-3 mb-2 flex items-center overflow-hidden rounded-xl border border-encre/15 bg-brume shadow-xs focus-within:border-seve focus-within:ring-1 focus-within:ring-seve"
          >
            <Search className="ml-2.5 h-4 w-4 shrink-0 text-seve" aria-hidden="true" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Rechercher un produit ou une boutique"
              aria-label="Rechercher un produit ou une boutique"
              className="min-w-0 flex-1 bg-transparent px-2 py-2 text-sm text-encre placeholder:text-encre/45 outline-none"
            />
            <button
              type="submit"
              className="mr-1 inline-flex min-h-8 items-center justify-center rounded-lg bg-seve px-2.5 text-xs font-semibold text-white transition hover:bg-seve/90"
            >
              Chercher
            </button>
          </form>
        )}

        {!isChatRoute && (
          <nav aria-label="Explorer ZandoGo" className="border-t border-encre/5 bg-white/85 lg:hidden">
            <div className="mx-auto flex h-9 max-w-7xl items-center gap-1.5 overflow-x-auto px-3 text-[11px] [scrollbar-width:none]">
              <Link to="/" aria-current={navActive.catalog ? 'page' : undefined} className={mobilePillClass(navActive.catalog)}>Catalogue</Link>
              <Link to="/stores" aria-current={navActive.stores ? 'page' : undefined} className={mobilePillClass(navActive.stores)}><Store className={`h-3.5 w-3.5 ${navActive.stores ? 'text-white' : 'text-seve'}`} />Boutiques</Link>
              <Link to="/stores?agencies=1" aria-current={navActive.agencies ? 'page' : undefined} className={mobilePillClass(navActive.agencies)}><Truck className={`h-3.5 w-3.5 ${navActive.agencies ? 'text-white' : 'text-seve'}`} />Agences</Link>
              <Link to="/products?type=DIGITAL" aria-current={navActive.digital ? 'page' : undefined} className={mobilePillClass(navActive.digital)}>Livres & PDF</Link>
              <Link to="/products?type=SERVICE" aria-current={navActive.service ? 'page' : undefined} className={mobilePillClass(navActive.service)}>Services</Link>
              <Link to="/vendor/new" aria-current={navActive.vendor ? 'page' : undefined} className={mobilePillClass(navActive.vendor)}>Vendre</Link>
              <Link to="/support" aria-current={navActive.support ? 'page' : undefined} className={mobilePillClass(navActive.support)}>Aide</Link>
            </div>
          </nav>
        )}

        {/* Secondary Category Navigation Strip */}
        {!isChatRoute && (
          <div className="hidden lg:block border-t border-encre/5 bg-white/70">
          <div className="mx-auto max-w-7xl px-6 h-9 flex items-center gap-4 text-xs font-medium text-encre/70">
            <Link to="/" aria-current={navActive.catalog ? 'page' : undefined} className={desktopNavClass(navActive.catalog)}>
              <Layers className="w-3.5 h-3.5 text-seve" />
              <span>Tout voir</span>
            </Link>
            <Link to="/stores" aria-current={navActive.stores ? 'page' : undefined} className={desktopNavClass(navActive.stores)}>
              <Store className="h-3.5 w-3.5 text-seve" /> Boutiques
            </Link>
            <Link to="/stores?agencies=1" aria-current={navActive.agencies ? 'page' : undefined} className={desktopNavClass(navActive.agencies)}>
              <Truck className="h-3.5 w-3.5 text-seve" /> Agences de transport
            </Link>
            <div className="group relative h-full">
              <button type="button" aria-haspopup="true" className="inline-flex h-full items-center gap-1 whitespace-nowrap hover:text-seve focus:text-seve">
                Explorer <ChevronDown className="h-3.5 w-3.5 transition-transform group-hover:rotate-180 group-focus-within:rotate-180" />
              </button>
              <div className="invisible absolute left-0 top-full z-50 w-64 translate-y-1 rounded-xl border border-encre/10 bg-white p-2 opacity-0 shadow-xl transition-all group-hover:visible group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:visible group-focus-within:translate-y-0 group-focus-within:opacity-100">
                <Link to="/products?audience=WOMEN" className="block rounded-lg px-3 py-2.5 hover:bg-brume hover:text-seve">Mode & habits femme</Link>
                <Link to="/products?audience=MEN" className="block rounded-lg px-3 py-2.5 hover:bg-brume hover:text-seve">Mode & habits homme</Link>
                <Link to="/products?category=cat-1" className="block rounded-lg px-3 py-2.5 hover:bg-brume hover:text-seve">Électronique</Link>
                <Link to="/products?type=DIGITAL" className="flex items-center gap-2 rounded-lg px-3 py-2.5 hover:bg-brume hover:text-seve"><FileText className="h-3.5 w-3.5" />Livres PDF</Link>
                <Link to="/products?category=cat-6" className="flex items-center gap-2 rounded-lg px-3 py-2.5 hover:bg-brume hover:text-seve"><Truck className="h-3.5 w-3.5" />Transport au km</Link>
                <Link to="/products?type=SERVICE" className="flex items-center gap-2 rounded-lg px-3 py-2.5 hover:bg-brume hover:text-seve"><Sparkles className="h-3.5 w-3.5" />Services</Link>
                <Link to="/about" className="block rounded-lg px-3 py-2.5 hover:bg-brume hover:text-seve">À propos de ZandoGo</Link>
              </div>
            </div>
            <Link to="/support" className="inline-flex items-center gap-1.5 whitespace-nowrap hover:text-seve"><LifeBuoy className="h-3.5 w-3.5 text-seve" /> Aide & contact</Link>
            <Link to="/chat" className="text-seve font-semibold hover:underline whitespace-nowrap ml-auto">
              Négocier prix & livraison &rarr;
            </Link>
          </div>
        </div>
        )}
        </header>
      </div>

      {/* Main Content Area */}
      <main
        className={`flex-1 pb-[calc(4rem+env(safe-area-inset-bottom))] lg:pb-0 ${
          isChatRoute ? 'flex min-h-0 flex-col overflow-hidden' : ''
        }`}
      >
        {children}
      </main>

      <nav
        aria-label="Navigation principale mobile"
        className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-5 border-t border-encre/10 bg-white/95 px-1 pt-0.5 pb-[calc(env(safe-area-inset-bottom)+0.2rem)] shadow-[0_-4px_18px_rgba(12,28,34,0.08)] backdrop-blur-md lg:hidden"
      >
        <Link
          to="/"
          aria-current={location.pathname === '/' ? 'page' : undefined}
          className={`flex min-h-14 flex-col items-center justify-center gap-1 rounded-t-lg text-[10px] font-semibold ${
            location.pathname === '/' ? 'text-seve' : 'text-encre/55'
          }`}
        >
          <Home className="h-5 w-5" />
          <span>Accueil</span>
        </Link>
        <Link
          to={user ? '/orders' : '/login'}
          aria-current={location.pathname.startsWith('/orders') ? 'page' : undefined}
          className={`flex min-h-14 flex-col items-center justify-center gap-1 rounded-t-lg text-[10px] font-semibold ${
            location.pathname.startsWith('/orders') ? 'text-seve' : 'text-encre/55'
          }`}
        >
          <Package className="h-5 w-5" />
          <span>Commandes</span>
        </Link>
        <Link
          to={user ? '/chat' : '/login'}
          aria-current={location.pathname.startsWith('/chat') ? 'page' : undefined}
          className={`flex min-h-14 flex-col items-center justify-center gap-1 rounded-t-lg text-[10px] font-semibold ${
            location.pathname.startsWith('/chat') ? 'text-seve' : 'text-encre/55'
          }`}
        >
          <MessageSquare className="h-5 w-5" />
          <span>Messages</span>
        </Link>
        <button
          type="button"
          onClick={openCart}
          aria-label={`Ouvrir le panier${cartCount > 0 ? `, ${cartCount} article${cartCount > 1 ? 's' : ''}` : ''}`}
          aria-pressed={isCartOpen}
          className={`relative flex min-h-14 flex-col items-center justify-center gap-1 rounded-t-lg text-[10px] font-semibold ${
            isCartOpen ? 'text-seve' : 'text-encre/55'
          }`}
        >
          <ShoppingCart className="h-5 w-5" />
          <span>Panier</span>
          {cartCount > 0 && (
            <span className="absolute right-1/4 top-1 h-4 min-w-4 rounded-full bg-wax px-1 text-[9px] font-bold leading-4 text-white">
              {cartCount > 99 ? '99+' : cartCount}
            </span>
          )}
        </button>
        <Link
          to={accountHref}
          aria-current={isAccountTabActive ? 'page' : undefined}
          className={`flex min-h-14 flex-col items-center justify-center gap-1 rounded-t-lg text-[10px] font-semibold ${
            isAccountTabActive ? 'text-seve' : 'text-encre/55'
          }`}
        >
          <AccountIcon className="h-5 w-5" />
          <span>{accountLabel}</span>
        </Link>
      </nav>

      {translationUnavailable && (
        <div role="status" className="fixed bottom-[calc(8.75rem+env(safe-area-inset-bottom))] left-3 z-40 max-w-[calc(100vw-5.25rem)] rounded-lg bg-nuit px-3 py-2 text-[11px] text-white shadow-lg lg:bottom-16 lg:left-4 lg:max-w-xs">
          Traduction indisponible pour le moment. L’interface reste en français.
        </div>
      )}

      {/* Slide-over Drawers */}
      <CartDrawer />
      <CompareDrawer />

      {/* Footer (hidden on /chat to keep full viewport for messaging) */}
      {!isChatRoute && (
        <footer className="border-t border-white/15 bg-nuit text-brume/80 mt-0 pb-[calc(4.5rem+env(safe-area-inset-bottom))] lg:pb-0">
        <div className="mx-auto max-w-7xl px-3 sm:px-6 py-5 sm:py-6 grid grid-cols-2 md:grid-cols-4 gap-4 sm:gap-5 text-xs">
          <div>
            <div className="flex items-center gap-2 mb-3">
              <div className="h-6 w-6 rounded-card bg-seve text-brume font-bold flex items-center justify-center font-display text-xs">
                ZG
              </div>
              <span className="font-display font-bold text-brume text-base">ZandoGo</span>
            </div>
            <p className="text-brume/65 leading-relaxed">
              Place de marché universelle de référence en République Démocratique du Congo.
              Vente au détail dès 1 article, commandes groupées et services avec paiement sécurisé sous séquestre.
            </p>
            <div className="mt-4">
              <PWAInstallButton variant="footer" />
            </div>
          </div>

          <div>
            <h2 className="font-display font-semibold text-brume uppercase tracking-wider text-[11px] mb-3">
              Protection &amp; Confiance
            </h2>
            <ul className="space-y-2 text-brume/65">
              <li>
                <Link to="/about" className="hover:text-safran transition-colors">
                  À propos de ZandoGo
                </Link>
              </li>
              <li>
                <Link to="/escrow-policy" className="hover:text-safran transition-colors">
                  Paiement sous séquestre ZandoGo
                </Link>
              </li>
              <li>
                <Link to="/cgu" className="hover:text-safran transition-colors">
                  Conditions générales &amp; fournisseurs RCCM
                </Link>
              </li>
              <li>
                <Link to="/privacy" className="hover:text-safran transition-colors">
                  Confidentialité &amp; vérification KYC
                </Link>
              </li>
              <li>
                <Link to="/support" className="hover:text-safran transition-colors">
                  Support &amp; Arbitrage litiges 48h
                </Link>
              </li>
            </ul>
          </div>

          <div>
            <h2 className="font-display font-semibold text-brume uppercase tracking-wider text-[11px] mb-3">
              Couverture Logistique RDC & Environs
            </h2>
            <ul className="space-y-2 text-brume/65">
              <li>Siège Goma · Grand Kivu (Bukavu, Butembo, Beni, Sake)</li>
              <li>Kinshasa, Lubumbashi, Kisangani, Kolwezi & Matadi</li>
              <li>Ituri (Bunia) & Kasaï (Kananga, Mbuji-Mayi)</li>
              <li>Environs : Rwanda (Gisenyi/Kigali), Burundi & Ouganda</li>
            </ul>
          </div>

          <div>
            <h2 className="font-display font-semibold text-brume uppercase tracking-wider text-[11px] mb-3">
              Paiements Sécurisés & SMS
            </h2>
            <div className="mb-2.5">
              <PaymentOperatorStrip compact dark />
            </div>
            <p className="text-brume/65 mb-2">
              Réglez directement via <strong>Airtel Money</strong>, <strong>M-Pesa Vodacom</strong>,{' '}
              <strong>Orange Money</strong>, <strong>MTN MoMo</strong> ou <strong>Cartes Visa / Mastercard</strong>.
              Alertes SMS en temps réel par ZandoGo.
            </p>
            <span className="font-mono text-brume/40 block text-[10px]">
              © {new Date().getFullYear()} ZandoGo · Basé à Goma, actif dans toute la RDC & ses environs.
            </span>
          </div>
        </div>
        </footer>
      )}
    </div>
  );
}
