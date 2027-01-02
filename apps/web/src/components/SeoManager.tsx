import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

const SITE_NAME = 'ZandoGo';
const DEFAULT_TITLE = 'ZandoGo — Marketplace B2B & B2C en RDC & Environs';
const DEFAULT_DESCRIPTION =
  'Achetez et vendez en toute sécurité en RDC : mode, électronique, livres PDF, transport et services avec paiement Mobile Money et séquestre garanti.';

interface RouteMeta {
  title: string;
  description: string;
  noindex?: boolean;
}

function resolveRouteMeta(pathname: string): RouteMeta {
  if (pathname === '/') {
    return { title: DEFAULT_TITLE, description: DEFAULT_DESCRIPTION };
  }
  if (pathname === '/products') {
    return {
      title: 'Catalogue & Offres RDC — ZandoGo',
      description:
        'Découvrez produits physiques, livres PDF numériques et services vérifiés à Goma et partout en RDC avec livraison suivie.',
    };
  }
  if (pathname === '/stores') {
    return {
      title: 'Boutiques & Agences de Transport — ZandoGo',
      description:
        'Explorez les boutiques certifiées et agences de transport actives à Goma, Bukavu, Butembo, Beni, Lubumbashi et Kinshasa.',
    };
  }
  if (pathname === '/about') {
    return {
      title: 'À propos de ZandoGo — Marketplace RDC',
      description:
        'Découvrez la mission de ZandoGo : sécuriser le commerce B2B et B2C en RDC grâce au paiement sous séquestre et à la logistique suivie.',
    };
  }
  if (pathname === '/support') {
    return {
      title: 'Aide, Contact & Arbitrage Litiges — ZandoGo',
      description:
        'Contactez le support ZandoGo pour toute question sur vos commandes, paiements Mobile Money, livraisons ou litiges.',
    };
  }
  if (pathname === '/escrow-policy') {
    return {
      title: 'Politique de Paiement sous Séquestre — ZandoGo',
      description:
        'Comprenez comment vos fonds sont protégés sous séquestre jusqu’à la confirmation de livraison sur ZandoGo.',
    };
  }
  if (pathname === '/cgu') {
    return {
      title: 'Conditions Générales d’Utilisation — ZandoGo',
      description: 'Consultez les conditions générales applicables aux acheteurs, vendeurs et livreurs sur ZandoGo.',
    };
  }
  if (pathname === '/privacy') {
    return {
      title: 'Politique de Confidentialité & KYC — ZandoGo',
      description: 'Comment ZandoGo protège vos données personnelles et documents de vérification d’identité.',
    };
  }
  if (pathname.startsWith('/products/')) {
    return {
      title: 'Détail de l’offre — ZandoGo',
      description: DEFAULT_DESCRIPTION,
    };
  }
  if (
    pathname.startsWith('/admin') ||
    pathname.startsWith('/vendor') ||
    pathname.startsWith('/orders') ||
    pathname.startsWith('/cart') ||
    pathname.startsWith('/checkout') ||
    pathname.startsWith('/chat') ||
    pathname.startsWith('/profile') ||
    pathname.startsWith('/kyc') ||
    pathname.startsWith('/delivery') ||
    pathname === '/login' ||
    pathname === '/register' ||
    pathname === '/forgot-password'
  ) {
    const label = pathname.startsWith('/admin')
      ? 'Administration'
      : pathname.startsWith('/vendor')
        ? 'Espace Vendeur'
        : pathname === '/login'
          ? 'Connexion'
          : pathname === '/register'
            ? 'Créer un compte'
            : pathname === '/forgot-password'
              ? 'Mot de passe oublié'
              : 'Espace Client';
    return {
      title: `${label} — ${SITE_NAME}`,
      description: DEFAULT_DESCRIPTION,
      noindex: true,
    };
  }
  return {
    title: 'Page introuvable — ZandoGo',
    description: DEFAULT_DESCRIPTION,
    noindex: true,
  };
}

function setMetaTag(attr: 'name' | 'property', key: string, content: string) {
  let tag = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!tag) {
    tag = document.createElement('meta');
    tag.setAttribute(attr, key);
    document.head.appendChild(tag);
  }
  tag.setAttribute('content', content);
}

export function setCanonicalUrl(url: string) {
  let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    document.head.appendChild(link);
  }
  link.setAttribute('href', url);
}

export function applySeoTags(meta: { title: string; description: string; noindex?: boolean; image?: string }) {
  document.title = meta.title;
  setMetaTag('name', 'description', meta.description);
  setMetaTag('name', 'robots', meta.noindex ? 'noindex, nofollow' : 'index, follow, max-image-preview:large');
  setMetaTag('property', 'og:title', meta.title);
  setMetaTag('property', 'og:description', meta.description);
  setMetaTag('name', 'twitter:title', meta.title);
  setMetaTag('name', 'twitter:description', meta.description);

  const canonical = `${window.location.origin}${window.location.pathname}`;
  setCanonicalUrl(canonical);
  setMetaTag('property', 'og:url', canonical);

  if (meta.image) {
    try {
      const resolved = new URL(meta.image, window.location.origin);
      if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
        setMetaTag('property', 'og:image', resolved.href);
        setMetaTag('name', 'twitter:image', resolved.href);
      }
    } catch {
      // Ignore malformed image URLs
    }
  }
}

export function SeoManager() {
  const { pathname } = useLocation();

  useEffect(() => {
    const meta = resolveRouteMeta(pathname);
    applySeoTags(meta);
  }, [pathname]);

  return null;
}
