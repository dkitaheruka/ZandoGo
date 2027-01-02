import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import {
  Sparkles,
  X,
  Send,
  RefreshCw,
  Bot,
  Trash2,
} from 'lucide-react';
import { api } from '../lib/api';
import {
  type AiLanguage,
  getPreferredAiLanguage,
  setPreferredAiLanguage,
} from '../lib/ai-preference';
import { useAuth } from '../lib/auth-context';

interface AssistantStatus {
  available: boolean;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
}

const DEFAULT_ASSISTANT_ERROR =
  "L'assistant est momentanément indisponible. Réessayez dans quelques instants.";

function toPublicAssistantError(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_ASSISTANT_ERROR;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_ASSISTANT_ERROR;
  if (/ollama|qwen|gemini|llama|mistral|deepseek|mod[èe]le|cl[ée]\s+(cloud|api|du service)|secrets|serveur|ordinateur|api.?key|configuration ia/i.test(trimmed)) {
    return DEFAULT_ASSISTANT_ERROR;
  }
  return trimmed;
}

export function AssistantWidget() {
  const location = useLocation();
  const { user } = useAuth();

  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<AssistantStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [selectedLang, setSelectedLang] = useState<AiLanguage>(() => getPreferredAiLanguage());
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const openAssistant = () => setOpen(true);
    window.addEventListener('zandogo:open-assistant', openAssistant);
    return () => window.removeEventListener('zandogo:open-assistant', openAssistant);
  }, []);

  const roleContext = useMemo<'CLIENT' | 'VENDOR' | 'ADMIN'>(() => {
    if (location.pathname.startsWith('/admin')) return 'ADMIN';
    if (location.pathname.startsWith('/vendor')) return 'VENDOR';
    const isAdmin = Boolean(user?.roles?.some((r) => r.role === 'ADMIN' || r.role === 'SUPER_ADMIN'));
    if (isAdmin && location.pathname === '/') return 'CLIENT';
    return 'CLIENT';
  }, [location.pathname, user]);

  const quickPrompts = useMemo(() => {
    if (roleContext === 'ADMIN') {
      return [
        'Rappelle les règles de blocage de retrait en cas de litige',
        'Comment ajuster les frais de transaction et le retrait immédiat ?',
        'Quelles agences de transport sont actives sur ZandoGo ?',
      ];
    }
    if (roleContext === 'VENDOR') {
      return [
        'Comment fonctionne le décompte de 48h et le retrait immédiat ?',
        'Comment configurer mes tarifs dégressifs et couleurs personnalisées ?',
        'Conseils pour vendre des livres PDF ou trajets de transport',
      ];
    }
    return [
      'Quelles agences de transport desservent Kinshasa ou Bukavu ?',
      'Comment fonctionnent les frais de paiement et le séquestre 48h ?',
      'Quels livres PDF puis-je télécharger directement après paiement ?',
    ];
  }, [roleContext]);

  async function refreshStatus() {
    setStatusLoading(true);
    try {
      const { data } = await api.get<AssistantStatus>('/assistant/status');
      setStatus(data);
    } catch {
      setStatus(null);
    } finally {
      setStatusLoading(false);
    }
  }

  async function loadPersistedHistory() {
    if (!user) return;
    setHistoryLoading(true);
    try {
      const { data } = await api.get<{ messages?: ChatMessage[] }>(
        `/assistant/history?roleContext=${encodeURIComponent(roleContext)}`,
      );
      if (Array.isArray(data?.messages)) {
        setMessages(data.messages);
      }
    } catch {
      // Keep local messages if history endpoint fails silently
    } finally {
      setHistoryLoading(false);
    }
  }

  async function clearConversation() {
    setError(null);
    setMessages([]);
    if (user) {
      try {
        await api.delete(`/assistant/history?roleContext=${encodeURIComponent(roleContext)}`);
      } catch {
        // Ignore network failure after clearing local view
      }
    }
  }

  useEffect(() => {
    if (open) {
      refreshStatus();
      if (user) {
        loadPersistedHistory();
      }
    }
  }, [open, user?.id, roleContext]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, sending]);

  async function sendMessage(text: string) {
    const trimmed = text.trim();
    if (!trimmed || sending) return;

    setError(null);
    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: trimmed,
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setInput('');
    setSending(true);

    try {
      const { data } = await api.post<{ reply: string }>(
        '/assistant/chat',
        {
          message: trimmed,
          history: messages.slice(-8).map((m) => ({ role: m.role, content: m.content })),
          roleContext,
          currentRoute: location.pathname,
          language: selectedLang,
        },
      );

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: data.reply,
        },
      ]);
      refreshStatus();
    } catch (err: any) {
      setError(toPublicAssistantError(err?.response?.data?.message));
    } finally {
      setSending(false);
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    sendMessage(input);
  }

  return (
    <>
      {/* Floating icon-only launcher button (hidden on /chat to keep the composer unobstructed) */}
      {!open && !location.pathname.startsWith('/chat') && (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom))] right-3 z-40 inline-flex h-12 w-12 items-center justify-center rounded-full border border-safran/45 bg-nuit text-safran shadow-xl transition-transform hover:-translate-y-0.5 hover:bg-nuit/95 active:scale-95 lg:bottom-5 lg:right-5"
          aria-label="Ouvrir l'Assistant IA ZandoGo"
          title="Assistant IA ZandoGo"
          aria-expanded={open}
        >
          <Sparkles className="h-5 w-5 shrink-0" />
        </button>
      )}

      {/* Assistant drawer */}
      {open && (
        <div
          className="fixed inset-x-2 top-[calc(4.5rem+env(safe-area-inset-top))] bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-50 flex min-h-0 flex-col overflow-hidden rounded-card border border-encre/15 bg-white text-encre shadow-2xl sm:left-auto sm:right-4 sm:w-[400px] lg:bottom-5 lg:right-5 lg:top-auto lg:max-h-[82vh]"
          role="dialog"
          aria-label="Assistant IA ZandoGo"
          aria-modal="true"
        >
          {/* Header */}
          <div className="bg-nuit text-white px-4 py-3.5 border-b border-white/10">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="h-8 w-8 rounded-card bg-safran text-nuit flex items-center justify-center shrink-0">
                  <Bot className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <p className="font-display font-bold text-sm text-white truncate">
                    Assistant IA ZandoGo
                  </p>
                  <p className="text-[10px] text-brume/65 truncate">
                    Mode {roleContext === 'ADMIN' ? 'Super Admin' : roleContext === 'VENDOR' ? 'Vendeur' : 'Client RDC'}
                    {user ? ' · Historique sauvegardé' : ' · Session visiteur'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1">
                {messages.length > 0 && (
                  <button
                    type="button"
                    onClick={clearConversation}
                    title="Effacer la conversation"
                    aria-label="Effacer la conversation"
                    className="p-1.5 rounded-lg text-brume/70 hover:text-wax hover:bg-white/10 transition"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => refreshStatus()}
                  disabled={statusLoading || historyLoading}
                  title="Vérifier la disponibilité de l’assistant"
                  className="p-1.5 rounded-lg text-brume/70 hover:text-safran hover:bg-white/10 transition disabled:opacity-40"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${statusLoading || historyLoading ? 'animate-spin' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  title="Fermer l'assistant"
                  className="p-1.5 rounded-lg text-brume/70 hover:text-white hover:bg-white/10 transition"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Detected Engine Status Strip */}
            <div className="mt-2.5 pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className={status?.available ? 'text-seve' : 'text-brume/70'}>
                {statusLoading ? 'Connexion…' : status?.available ? 'Assistant disponible' : 'Assistant momentanément indisponible'}
              </span>

              <div className="flex items-center gap-1.5 flex-wrap">
                <input
                  value={selectedLang}
                  onChange={(e) => {
                    const nextLang = e.target.value.slice(0, 80) as AiLanguage;
                    setSelectedLang(nextLang);
                    setPreferredAiLanguage(nextLang);
                  }}
                  placeholder="Auto / Français / العربية…"
                  title="Saisissez la langue de réponse souhaitée"
                  aria-label="Langue de réponse de l'assistant (toutes langues)"
                  className="w-36 rounded bg-white/10 border border-white/15 px-2 py-1 text-[10px] text-brume placeholder:text-brume/45 outline-none focus:border-safran"
                />

              </div>
            </div>
          </div>

          {/* Messages */}
          <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain bg-brume/35 p-3 sm:min-h-[240px] sm:max-h-[420px] sm:p-4">
            {messages.length === 0 ? (
              <div className="space-y-3">
                <div className="p-3 rounded-card bg-white border border-encre/10 text-xs text-encre/80 leading-relaxed">
                  Bonjour ! Je peux vous aider à trouver un produit, comparer une offre ou comprendre la livraison. Choisissez une langue ci-dessus ou laissez « auto » pour suivre la langue de votre message.
                </div>
                <div className="space-y-1.5">
                  {quickPrompts.map((qp) => (
                    <button
                      key={qp}
                      type="button"
                      onClick={() => sendMessage(qp)}
                      className="w-full text-left px-3 py-2 rounded-card bg-white hover:bg-safran/15 border border-encre/10 hover:border-safran/50 text-[11px] font-medium text-nuit transition"
                    >
                      {qp}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
                >
                  <div
                    dir="auto"
                    className={`max-w-[88%] rounded-card px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap ${
                      m.role === 'user'
                        ? 'bg-nuit text-brume font-medium'
                        : 'bg-white border border-encre/10 text-encre shadow-2xs'
                    }`}
                  >
                    {m.content}
                  </div>
                </div>
              ))
            )}

            {sending && (
              <div className="flex items-start">
                <div className="rounded-card bg-white border border-encre/10 px-3.5 py-2.5 text-xs text-encre/60 font-medium">
                  Réflexion en cours…
                </div>
              </div>
            )}

            {error && (
              <div className="p-3 rounded-card bg-wax/10 border border-wax/30 text-[11px] text-wax font-medium">
                {error}
              </div>
            )}
          </div>

          {/* Input */}
          <form onSubmit={handleSubmit} className="p-3 bg-white border-t border-encre/10 flex items-center gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Posez votre question ZandoGo…"
              className="min-h-11 flex-1 rounded-card border border-encre/20 bg-brume/30 px-3 py-2 text-base text-encre outline-none focus:border-seve sm:text-xs"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-card bg-seve p-2.5 text-white transition hover:bg-seve/90 disabled:opacity-50"
              aria-label="Envoyer"
            >
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
