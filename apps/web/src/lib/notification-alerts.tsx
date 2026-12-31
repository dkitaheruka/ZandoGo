import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Bell, X } from 'lucide-react';
import { api } from './api';
import { useAuth } from './auth-context';
import { getSocket } from './socket';
import type { AppNotification } from './types';

const SOUND_PREF_KEY = 'zg_alarm_sound_enabled';

const URGENT_TYPES = [
  'order.',
  'payment.',
  'payout.',
  'dispute.',
  'negotiation.',
  'delivery.available',
  'delivery.assigned',
  'delivery.unassigned',
  'vendor_store.created',
  'kyc.submitted',
  'admin.broadcast',
];

function isUrgentNotification(type?: string): boolean {
  if (!type) return false;
  return URGENT_TYPES.some((prefix) => type.startsWith(prefix));
}

export function safeGoogleMapsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'www.google.com' &&
      parsed.pathname.startsWith('/maps/')
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

interface NotificationsContextValue {
  notifications: AppNotification[];
  unreadCount: number;
  soundEnabled: boolean;
  browserPermission: NotificationPermission | 'unsupported';
  toggleSound: () => void;
  requestBrowserPermission: () => Promise<NotificationPermission | 'unsupported'>;
  testAlarm: () => void;
  markRead: (notification: AppNotification) => Promise<void>;
  markAllRead: () => Promise<void>;
  refresh: () => Promise<void>;
}

const NotificationsContext = createContext<NotificationsContextValue | null>(null);

export function useNotifications(): NotificationsContextValue {
  const ctx = useContext(NotificationsContext);
  if (!ctx) {
    throw new Error('useNotifications doit être utilisé dans NotificationsProvider');
  }
  return ctx;
}

export function NotificationsProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [toasts, setToasts] = useState<AppNotification[]>([]);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(SOUND_PREF_KEY);
      return saved === null ? true : saved === '1';
    } catch {
      return true;
    }
  });
  const [browserPermission, setBrowserPermission] = useState<NotificationPermission | 'unsupported'>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  });

  const audioCtxRef = useRef<AudioContext | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const initializedRef = useRef(false);
  const soundEnabledRef = useRef(soundEnabled);
  const baseTitleRef = useRef<string>(typeof document !== 'undefined' ? document.title : 'ZandoGo');

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const ensureAudioContext = useCallback(() => {
    if (typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioCtx();
    }
    if (audioCtxRef.current.state === 'suspended') {
      audioCtxRef.current.resume().catch(() => {});
    }
    return audioCtxRef.current;
  }, []);

  // Débloque l'audio dès la première interaction utilisateur (politique navigateurs)
  useEffect(() => {
    const unlock = () => {
      ensureAudioContext();
    };
    window.addEventListener('pointerdown', unlock, { passive: true, once: true });
    window.addEventListener('keydown', unlock, { passive: true, once: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, [ensureAudioContext]);

  const playAlarmTone = useCallback(
    (urgent: boolean) => {
      if (!soundEnabledRef.current) return;
      const ctx = ensureAudioContext();
      if (!ctx) return;

      try {
        const now = ctx.currentTime;
        const notes = urgent
          ? [
              { freq: 880, start: 0, dur: 0.14, gain: 0.22 },
              { freq: 1174.66, start: 0.16, dur: 0.14, gain: 0.22 },
              { freq: 880, start: 0.36, dur: 0.14, gain: 0.22 },
              { freq: 1318.51, start: 0.52, dur: 0.24, gain: 0.26 },
            ]
          : [
              { freq: 783.99, start: 0, dur: 0.13, gain: 0.16 },
              { freq: 1046.5, start: 0.15, dur: 0.2, gain: 0.18 },
            ];

        for (const n of notes) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = urgent ? 'triangle' : 'sine';
          osc.frequency.setValueAtTime(n.freq, now + n.start);
          gain.gain.setValueAtTime(0.0001, now + n.start);
          gain.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + n.start);
          osc.stop(now + n.start + n.dur + 0.02);
        }
      } catch {
        // ignore audio errors
      }
    },
    [ensureAudioContext],
  );

  const showSystemNotification = useCallback(async (notification: AppNotification) => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    if (Notification.permission !== 'granted') return;

    const title = notification.title || 'ZandoGo · Nouvelle alerte';
    const options: NotificationOptions = {
      body: notification.body,
      icon: '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag: notification.id,
      requireInteraction: isUrgentNotification(notification.type),
    };

    try {
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, options);
          return;
        }
      }
      const sysNotif = new Notification(title, options);
      sysNotif.onclick = () => {
        window.focus();
        sysNotif.close();
      };
    } catch {
      // Fallback silencieux si le navigateur bloque la notification système
    }
  }, []);

  const triggerAlert = useCallback(
    (notification: AppNotification) => {
      const urgent = isUrgentNotification(notification.type);
      playAlarmTone(urgent);
      try {
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
          navigator.vibrate(urgent ? [240, 100, 240, 100, 180] : [180, 80, 120]);
        }
      } catch {
        // ignore vibrate errors
      }
      void showSystemNotification(notification);
      setToasts((prev) => [notification, ...prev.filter((t) => t.id !== notification.id)].slice(0, 4));
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== notification.id));
      }, urgent ? 9000 : 6000);
    },
    [playAlarmTone, showSystemNotification],
  );

  const fetchMine = useCallback(
    async (allowAlerts: boolean) => {
      if (!user) return;
      try {
        const { data } = await api.get<AppNotification[]>('/notifications/mine');
        if (!Array.isArray(data)) return;

        if (allowAlerts && initializedRef.current) {
          const freshUnread = data.filter((n) => !n.isRead && !seenIdsRef.current.has(n.id));
          if (freshUnread.length > 0) {
            triggerAlert(freshUnread[0]);
          }
        }
        for (const n of data) {
          seenIdsRef.current.add(n.id);
        }
        initializedRef.current = true;
        setNotifications(data);
      } catch {
        // ignore transient network errors
      }
    },
    [triggerAlert, user],
  );

  useEffect(() => {
    if (!user) {
      setNotifications([]);
      setToasts([]);
      seenIdsRef.current.clear();
      initializedRef.current = false;
      return;
    }

    void fetchMine(false);

    const socket = getSocket('/notifications');

    const onNew = (notification: AppNotification) => {
      if (!notification?.id) return;
      const isNew = !seenIdsRef.current.has(notification.id);
      seenIdsRef.current.add(notification.id);
      setNotifications((prev) => {
        if (prev.some((n) => n.id === notification.id)) return prev;
        return [notification, ...prev];
      });
      if (isNew) {
        triggerAlert(notification);
      }
    };

    const onConnect = () => {
      void fetchMine(true);
    };

    const onOnline = () => {
      void fetchMine(true);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void fetchMine(true);
      }
    };

    socket.on('notification:new', onNew);
    socket.on('connect', onConnect);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);

    // Filet de sécurité si le WebSocket est temporairement coupé sur réseau mobile instable
    const fallbackTimer = window.setInterval(() => {
      if (!socket.connected) {
        void fetchMine(true);
      }
    }, 45_000);

    return () => {
      socket.off('notification:new', onNew);
      socket.off('connect', onConnect);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(fallbackTimer);
    };
  }, [fetchMine, triggerAlert, user?.id]);

  const unreadCount = notifications.filter((n) => !n.isRead).length;

  // Mise à jour du badge applicatif & du titre de l'onglet
  useEffect(() => {
    if (typeof document !== 'undefined') {
      const base = baseTitleRef.current.replace(/^\(\d+\+?\)\s*/, '');
      document.title = unreadCount > 0 ? `(${unreadCount > 99 ? '99+' : unreadCount}) ${base}` : base;
    }
    try {
      const nav = navigator as Navigator & {
        setAppBadge?: (count?: number) => Promise<void>;
        clearAppBadge?: () => Promise<void>;
      };
      if (unreadCount > 0 && typeof nav.setAppBadge === 'function') {
        nav.setAppBadge(unreadCount).catch(() => {});
      } else if (unreadCount === 0 && typeof nav.clearAppBadge === 'function') {
        nav.clearAppBadge().catch(() => {});
      }
    } catch {
      // ignore badge API errors
    }
  }, [unreadCount]);

  const toggleSound = useCallback(() => {
    setSoundEnabled((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SOUND_PREF_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      if (next) {
        ensureAudioContext();
      }
      return next;
    });
  }, [ensureAudioContext]);

  const requestBrowserPermission = useCallback(async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setBrowserPermission('unsupported');
      return 'unsupported' as const;
    }
    ensureAudioContext();
    try {
      const perm = await Notification.requestPermission();
      setBrowserPermission(perm);
      return perm;
    } catch {
      return Notification.permission;
    }
  }, [ensureAudioContext]);

  const testAlarm = useCallback(() => {
    ensureAudioContext();
    const prev = soundEnabledRef.current;
    soundEnabledRef.current = true;
    playAlarmTone(true);
    soundEnabledRef.current = prev;
    try {
      navigator.vibrate?.([200, 80, 200]);
    } catch {
      // ignore
    }
    const demo: AppNotification = {
      id: `test-${Date.now()}`,
      type: 'order.created',
      title: 'Test d’alarme ZandoGo',
      body: 'Les alertes sonores et visuelles fonctionnent correctement sur cet appareil.',
      isRead: true,
      createdAt: new Date().toISOString(),
    };
    void showSystemNotification(demo);
    setToasts((list) => [demo, ...list].slice(0, 4));
    setTimeout(() => {
      setToasts((list) => list.filter((t) => t.id !== demo.id));
    }, 5000);
  }, [ensureAudioContext, playAlarmTone, showSystemNotification]);

  const markRead = useCallback(async (notification: AppNotification) => {
    if (notification.isRead || notification.id.startsWith('test-')) return;
    setNotifications((prev) => prev.map((n) => (n.id === notification.id ? { ...n, isRead: true } : n)));
    await api.patch(`/notifications/${notification.id}/read`).catch(() => {});
  }, []);

  const markAllRead = useCallback(async () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    await api.patch('/notifications/read-all').catch(() => {});
  }, []);

  return (
    <NotificationsContext.Provider
      value={{
        notifications,
        unreadCount,
        soundEnabled,
        browserPermission,
        toggleSound,
        requestBrowserPermission,
        testAlarm,
        markRead,
        markAllRead,
        refresh: () => fetchMine(false),
      }}
    >
      {children}

      {/* Bannières d'alerte temps réel (type SMS / notification app) */}
      {toasts.length > 0 && (
        <div
          aria-live="assertive"
          className="fixed left-3 right-3 top-3 z-[70] flex flex-col gap-2 pointer-events-none sm:left-auto sm:right-4 sm:top-4 sm:w-96"
        >
          {toasts.map((t) => {
            const urgent = isUrgentNotification(t.type);
            return (
              <div
                key={t.id}
                onClick={() => {
                  void markRead(t);
                  setToasts((prev) => prev.filter((item) => item.id !== t.id));
                }}
                className={`pointer-events-auto flex items-start gap-2.5 rounded-card border p-3 shadow-2xl backdrop-blur cursor-pointer transition ${
                  urgent
                    ? 'border-safran/60 bg-nuit/95 text-brume'
                    : 'border-encre/15 bg-white/95 text-nuit'
                }`}
              >
                <span
                  className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full ${
                    urgent ? 'bg-safran text-nuit' : 'bg-seve/15 text-seve'
                  }`}
                >
                  <Bell className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-display font-bold leading-snug">{t.title}</p>
                  <p
                    className={`mt-0.5 text-[11px] leading-snug break-words ${
                      urgent ? 'text-brume/85' : 'text-encre/70'
                    }`}
                  >
                    {t.body}
                  </p>
                  {(() => {
                    const pickupUrl = safeGoogleMapsUrl(t.data?.pickupRouteUrl);
                    const dropoffUrl = safeGoogleMapsUrl(t.data?.dropoffRouteUrl);
                    const routeUrl = pickupUrl || dropoffUrl;
                    if (!routeUrl) return null;
                    return (
                      <a
                        href={routeUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        onClick={(e) => {
                          e.stopPropagation();
                          void markRead(t);
                        }}
                        className="mt-2 inline-flex items-center gap-1 rounded-card bg-seve px-2.5 py-1 text-[11px] font-display font-bold text-white hover:bg-seve/90 transition"
                      >
                        {pickupUrl ? 'Itinéraire vers la boutique ↗' : 'Itinéraire client ↗'}
                      </a>
                    );
                  })()}
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setToasts((prev) => prev.filter((item) => item.id !== t.id));
                  }}
                  className={`rounded p-1 transition ${
                    urgent ? 'text-brume/60 hover:text-brume' : 'text-encre/40 hover:text-nuit'
                  }`}
                  aria-label="Fermer l’alerte"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </NotificationsContext.Provider>
  );
}
