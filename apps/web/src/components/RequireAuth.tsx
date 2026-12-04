import { useEffect, useRef } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';
import { useAuth } from '../lib/auth-context';
import type { UserRole } from '../lib/types';

export function RequireAuth({
  children,
  requireRole,
}: {
  children: ReactNode;
  requireRole?: UserRole[];
}) {
  const { user, loading } = useAuth();
  const location = useLocation();
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (user && requireRole && !user.roles.some(({ role }) => requireRole.includes(role))) {
      dialogRef.current?.focus();
    }
  }, [requireRole, user]);

  if (loading) {
    return <p className="mx-auto max-w-6xl px-6 py-16 text-encre/60" role="status">Vérification de la session…</p>;
  }
  if (!user) return <Navigate to="/login" state={{ from: location }} replace />;
  if (requireRole && !user.roles.some(({ role }) => requireRole.includes(role))) {
    return (
      <div className="fixed inset-0 z-[100] flex items-center justify-center bg-nuit/70 px-4 backdrop-blur-sm">
        <div
          ref={dialogRef}
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="access-denied-title"
          aria-describedby="access-denied-description"
          tabIndex={-1}
          className="w-full max-w-md rounded-card border border-encre/10 bg-white p-7 text-center shadow-2xl outline-none"
        >
          <h1 id="access-denied-title" className="font-display text-2xl font-semibold text-nuit">
            Accès non autorisé
          </h1>
          <p id="access-denied-description" className="mt-3 text-sm text-encre/65">
            Votre compte ne dispose pas des droits requis pour cette section.
          </p>
          <Link
            to="/"
            className="mt-6 inline-flex min-h-11 items-center justify-center rounded-card bg-seve px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-seve/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-seve"
          >
            Retour à l’accueil
          </Link>
        </div>
      </div>
    );
  }
  return children;
}
