import { useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  LayoutDashboard,
  Store,
  ShieldCheck,
  Scale,
  Truck,
  ArrowLeftRight,
  SlidersHorizontal,
  ShoppingBag,
  ChevronLeft,
  ChevronRight,
  BarChart3,
  Bot,
  Banknote,
  MessageSquareCode,
  Radio,
  LifeBuoy,
  Megaphone,
  Menu,
  X,
} from 'lucide-react';
import { useAuth } from '../../lib/auth-context';
import { PWAInstallButton } from '../PWAInstallButton';

const ADMIN_NAV = [
  { to: '/admin', label: 'Vue d’ensemble & KPIs', icon: LayoutDashboard },
  { to: '/admin/presence', label: 'Connectés & Visiteurs', icon: Radio },
  { to: '/admin/analytics', label: 'Analyses & Diagrammes', icon: BarChart3 },
  { to: '/admin/stores', label: 'Boutiques & Entreprises', icon: Store },
  { to: '/admin/kyc', label: 'Vérifications KYC', icon: ShieldCheck },
  { to: '/admin/disputes', label: 'Litiges & Séquestres', icon: Scale },
  { to: '/admin/payouts', label: 'Retraits & Décaissements', icon: Banknote },
  { to: '/admin/agents', label: 'Transporteurs & Coursiers', icon: Truck },
  { to: '/admin/pricing', label: 'Tarifs & Commissions', icon: SlidersHorizontal },
  { to: '/admin/exchange-rate', label: 'Taux de change USD/CDF', icon: ArrowLeftRight },
  { to: '/admin/sms', label: 'Passerelle SMS RDC', icon: MessageSquareCode },
  { to: '/admin/broadcasts', label: 'Annonces & Diffusion', icon: Megaphone },
  { to: '/admin/ai-logs', label: 'Journal Messages IA', icon: Bot },
  { to: '/admin/support', label: 'Contact & Support public', icon: LifeBuoy },
];

export function AdminLayout({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { user } = useAuth();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  return (
    <div className="min-h-screen flex overflow-x-clip bg-[#111917] text-brume font-sans">
      {/* Desktop SaaS Sidebar */}
      <aside
        className={`hidden lg:flex ${
          collapsed ? 'w-20' : 'w-64'
        } shrink-0 bg-nuit border-r border-white/10 flex-col justify-between transition-all duration-200 z-20 sticky top-0 h-screen`}
      >
        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Brand lockup */}
          <div className="h-16 px-4 border-b border-white/10 flex items-center justify-between sticky top-0 bg-nuit z-10">
            {!collapsed && (
              <div className="flex items-center gap-2">
                <span className="h-8 w-8 rounded-card bg-seve flex items-center justify-center font-bold text-brume text-xs font-display shadow-xs">
                  ZG
                </span>
                <span className="font-display font-bold tracking-tight text-brume text-base">
                  Zando<span className="text-safran">Go</span>
                </span>
              </div>
            )}
            <button
              type="button"
              onClick={() => setCollapsed(!collapsed)}
              title={collapsed ? 'Agrandir la barre' : 'Réduire la barre'}
              aria-label={collapsed ? 'Agrandir la barre latérale' : 'Réduire la barre latérale'}
              className="p-1.5 rounded-lg text-brume/60 hover:text-brume hover:bg-white/5 transition-colors mx-auto"
            >
              {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
            </button>
          </div>

          {/* Nav links */}
          <nav className="p-3 space-y-1">
            {ADMIN_NAV.map((item) => {
              const Icon = item.icon;
              const active = location.pathname === item.to;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-card text-xs font-medium transition-all ${
                    active
                      ? 'bg-seve text-brume font-display font-bold shadow-xs'
                      : 'text-brume/70 hover:text-brume hover:bg-white/5'
                  }`}
                >
                  <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-brume' : 'text-safran'}`} />
                  {!collapsed && <span className="truncate">{item.label}</span>}
                </Link>
              );
            })}
          </nav>
        </div>

        {/* Footer shortcuts */}
        <div className="p-3 border-t border-white/10 space-y-1 shrink-0">
          <Link
            to="/products"
            className="flex items-center gap-3 px-3 py-2 rounded-card text-xs text-brume/70 hover:text-brume hover:bg-white/5 transition-colors"
          >
            <ShoppingBag className="w-4 h-4 shrink-0 text-safran" />
            {!collapsed && <span className="truncate">Retour Place de Marché</span>}
          </Link>
          <Link
            to="/vendor"
            className="flex items-center gap-3 px-3 py-2 rounded-card text-xs text-brume/70 hover:text-brume hover:bg-white/5 transition-colors"
          >
            <Store className="w-4 h-4 shrink-0 text-seve" />
            {!collapsed && <span className="truncate">Espace Vendeur Pro</span>}
          </Link>
        </div>
      </aside>

      {/* Main App Content Viewport */}
      <div className="flex-1 flex flex-col min-w-0 bg-[#111917]">
        {/* Top Header Contract */}
        <header className="h-14 lg:h-16 px-3 sm:px-6 lg:px-8 border-b border-white/10 bg-nuit/95 backdrop-blur-md flex items-center justify-between gap-2 sm:gap-4 shrink-0 sticky top-0 z-30">
          <div className="flex items-center gap-2 min-w-0 text-xs text-brume/60">
            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-label={mobileMenuOpen ? 'Fermer le menu admin' : 'Ouvrir le menu admin'}
              aria-expanded={mobileMenuOpen}
              className="lg:hidden inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-card border border-white/15 text-brume hover:bg-white/5"
            >
              {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
            <span className="text-brume font-medium font-display truncate">Console Admin ZandoGo</span>
            <span className="hidden md:inline" aria-hidden="true">/</span>
            <span className="hidden md:inline truncate text-safran font-semibold">Supervision RDC & Séquestre</span>
          </div>

          <div className="flex items-center gap-2 sm:gap-4 shrink-0">
            <PWAInstallButton variant="dark" compact />

            <div className="hidden md:flex items-center gap-2 text-xs bg-white/5 border border-white/10 px-3 py-1.5 rounded-full">
              <span className="h-2 w-2 rounded-full bg-seve" />
              <span className="text-brume/80 font-mono text-[11px] tabular-nums">Système Opérationnel</span>
            </div>

            <div className="flex items-center gap-2 sm:border-l sm:border-white/10 sm:pl-4 text-xs">
              <div className="h-7 w-7 rounded-full bg-seve text-brume flex items-center justify-center font-display font-bold shrink-0">
                {user?.fullName?.charAt(0) || 'A'}
              </div>
              <div className="hidden sm:block text-left">
                <p className="font-semibold text-brume leading-none">{user?.fullName || 'Administrateur'}</p>
                <p className="text-[10px] text-safran font-mono mt-0.5">SUPER_ADMIN</p>
              </div>
            </div>
          </div>
        </header>

        {/* Mobile Admin Drawer */}
        {mobileMenuOpen && (
          <nav
            aria-label="Navigation administration mobile"
            className="lg:hidden sticky top-14 z-20 max-h-[75vh] overflow-y-auto border-b border-white/10 bg-nuit p-3 shadow-xl"
          >
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {ADMIN_NAV.map((item) => {
                const Icon = item.icon;
                const active = location.pathname === item.to;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    onClick={() => setMobileMenuOpen(false)}
                    className={`flex min-h-11 items-center gap-2.5 rounded-card px-3 text-xs font-medium transition ${
                      active ? 'bg-seve text-brume font-bold' : 'bg-white/5 text-brume/80 hover:bg-white/10'
                    }`}
                  >
                    <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-brume' : 'text-safran'}`} />
                    <span className="truncate">{item.label}</span>
                  </Link>
                );
              })}
              <Link
                to="/products"
                onClick={() => setMobileMenuOpen(false)}
                className="flex min-h-11 items-center gap-2.5 rounded-card border border-white/10 px-3 text-xs text-brume/80"
              >
                <ShoppingBag className="h-4 w-4 shrink-0 text-safran" />
                <span>Place de marché</span>
              </Link>
              <Link
                to="/vendor"
                onClick={() => setMobileMenuOpen(false)}
                className="flex min-h-11 items-center gap-2.5 rounded-card border border-white/10 px-3 text-xs text-brume/80"
              >
                <Store className="h-4 w-4 shrink-0 text-seve" />
                <span>Espace Vendeur</span>
              </Link>
            </div>
          </nav>
        )}

        {/* Dynamic Body */}
        <main className="flex-1 min-w-0 p-3.5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:p-6 lg:p-8 overflow-y-auto">
          {children}
        </main>
      </div>
    </div>
  );
}
