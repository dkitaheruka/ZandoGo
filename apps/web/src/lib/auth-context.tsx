import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, getAccessToken, onAccessTokenChanged, refreshAccessToken, setAccessToken } from './api';
import type { User } from './types';

interface RegisterResult {
  verificationPending?: boolean;
  devOtpPreview?: string;
  verificationDelivery?: {
    channel: string;
    sent: boolean;
    status: string;
    provider?: string;
    message?: string;
  };
}

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  refreshUser: () => Promise<void>;
  login: (identifier: { email: string } | { phone: string }, password: string) => Promise<void>;
  loginWithGoogle: (credential: string) => Promise<void>;
  register: (data: RegisterPayload) => Promise<RegisterResult>;
  logout: () => Promise<void>;
}

interface RegisterPayload {
  fullName: string;
  email?: string;
  phone?: string;
  password: string;
  preferredCurrency?: 'USD' | 'CDF';
}

const AuthContext = createContext<AuthContextValue | null>(null);

async function loadCurrentUser() {
  const { data } = await api.get<User>('/users/me');
  if (!data || typeof data !== 'object' || !Array.isArray(data.roles)) {
    throw new Error('Réponse utilisateur invalide.');
  }
  return data;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const lastRefreshAtRef = useRef<number>(0);

  const establishSession = useCallback(async (token: string) => {
    setAccessToken(token);
    try {
      const currentUser = await loadCurrentUser();
      lastRefreshAtRef.current = Date.now();
      setUser(currentUser);
    } catch (error) {
      setAccessToken(null);
      throw error;
    }
  }, []);

  const refreshSession = useCallback(async (): Promise<{ ok: boolean; unauthorized: boolean }> => {
    const result = await refreshAccessToken();
    if (!result.token) {
      if (result.unauthorized) {
        setUser(null);
      }
      return { ok: false, unauthorized: result.unauthorized };
    }
    try {
      const currentUser = await loadCurrentUser();
      lastRefreshAtRef.current = Date.now();
      setUser(currentUser);
      return { ok: true, unauthorized: false };
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 401 || status === 403) {
        setAccessToken(null);
        setUser(null);
        return { ok: false, unauthorized: true };
      }
      return { ok: false, unauthorized: false };
    }
  }, []);

  useEffect(() => {
    let active = true;
    let retryTimer: number | undefined;

    (async () => {
      const firstAttempt = await refreshSession();
      if (!active) return;
      if (!firstAttempt.ok && !firstAttempt.unauthorized) {
        // Nouvelle tentative automatique en cas de démarrage à froid API ou coupure réseau mobile brève
        await new Promise<void>((resolve) => {
          retryTimer = window.setTimeout(resolve, 1500);
        });
        if (!active) return;
        await refreshSession();
      }
      if (active) setLoading(false);
    })();

    return () => {
      active = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [refreshSession]);

  // Maintien silencieux de la session tant que l'utilisateur ne se déconnecte pas
  useEffect(() => {
    if (!user) return;
    const REFRESH_INTERVAL_MS = 10 * 60 * 1000;
    const MIN_RESUME_GAP_MS = 5 * 60 * 1000;

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshSession();
      }
    }, REFRESH_INTERVAL_MS);

    const handleResume = () => {
      if (document.visibilityState !== 'visible') return;
      if (!getAccessToken() || Date.now() - lastRefreshAtRef.current >= MIN_RESUME_GAP_MS) {
        void refreshSession();
      }
    };
    const handleOnline = () => {
      void refreshSession();
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);
    window.addEventListener('online', handleOnline);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('online', handleOnline);
    };
  }, [user, refreshSession]);

  useEffect(() => {
    const unsubscribe = onAccessTokenChanged((token) => {
      if (!token) setUser(null);
    });
    return unsubscribe;
  }, []);

  const login = useCallback(
    async (identifier: { email: string } | { phone: string }, password: string) => {
      const { data } = await api.post<{ accessToken: string }>('/auth/login', {
        ...identifier,
        password,
      });
      await establishSession(data.accessToken);
    },
    [establishSession],
  );

  const loginWithGoogle = useCallback(
    async (credential: string) => {
      const { data } = await api.post<{ accessToken: string }>('/auth/google', { credential });
      await establishSession(data.accessToken);
    },
    [establishSession],
  );

  const refreshUser = useCallback(async () => {
    if (!getAccessToken()) return;
    const currentUser = await loadCurrentUser();
    setUser(currentUser);
  }, []);

  const register = useCallback(
    async (payload: RegisterPayload): Promise<RegisterResult> => {
      const { data } = await api.post<{
        accessToken: string;
        verificationPending?: boolean;
        devOtpPreview?: string;
        verificationDelivery?: RegisterResult['verificationDelivery'];
      }>('/auth/register', payload);
      await establishSession(data.accessToken);
      return {
        verificationPending: data.verificationPending,
        devOtpPreview: data.devOtpPreview,
        verificationDelivery: data.verificationDelivery,
      };
    },
    [establishSession],
  );

  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout', {}, { headers: { 'X-Requested-With': 'XMLHttpRequest' } });
    } finally {
      lastRefreshAtRef.current = 0;
      setAccessToken(null);
      setUser(null);
    }
  }, []);

  const value = useMemo(
    () => ({ user, loading, login, loginWithGoogle, register, logout, refreshUser }),
    [user, loading, login, loginWithGoogle, register, logout, refreshUser],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth doit être utilisé dans un AuthProvider.');
  return context;
}
