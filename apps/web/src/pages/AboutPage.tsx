import { Link } from 'react-router-dom';
import { ArrowRight, BadgeCheck, Handshake, MapPin, ShieldCheck, Store, Truck } from 'lucide-react';

const principles = [
  {
    icon: ShieldCheck,
    title: 'Acheter avec protection',
    description: 'Le paiement reste sous séquestre jusqu’à la confirmation de la livraison.',
  },
  {
    icon: Handshake,
    title: 'Discuter et négocier',
    description: 'Échangez avec le vendeur sur le produit, le prix et les modalités de livraison.',
  },
  {
    icon: BadgeCheck,
    title: 'Repérer les vendeurs vérifiés',
    description: 'Le badge de certification aide à identifier les boutiques contrôlées par ZandoGo.',
  },
];

const steps = [
  ['Choisir', 'Parcourez les produits, boutiques et services disponibles.'],
  ['Échanger', 'Contactez le vendeur pour confirmer les détails et organiser la livraison.'],
  ['Recevoir', 'Suivez la livraison et confirmez la réception pour libérer le paiement.'],
];

export function AboutPage() {
  return (
    <div className="bg-brume text-encre">
      <section className="border-b border-seve/15 bg-gradient-to-br from-[#ECF5F0] via-[#F3F8F5] to-[#E1EFE7]">
        <div className="mx-auto max-w-7xl px-4 py-10 sm:px-6 sm:py-16">
          <div className="max-w-3xl">
            <p className="mb-3 inline-flex items-center gap-2 rounded-full border border-seve/20 bg-white/85 px-3 py-1 text-xs font-medium text-nuit">
              <MapPin className="h-3.5 w-3.5 text-seve" /> Basée à Goma, active en RDC et dans les environs
            </p>
            <h1 className="font-display text-3xl font-extrabold leading-tight tracking-tight text-nuit sm:text-5xl">
              Une place de marché pensée pour les commerces d’ici.
            </h1>
            <p className="mt-4 max-w-2xl text-sm leading-relaxed text-encre/75 sm:text-base">
              ZandoGo met en relation les acheteurs, les vendeurs et les agences de transport. Achetez au détail,
              commandez en quantité ou découvrez des services, avec des outils conçus pour faciliter les échanges
              et la livraison partout en République démocratique du Congo.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <Link to="/" className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-seve px-4 py-2.5 text-sm font-semibold text-white hover:bg-seve/90">
                Découvrir les produits <ArrowRight className="h-4 w-4" />
              </Link>
              <Link to="/stores" className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-seve/25 bg-white px-4 py-2.5 text-sm font-semibold text-nuit hover:bg-seve/5">
                <Store className="h-4 w-4 text-seve" /> Voir les boutiques
              </Link>
            </div>
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-7xl px-4 py-8 sm:px-6 sm:py-12">
        <div className="grid gap-4 md:grid-cols-3">
          {principles.map(({ icon: Icon, title, description }) => (
            <article key={title} className="rounded-2xl border border-encre/10 bg-white p-5 shadow-xs sm:p-6">
              <Icon className="mb-4 h-6 w-6 text-seve" aria-hidden="true" />
              <h2 className="font-display text-lg font-bold text-nuit">{title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-encre/70">{description}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="border-y border-encre/10 bg-white">
        <div className="mx-auto grid max-w-7xl gap-8 px-4 py-8 sm:px-6 sm:py-12 lg:grid-cols-[0.8fr_1.2fr]">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-seve">Simple à utiliser</p>
            <h2 className="mt-2 font-display text-2xl font-bold text-nuit sm:text-3xl">De la recherche à la réception</h2>
            <p className="mt-3 text-sm leading-relaxed text-encre/70">
              Comparez les offres, échangez avec les boutiques et suivez votre commande depuis votre compte.
            </p>
            <Link to="/support" className="mt-4 inline-flex items-center gap-2 text-sm font-semibold text-seve hover:underline">
              Besoin d’aide ? Contacter l’équipe <ArrowRight className="h-4 w-4" />
            </Link>
          </div>
          <ol className="grid gap-3 sm:grid-cols-3">
            {steps.map(([title, description], index) => (
              <li key={title} className="rounded-2xl bg-brume p-4 sm:p-5">
                <span className="font-mono text-xs font-semibold text-seve">0{index + 1}</span>
                <h3 className="mt-2 font-display font-bold text-nuit">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-encre/70">{description}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-8 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-10">
        <div>
          <h2 className="font-display text-xl font-bold text-nuit">Vous gérez une boutique ou une agence ?</h2>
          <p className="mt-1 text-sm text-encre/70">Présentez vos offres aux acheteurs de votre région et de toute la RDC.</p>
        </div>
        <Link to="/vendor/new" className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-nuit px-4 py-2.5 text-sm font-semibold text-white hover:bg-nuit/90">
          <Truck className="h-4 w-4 text-safran" /> Ouvrir une boutique
        </Link>
      </section>
    </div>
  );
}
