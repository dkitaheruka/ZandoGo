import { useEffect, useState } from 'react';
import { WifiOff } from 'lucide-react';

export function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}

export function OfflineIndicator() {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] left-3 z-40 flex max-w-[calc(100vw-5.25rem)] items-center gap-2 rounded-card border border-safran/40 bg-nuit px-3 py-2 text-[11px] font-display font-semibold text-safran shadow-xl lg:bottom-4 lg:left-4 lg:max-w-sm lg:px-3.5 lg:text-xs"
    >
      <WifiOff className="w-3.5 h-3.5 shrink-0 animate-pulse" />
      <span className="truncate">Mode hors connexion — Données en cache affichées</span>
    </div>
  );
}
