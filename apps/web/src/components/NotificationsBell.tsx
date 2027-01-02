import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { BellOff, BellRing, Volume2, VolumeX } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth-context';
import { safeGoogleMapsUrl, useNotifications } from '../lib/notification-alerts';

export function NotificationsBell({ variant = 'header' }: { variant?: 'header' | 'mobileNav' }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const {
    notifications,
    unreadCount,
    soundEnabled,
    browserPermission,
    toggleSound,
    requestBrowserPermission,
    testAlarm,
    markRead,
    markAllRead,
  } = useNotifications();
  const [open, setOpen] = useState(false);
  const [disabledOrderIds, setDisabledOrderIds] = useState<Record<string, boolean>>({});
  const [disablingOrderId, setDisablingOrderId] = useState<string | null>(null);
  const [reminderError, setReminderError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  async function handleDisableOrderReminder(orderId: string, notif: (typeof notifications)[number]) {
    setDisablingOrderId(orderId);
    setReminderError(null);
    try {
      await api.patch(`/orders/${encodeURIComponent(orderId)}/payment-reminder`, {
        disabled: true,
      });
      setDisabledOrderIds((prev) => ({ ...prev, [orderId]: true }));
      void markRead(notif);
    } catch {
      setReminderError('Impossible de désactiver ce rappel pour le moment.');
    } finally {
      setDisablingOrderId(null);
    }
  }

  useEffect(() => {
    if (!user) setOpen(false);
  }, [user]);

  useEffect(() => {
    function onClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, []);

  function handleToggle() {
    if (!user) {
      navigate('/login');
      return;
    }
    setOpen((v) => !v);
  }

  const isMobileNav = variant === 'mobileNav';

  return (
    <div className={isMobileNav ? 'relative flex w-full justify-center' : 'relative'} ref={containerRef}>
      <button
        type="button"
        onClick={handleToggle}
        className={
          isMobileNav
            ? `relative flex min-h-14 w-full flex-col items-center justify-center gap-1 rounded-t-lg text-[10px] font-semibold transition-colors ${
                open ? 'text-seve' : 'text-encre/55'
              }`
            : 'relative rounded-full p-1.5 hover:bg-encre/5 transition-colors'
        }
        aria-label={`Notifications${unreadCount > 0 ? `, ${unreadCount} non lue${unreadCount > 1 ? 's' : ''}` : ''}`}
        aria-expanded={open}
      >
        <BellIcon />
        {isMobileNav && <span>Alertes</span>}
        {unreadCount > 0 && (
          <span
            className={
              isMobileNav
                ? 'absolute right-1/4 top-1 h-4 min-w-4 rounded-full bg-wax px-1 text-[9px] font-bold leading-4 text-white'
                : 'absolute -top-0.5 -right-0.5 bg-wax text-white text-[10px] font-medium rounded-full h-4 min-w-4 px-1 flex items-center justify-center'
            }
          >
            {unreadCount > 9 ? '9+' : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <div
          className={
            isMobileNav
              ? 'fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-50 max-h-[65vh] overflow-y-auto rounded-card border border-encre/10 bg-white shadow-2xl sm:left-auto sm:right-3 sm:w-80'
              : 'absolute -right-11 sm:right-0 mt-2 w-[min(20rem,calc(100vw-1.5rem))] sm:w-80 max-h-[min(28rem,70vh)] overflow-y-auto bg-white rounded-card border border-encre/10 shadow-xl sm:shadow-lg z-50'
          }
        >
          <div className="flex items-center justify-between px-3 py-2 border-b border-encre/10 bg-brume/50">
            <span className="text-xs font-display font-bold text-nuit">Alertes & Notifications</span>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={() => void markAllRead()}
                className="text-[11px] font-semibold text-seve hover:underline"
              >
                Tout lire
              </button>
            )}
          </div>

          {/* Barre de contrôle alarme sonore & notifications système */}
          <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 border-b border-encre/10 bg-white text-[11px]">
            <button
              type="button"
              onClick={toggleSound}
              className={`inline-flex items-center gap-1 rounded-card border px-2 py-1 font-semibold transition ${
                soundEnabled
                  ? 'border-seve/30 bg-seve/10 text-seve'
                  : 'border-encre/15 bg-brume text-encre/60'
              }`}
              title={soundEnabled ? 'Désactiver l’alarme sonore' : 'Activer l’alarme sonore'}
            >
              {soundEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
              <span>{soundEnabled ? 'Alarme ON' : 'Alarme OFF'}</span>
            </button>

            <button
              type="button"
              onClick={testAlarm}
              className="inline-flex items-center gap-1 rounded-card border border-encre/15 bg-brume/60 px-2 py-1 font-semibold text-nuit hover:bg-brume transition"
            >
              <BellRing className="h-3.5 w-3.5 text-safran" />
              <span>Tester</span>
            </button>

            {browserPermission === 'default' && (
              <button
                type="button"
                onClick={() => void requestBrowserPermission()}
                className="w-full mt-0.5 rounded-card bg-nuit px-2.5 py-1.5 text-center text-[11px] font-display font-bold text-safran hover:bg-nuit/90 transition"
              >
                Activer les alertes type SMS (écran / mobile)
              </button>
            )}
            {browserPermission === 'denied' && (
              <p className="w-full text-[10px] text-wax">
                Notifications système bloquées dans les réglages du navigateur.
              </p>
            )}
          </div>

          {notifications.length === 0 ? (
            <p className="p-3.5 text-sm text-encre/50">Aucune notification.</p>
          ) : (
            notifications.map((n) => (
              <div
                key={n.id}
                onClick={() => void markRead(n)}
                className={`block w-full text-left p-3 border-b border-encre/5 hover:bg-brume transition-colors cursor-pointer ${
                  n.isRead ? '' : 'bg-safran/10'
                }`}
              >
                {n.type === 'admin.broadcast' && (
                  <span className="inline-block mb-1 px-1.5 py-0.5 rounded bg-safran/25 text-nuit text-[9px] font-mono font-bold uppercase tracking-wider">
                    Annonce officielle
                  </span>
                )}
                {n.type === 'order.payment_reminder' && (
                  <span className="inline-block mb-1 px-1.5 py-0.5 rounded bg-safran/25 text-nuit text-[9px] font-semibold uppercase tracking-wider">
                    Rappel de paiement
                  </span>
                )}
                <p className="text-xs font-semibold text-nuit">{n.title}</p>
                <p className="text-xs text-encre/65 mt-0.5 break-words">{n.body}</p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {typeof n.data?.route === 'string' &&
                    n.data.route.startsWith('/') &&
                    !n.data.route.startsWith('//') && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void markRead(n);
                          setOpen(false);
                          navigate(n.data!.route as string);
                        }}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-card bg-seve hover:bg-seve/90 text-brume text-[11px] font-display font-bold transition"
                      >
                        <span>Ouvrir</span>
                      </button>
                    )}
                  {n.type === 'order.payment_reminder' &&
                    typeof n.data?.orderId === 'string' &&
                    n.data.orderId.trim().length > 0 && (() => {
                      const reminderOrderId = n.data!.orderId as string;
                      const alreadyDisabled = Boolean(disabledOrderIds[reminderOrderId]);
                      return alreadyDisabled ? (
                        <span className="inline-flex items-center gap-1 rounded-card bg-encre/5 px-2 py-1 text-[10px] font-medium text-encre/60">
                          <BellOff className="h-3 w-3 shrink-0" />
                          <span>Rappel désactivé pour cette commande</span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          disabled={disablingOrderId === reminderOrderId}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDisableOrderReminder(reminderOrderId, n);
                          }}
                          className="inline-flex items-center gap-1 rounded-card border border-encre/15 bg-white px-2 py-1 text-[10px] font-semibold text-encre/75 transition hover:border-wax/40 hover:text-wax disabled:opacity-50"
                        >
                          <BellOff className="h-3 w-3 shrink-0" />
                          <span>
                            {disablingOrderId === reminderOrderId
                              ? 'Désactivation…'
                              : 'Désactiver pour cette commande'}
                          </span>
                        </button>
                      );
                    })()}
                </div>
                {n.type === 'order.payment_reminder' && reminderError && (
                  <p className="mt-1 text-[10px] font-medium text-wax">{reminderError}</p>
                )}
                {n.actionUrl && (
                  <a
                    href={n.actionUrl}
                    download
                    onClick={(e) => {
                      e.stopPropagation();
                      void markRead(n);
                    }}
                    className="mt-1.5 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-card bg-seve hover:bg-seve/90 text-brume text-[11px] font-display font-bold transition"
                  >
                    <span>{n.actionLabel || 'Télécharger le fichier'}</span>
                  </a>
                )}
                {(() => {
                  const pickupUrl = safeGoogleMapsUrl(n.data?.pickupRouteUrl);
                  const dropoffUrl = safeGoogleMapsUrl(n.data?.dropoffRouteUrl);
                  const routeUrl = pickupUrl || dropoffUrl;
                  if (!routeUrl) return null;
                  return (
                    <a
                      href={routeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(e) => {
                        e.stopPropagation();
                        void markRead(n);
                      }}
                      className="mt-1.5 inline-flex items-center gap-1 px-2.5 py-1 rounded-card bg-seve hover:bg-seve/90 text-white text-[11px] font-display font-bold transition"
                    >
                      {pickupUrl ? 'Itinéraire vers la boutique ↗' : 'Itinéraire client ↗'}
                    </a>
                  );
                })()}
                <p className="text-[10px] text-encre/40 mt-1">{new Date(n.createdAt).toLocaleString('fr-FR')}</p>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function BellIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
