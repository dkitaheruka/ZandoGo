import { lazy, Suspense, useEffect } from 'react';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import { Layout } from './components/Layout';
import { OfflineIndicator } from './components/OfflineIndicator';
import { RequireAuth } from './components/RequireAuth';
import { SeoManager } from './components/SeoManager';
import { ProductListPage } from './pages/ProductListPage';

// Lazy-load secondary & console routes so initial storefront load stays fast on mobile networks.
const AssistantWidget = lazy(() =>
  import('./components/AssistantWidget').then((m) => ({ default: m.AssistantWidget })),
);
const AboutPage = lazy(() => import('./pages/AboutPage').then((m) => ({ default: m.AboutPage })));
const LoginPage = lazy(() => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })));
const RegisterPage = lazy(() => import('./pages/RegisterPage').then((m) => ({ default: m.RegisterPage })));
const ForgotPasswordPage = lazy(() =>
  import('./pages/ForgotPasswordPage').then((m) => ({ default: m.ForgotPasswordPage })),
);
const LegalPages = lazy(() => import('./pages/LegalPages').then((m) => ({ default: m.LegalPages })));
const StoresPage = lazy(() => import('./pages/StoresPage').then((m) => ({ default: m.StoresPage })));
const ProductDetailPage = lazy(() =>
  import('./pages/ProductDetailPage').then((m) => ({ default: m.ProductDetailPage })),
);
const CartPage = lazy(() => import('./pages/CartPage').then((m) => ({ default: m.CartPage })));
const CheckoutPage = lazy(() => import('./pages/CheckoutPage').then((m) => ({ default: m.CheckoutPage })));
const OrdersListPage = lazy(() =>
  import('./pages/OrdersListPage').then((m) => ({ default: m.OrdersListPage })),
);
const ChatPage = lazy(() => import('./pages/ChatPage').then((m) => ({ default: m.ChatPage })));
const OrderTrackingPage = lazy(() =>
  import('./pages/OrderTrackingPage').then((m) => ({ default: m.OrderTrackingPage })),
);
const KycPage = lazy(() => import('./pages/KycPage').then((m) => ({ default: m.KycPage })));
const ProfilePage = lazy(() => import('./pages/ProfilePage').then((m) => ({ default: m.ProfilePage })));
const DeliveryHomePage = lazy(() =>
  import('./pages/delivery/DeliveryHomePage').then((m) => ({ default: m.DeliveryHomePage })),
);

// Vendor console
const VendorDashboardPage = lazy(() =>
  import('./pages/vendor/VendorDashboardPage').then((m) => ({ default: m.VendorDashboardPage })),
);
const CreateStorePage = lazy(() =>
  import('./pages/vendor/CreateStorePage').then((m) => ({ default: m.CreateStorePage })),
);
const StoreProductsPage = lazy(() =>
  import('./pages/vendor/StoreProductsPage').then((m) => ({ default: m.StoreProductsPage })),
);
const CreateProductPage = lazy(() =>
  import('./pages/vendor/CreateProductPage').then((m) => ({ default: m.CreateProductPage })),
);
const VendorNegotiationsPage = lazy(() =>
  import('./pages/vendor/VendorNegotiationsPage').then((m) => ({ default: m.VendorNegotiationsPage })),
);
const VendorOrdersPage = lazy(() =>
  import('./pages/vendor/VendorOrdersPage').then((m) => ({ default: m.VendorOrdersPage })),
);
const VendorAnalyticsPage = lazy(() =>
  import('./pages/vendor/VendorAnalyticsPage').then((m) => ({ default: m.VendorAnalyticsPage })),
);
const VendorTeamPage = lazy(() =>
  import('./pages/vendor/VendorTeamPage').then((m) => ({ default: m.VendorTeamPage })),
);
const VendorAdsPage = lazy(() =>
  import('./pages/vendor/VendorAdsPage').then((m) => ({ default: m.VendorAdsPage })),
);

// Admin console
const AdminHomePage = lazy(() =>
  import('./pages/admin/AdminHomePage').then((m) => ({ default: m.AdminHomePage })),
);
const KycReviewPage = lazy(() =>
  import('./pages/admin/KycReviewPage').then((m) => ({ default: m.KycReviewPage })),
);
const StoresReviewPage = lazy(() =>
  import('./pages/admin/StoresReviewPage').then((m) => ({ default: m.StoresReviewPage })),
);
const DisputesPage = lazy(() =>
  import('./pages/admin/DisputesPage').then((m) => ({ default: m.DisputesPage })),
);
const ExchangeRatePage = lazy(() =>
  import('./pages/admin/ExchangeRatePage').then((m) => ({ default: m.ExchangeRatePage })),
);
const PricingSettingsPage = lazy(() =>
  import('./pages/admin/PricingSettingsPage').then((m) => ({ default: m.PricingSettingsPage })),
);
const AgentsReviewPage = lazy(() =>
  import('./pages/admin/AgentsReviewPage').then((m) => ({ default: m.AgentsReviewPage })),
);
const AdminAnalyticsPage = lazy(() =>
  import('./pages/admin/AdminAnalyticsPage').then((m) => ({ default: m.AdminAnalyticsPage })),
);
const AiLogsPage = lazy(() =>
  import('./pages/admin/AiLogsPage').then((m) => ({ default: m.AiLogsPage })),
);
const AdminPayoutsPage = lazy(() =>
  import('./pages/admin/AdminPayoutsPage').then((m) => ({ default: m.AdminPayoutsPage })),
);
const AdminSmsPage = lazy(() =>
  import('./pages/admin/AdminSmsPage').then((m) => ({ default: m.AdminSmsPage })),
);
const AdminPresencePage = lazy(() =>
  import('./pages/admin/AdminPresencePage').then((m) => ({ default: m.AdminPresencePage })),
);
const AdminBroadcastPage = lazy(() =>
  import('./pages/admin/AdminBroadcastPage').then((m) => ({ default: m.AdminBroadcastPage })),
);
const SupportContactSettingsPage = lazy(() =>
  import('./pages/admin/SupportContactSettingsPage').then((m) => ({ default: m.SupportContactSettingsPage })),
);

function RouteLoadingFallback() {
  return (
    <div className="mx-auto max-w-7xl px-4 py-12" role="status" aria-live="polite">
      <div className="h-6 w-48 rounded-lg bg-encre/10 animate-pulse" />
      <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="h-36 rounded-card bg-encre/5 animate-pulse" />
        <div className="h-36 rounded-card bg-encre/5 animate-pulse" />
        <div className="hidden h-36 rounded-card bg-encre/5 animate-pulse lg:block" />
      </div>
      <span className="sr-only">Chargement de la page…</span>
    </div>
  );
}

function ScrollToTop() {
  const { pathname, search } = useLocation();

  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    document.querySelectorAll<HTMLElement>('main').forEach((el) => {
      el.scrollTop = 0;
    });
  }, [pathname, search]);

  return null;
}

export default function App() {
  return (
    <Layout>
      <SeoManager />
      <ScrollToTop />
      <Suspense fallback={<RouteLoadingFallback />}>
        <Routes>
          <Route path="/" element={<ProductListPage />} />
          <Route path="/about" element={<AboutPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/cgu" element={<LegalPages section="cgu" />} />
          <Route path="/privacy" element={<LegalPages section="privacy" />} />
          <Route path="/escrow-policy" element={<LegalPages section="escrow" />} />
          <Route path="/support" element={<LegalPages section="support" />} />
          <Route path="/products" element={<ProductListPage />} />
          <Route path="/stores" element={<StoresPage />} />
          <Route path="/products/:id" element={<ProductDetailPage />} />
          <Route path="/cart" element={<RequireAuth><CartPage /></RequireAuth>} />
          <Route path="/checkout" element={<RequireAuth><CheckoutPage /></RequireAuth>} />
          <Route path="/orders" element={<RequireAuth><OrdersListPage /></RequireAuth>} />
          <Route path="/chat" element={<RequireAuth><ChatPage /></RequireAuth>} />
          <Route path="/orders/:orderId/tracking" element={<RequireAuth><OrderTrackingPage /></RequireAuth>} />
          <Route path="/kyc" element={<RequireAuth><KycPage /></RequireAuth>} />
          <Route path="/profile" element={<RequireAuth><ProfilePage /></RequireAuth>} />
          <Route path="/vendor" element={<RequireAuth><VendorDashboardPage /></RequireAuth>} />
          <Route path="/vendor/new" element={<RequireAuth><CreateStorePage /></RequireAuth>} />
          <Route
            path="/vendor/:storeId/products"
            element={
              <RequireAuth requireRole={['VENDOR_OWNER', 'VENDOR_STAFF']}>
                <StoreProductsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/vendor/:storeId/products/new"
            element={
              <RequireAuth requireRole={['VENDOR_OWNER', 'VENDOR_STAFF']}>
                <CreateProductPage />
              </RequireAuth>
            }
          />
          <Route
            path="/vendor/:storeId/negotiations"
            element={
              <RequireAuth requireRole={['VENDOR_OWNER', 'VENDOR_STAFF']}>
                <VendorNegotiationsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/vendor/:storeId/orders"
            element={
              <RequireAuth requireRole={['VENDOR_OWNER', 'VENDOR_STAFF']}>
                <VendorOrdersPage />
              </RequireAuth>
            }
          />
          <Route
            path="/vendor/:storeId/analytics"
            element={
              <RequireAuth requireRole={['VENDOR_OWNER', 'VENDOR_STAFF']}>
                <VendorAnalyticsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/vendor/:storeId/team"
            element={
              <RequireAuth requireRole={['VENDOR_OWNER', 'ADMIN', 'SUPER_ADMIN']}>
                <VendorTeamPage />
              </RequireAuth>
            }
          />
          <Route
            path="/vendor/:storeId/ads"
            element={
              <RequireAuth requireRole={['VENDOR_OWNER', 'VENDOR_STAFF', 'ADMIN', 'SUPER_ADMIN']}>
                <VendorAdsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AdminHomePage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/kyc"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <KycReviewPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/stores"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <StoresReviewPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/disputes"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <DisputesPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/pricing"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <PricingSettingsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/support"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <SupportContactSettingsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/exchange-rate"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <ExchangeRatePage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/agents"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AgentsReviewPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/analytics"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AdminAnalyticsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/ai-logs"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AiLogsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/payouts"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AdminPayoutsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/sms"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AdminSmsPage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/presence"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AdminPresencePage />
              </RequireAuth>
            }
          />
          <Route
            path="/admin/broadcasts"
            element={
              <RequireAuth requireRole={['ADMIN', 'SUPER_ADMIN']}>
                <AdminBroadcastPage />
              </RequireAuth>
            }
          />
          <Route path="/delivery" element={<RequireAuth><DeliveryHomePage /></RequireAuth>} />
          <Route
            path="*"
            element={
              <div className="mx-auto max-w-xl px-6 py-24 text-center">
                <p className="text-sm font-medium uppercase tracking-[0.16em] text-seve">Erreur 404</p>
                <h1 className="mt-3 font-display text-3xl font-semibold">Cette page n’existe pas</h1>
                <p className="mt-3 text-encre/60">Le lien est peut-être incorrect ou la page a été déplacée.</p>
                <Link to="/" className="mt-7 inline-block rounded-full bg-nuit px-6 py-3 font-medium text-brume hover:bg-nuit/90">
                  Retour à l’accueil
                </Link>
              </div>
            }
          />
        </Routes>
      </Suspense>
      <Suspense fallback={null}>
        <AssistantWidget />
      </Suspense>
      <OfflineIndicator />
    </Layout>
  );
}
