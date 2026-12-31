import { useEffect, useState } from 'react';
import { isAxiosError } from 'axios';
import {
  Megaphone,
  Sparkles,
  Send,
  Users,
  Store,
  Truck,
  Globe,
  CheckCircle2,
  RefreshCw,
  MessageSquare,
  Bell,
  AlertCircle,
} from 'lucide-react';
import { AdminLayout } from '../../components/admin/AdminLayout';
import { api } from '../../lib/api';

type BroadcastAudience = 'ALL_VENDORS' | 'ALL_CUSTOMERS' | 'ALL_DELIVERY' | 'ALL_USERS';
type BroadcastTone = 'WARM' | 'MOTIVATING' | 'PROMOTIONAL' | 'FORMAL' | 'CONCISE';

interface AudienceSummary {
  count: number;
  withPhoneCount: number;
}

type AudiencesMap = Record<BroadcastAudience, AudienceSummary>;

interface DraftVariant {
  angle: string;
  title: string;
  body: string;
}

interface BroadcastHistoryItem {
  id: string;
  createdAt: string;
  actorName: string;
  audience?: BroadcastAudience;
  title?: string;
  body?: string;
  recipientCount?: number;
  variantsCount?: number;
  aiUsed?: boolean;
  actionRoute?: string | null;
  smsRequested?: boolean;
  smsSentCount?: number;
  smsSummary?: string;
}

const AUDIENCE_META: Array<{
  id: BroadcastAudience;
  label: string;
  description: string;
  icon: typeof Users;
}> = [
  {
    id: 'ALL_VENDORS',
    label: 'Tous les vendeurs',
    description: 'Propriétaires et collaborateurs des boutiques actives.',
    icon: Store,
  },
  {
    id: 'ALL_CUSTOMERS',
    label: 'Tous les clients',
    description: 'Utilisateurs clients inscrits et actifs sur ZandoGo.',
    icon: Users,
  },
  {
    id: 'ALL_DELIVERY',
    label: 'Tous les livreurs',
    description: 'Coursiers et agents de livraison partenaires.',
    icon: Truck,
  },
  {
    id: 'ALL_USERS',
    label: 'Toute la plateforme',
    description: 'Clients, vendeurs, livreurs et équipes actives.',
    icon: Globe,
  },
];

const AUDIENCE_LABELS: Record<string, string> = {
  ALL_VENDORS: 'Vendeurs',
  ALL_CUSTOMERS: 'Clients',
  ALL_DELIVERY: 'Livreurs',
  ALL_USERS: 'Tous',
};

const ROUTE_PRESETS = [
  { value: '', label: 'Aucun lien' },
  { value: '/products', label: 'Catalogue produits (/products)' },
  { value: '/stores', label: 'Boutiques (/stores)' },
  { value: '/orders', label: 'Mes commandes (/orders)' },
  { value: '/vendor', label: 'Espace vendeur (/vendor)' },
  { value: '/delivery', label: 'Espace livreur (/delivery)' },
];

export function AdminBroadcastPage() {
  const [audiences, setAudiences] = useState<AudiencesMap | null>(null);
  const [history, setHistory] = useState<BroadcastHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [audience, setAudience] = useState<BroadcastAudience>('ALL_VENDORS');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [actionRoute, setActionRoute] = useState('');
  const [tone, setTone] = useState<BroadcastTone>('WARM');
  const [language, setLanguage] = useState('français');
  const [varyWithAi, setVaryWithAi] = useState(true);
  const [sendSms, setSendSms] = useState(false);

  // Assistant de rédaction IA
  const [topic, setTopic] = useState('');
  const [generating, setGenerating] = useState(false);
  const [draftVariants, setDraftVariants] = useState<DraftVariant[]>([]);
  const [useAllVariants, setUseAllVariants] = useState(true);
  const [aiError, setAiError] = useState<string | null>(null);

  // Envoi
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendResult, setSendResult] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  async function loadData() {
    setLoading(true);
    try {
      const [audRes, histRes] = await Promise.all([
        api.get<AudiencesMap>('/notifications/admin/audiences'),
        api.get<BroadcastHistoryItem[]>('/notifications/admin/broadcasts'),
      ]);
      setAudiences(audRes.data);
      setHistory(Array.isArray(histRes.data) ? histRes.data : []);
    } catch {
      setHistory([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadData();
  }, []);

  const selectedAudience = audiences?.[audience] ?? { count: 0, withPhoneCount: 0 };

  async function handleGenerateDrafts() {
    const cleanTopic = topic.trim() || `${title.trim()} ${body.trim()}`.trim();
    if (cleanTopic.length < 3) {
      setAiError('Décrivez brièvement le sujet de votre annonce (au moins 3 caractères).');
      return;
    }
    setGenerating(true);
    setAiError(null);
    try {
      const { data } = await api.post<{ variants: DraftVariant[] }>('/assistant/broadcast-draft', {
        audience,
        topic: cleanTopic,
        tone,
        channel: sendSms ? 'both' : 'inapp',
        language,
        variantsCount: 3,
      });
      const variants = data?.variants || [];
      setDraftVariants(variants);
      if (variants.length > 0) {
        setTitle(variants[0].title);
        setBody(variants[0].body);
      }
    } catch (err) {
      const msg = isAxiosError<{ message?: string | string[] }>(err)
        ? err.response?.data?.message
        : undefined;
      setAiError(
        Array.isArray(msg)
          ? msg.join(' ')
          : msg || "Impossible de générer des variantes IA pour l'instant.",
      );
    } finally {
      setGenerating(false);
    }
  }

  async function handleSend() {
    setSending(true);
    setSendError(null);
    setSendResult(null);
    try {
      const payload = {
        audience,
        title: title.trim(),
        body: body.trim(),
        actionRoute: actionRoute.trim() || undefined,
        sendSms,
        varyWithAi: varyWithAi && !(useAllVariants && draftVariants.length > 1),
        tone,
        variants:
          useAllVariants && draftVariants.length > 1
            ? draftVariants.map((v) => ({ title: v.title, body: v.body }))
            : undefined,
      };
      const { data } = await api.post<{
        recipientCount: number;
        variantsCount: number;
        aiUsed: boolean;
        sms: { requested: boolean; sentCount: number; message: string };
      }>('/notifications/admin/broadcast', payload);

      const smsPart = data.sms.requested
        ? ` SMS : ${data.sms.sentCount} envoyé(s) (${data.sms.message}).`
        : '';
      const variantPart =
        data.variantsCount > 1
          ? ` ${data.variantsCount} variantes diffusées en rotation pour éviter les répétitions.`
          : '';
      setSendResult(
        `Annonce envoyée à ${data.recipientCount} destinataire(s).${variantPart}${smsPart}`,
      );
      setConfirmOpen(false);
      setTitle('');
      setBody('');
      setTopic('');
      setDraftVariants([]);
      void loadData();
    } catch (err) {
      const msg = isAxiosError<{ message?: string | string[] }>(err)
        ? err.response?.data?.message
        : undefined;
      setSendError(
        Array.isArray(msg)
          ? msg.join(' ')
          : msg || "Échec de l'envoi de l'annonce.",
      );
    } finally {
      setSending(false);
    }
  }

  const canSubmit = title.trim().length >= 2 && body.trim().length >= 4 && !sending;

  return (
    <AdminLayout>
      <div className="space-y-6 max-w-6xl">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs uppercase font-display font-semibold tracking-wider text-safran flex items-center gap-1.5">
              <Megaphone className="w-3.5 h-3.5" />
              <span>Communication groupée</span>
            </p>
            <h1 className="mt-1 font-display text-2xl font-bold text-white tracking-tight">
              Annonces &amp; Diffusion (Vendeurs &amp; Clients)
            </h1>
            <p className="mt-1 text-xs text-brume/70">
              Envoyez un message ciblé à tous vos vendeurs, tous vos clients ou toute la plateforme, avec rédaction et variantes IA pour éviter les répétitions.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex items-center gap-2 rounded-card bg-white/10 hover:bg-white/15 border border-white/15 px-3.5 py-2 text-xs font-display font-semibold text-brume transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Actualiser</span>
          </button>
        </div>

        {/* Audience Selection Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {AUDIENCE_META.map((item) => {
            const Icon = item.icon;
            const active = audience === item.id;
            const info = audiences?.[item.id] ?? { count: 0, withPhoneCount: 0 };
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setAudience(item.id);
                  setConfirmOpen(false);
                }}
                className={`text-left p-4 rounded-card border transition ${
                  active
                    ? 'bg-seve/20 border-seve text-white shadow-sm'
                    : 'bg-nuit/60 border-white/10 text-brume/80 hover:border-white/25'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <Icon className={`w-4 h-4 ${active ? 'text-safran' : 'text-brume/60'}`} />
                  <span className="font-display font-bold text-lg tabular-nums text-white">
                    {loading ? '…' : info.count}
                  </span>
                </div>
                <p className="mt-2 font-display font-semibold text-xs text-white">{item.label}</p>
                <p className="mt-0.5 text-[11px] text-brume/60 leading-snug">{item.description}</p>
                <p className="mt-1.5 text-[10px] font-mono text-brume/50">
                  {info.withPhoneCount} avec téléphone (SMS)
                </p>
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Main Composer + AI Draft Generator */}
          <div className="lg:col-span-2 space-y-5">
            {/* AI Generator Panel */}
            <div className="rounded-card bg-nuit/60 border border-safran/30 p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display font-bold text-sm text-safran flex items-center gap-1.5">
                    <Sparkles className="w-4 h-4" />
                    <span>Assistant IA — Générer 3 variantes différentes</span>
                  </h2>
                  <p className="text-[11px] text-brume/65 mt-0.5">
                    Décrivez votre idée : l’IA propose 3 formulations distinctes (accroches et angles variés) prêtes à envoyer.
                  </p>
                </div>
              </div>

              <textarea
                rows={2}
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="Ex. : Informer nos vendeurs de bien mettre à jour leurs stocks avant le week-end, ou annoncer un nouveau service de livraison rapide..."
                className="w-full rounded-card bg-[#111917] border border-white/15 px-3.5 py-2.5 text-xs text-white placeholder:text-brume/40 outline-none focus:border-safran"
              />

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Ton du message"
                  value={tone}
                  onChange={(e) => setTone(e.target.value as BroadcastTone)}
                  className="rounded-card bg-[#111917] border border-white/15 px-3 py-2 text-xs text-brume outline-none focus:border-safran"
                >
                  <option value="WARM">Ton : Chaleureux</option>
                  <option value="MOTIVATING">Ton : Motivant</option>
                  <option value="PROMOTIONAL">Ton : Promotionnel</option>
                  <option value="FORMAL">Ton : Professionnel</option>
                  <option value="CONCISE">Ton : Ultra-concis</option>
                </select>

                <select
                  aria-label="Langue du message"
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  className="rounded-card bg-[#111917] border border-white/15 px-3 py-2 text-xs text-brume outline-none focus:border-safran"
                >
                  <option value="français">Français</option>
                  <option value="kiswahili">Kiswahili</option>
                  <option value="lingala">Lingala</option>
                  <option value="english">English</option>
                </select>

                <button
                  type="button"
                  onClick={() => void handleGenerateDrafts()}
                  disabled={generating}
                  className="ml-auto inline-flex items-center gap-2 rounded-card bg-safran hover:bg-safran/90 text-nuit font-display font-bold text-xs px-4 py-2 transition disabled:opacity-60"
                >
                  <Sparkles className={`w-3.5 h-3.5 ${generating ? 'animate-spin' : ''}`} />
                  <span>{generating ? 'Rédaction IA…' : 'Générer 3 variantes IA'}</span>
                </button>
              </div>

              {aiError && (
                <p className="text-xs text-wax flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  <span>{aiError}</span>
                </p>
              )}

              {draftVariants.length > 0 && (
                <div className="space-y-2.5 pt-2 border-t border-white/10">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-brume/80">
                      Variantes proposées ({draftVariants.length})
                    </span>
                    <label className="inline-flex items-center gap-2 text-[11px] text-safran cursor-pointer">
                      <input
                        type="checkbox"
                        checked={useAllVariants}
                        onChange={(e) => setUseAllVariants(e.target.checked)}
                        className="accent-safran"
                      />
                      <span>Alterner les {draftVariants.length} variantes entre les destinataires</span>
                    </label>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    {draftVariants.map((variant, idx) => (
                      <button
                        key={`${variant.angle}-${idx}`}
                        type="button"
                        onClick={() => {
                          setTitle(variant.title);
                          setBody(variant.body);
                        }}
                        className={`text-left p-3 rounded-card border transition ${
                          title === variant.title && body === variant.body
                            ? 'border-safran bg-safran/15'
                            : 'border-white/10 bg-[#111917] hover:border-white/25'
                        }`}
                      >
                        <p className="text-[10px] font-mono uppercase tracking-wider text-safran">
                          {variant.angle}
                        </p>
                        <p className="mt-1 text-xs font-display font-bold text-white line-clamp-2">
                          {variant.title}
                        </p>
                        <p className="mt-1 text-[11px] text-brume/70 line-clamp-4">{variant.body}</p>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Final Message Composer */}
            <div className="rounded-card bg-nuit/60 border border-white/10 p-5 space-y-4">
              <h2 className="font-display font-bold text-sm text-white">Message à diffuser</h2>

              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-brume/70 mb-1">
                  Titre de la notification
                </label>
                <input
                  type="text"
                  maxLength={120}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Ex. : Nouveautés sur ZandoGo ce week-end"
                  className="w-full rounded-card bg-[#111917] border border-white/15 px-3.5 py-2.5 text-sm text-white placeholder:text-brume/40 outline-none focus:border-seve"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-semibold uppercase tracking-wider text-brume/70">
                    Contenu du message
                  </label>
                  <span className={`text-[10px] font-mono ${body.length > 155 && sendSms ? 'text-safran' : 'text-brume/50'}`}>
                    {body.length} / {sendSms ? '155 (SMS recommandé)' : '600'}
                  </span>
                </div>
                <textarea
                  rows={4}
                  maxLength={600}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder="Rédigez votre message ou cliquez sur une variante générée par l’IA ci-dessus..."
                  className="w-full rounded-card bg-[#111917] border border-white/15 px-3.5 py-2.5 text-sm text-white placeholder:text-brume/40 outline-none focus:border-seve"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-brume/70 mb-1">
                    Lien d’action (optionnel)
                  </label>
                  <select
                    value={actionRoute}
                    onChange={(e) => setActionRoute(e.target.value)}
                    className="w-full rounded-card bg-[#111917] border border-white/15 px-3 py-2 text-xs text-brume outline-none focus:border-seve"
                  >
                    {ROUTE_PRESETS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-2 pt-1">
                  <label className="flex items-start gap-2 text-xs text-brume/85 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={varyWithAi}
                      onChange={(e) => setVaryWithAi(e.target.checked)}
                      className="mt-0.5 accent-seve"
                    />
                    <span>Diversifier automatiquement le texte par IA entre les destinataires</span>
                  </label>
                  <label className="flex items-start gap-2 text-xs text-brume/85 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={sendSms}
                      onChange={(e) => setSendSms(e.target.checked)}
                      className="mt-0.5 accent-safran"
                    />
                    <span>
                      Envoyer aussi par SMS ({selectedAudience.withPhoneCount} numéro(s))
                    </span>
                  </label>
                </div>
              </div>

              {sendResult && (
                <div className="rounded-card border border-seve/40 bg-seve/15 px-3.5 py-2.5 text-xs text-seve flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{sendResult}</span>
                </div>
              )}

              {sendError && (
                <div className="rounded-card border border-wax/40 bg-wax/15 px-3.5 py-2.5 text-xs text-wax flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{sendError}</span>
                </div>
              )}

              {!confirmOpen ? (
                <button
                  type="button"
                  disabled={!canSubmit || selectedAudience.count === 0}
                  onClick={() => {
                    setSendError(null);
                    setSendResult(null);
                    setConfirmOpen(true);
                  }}
                  className="inline-flex items-center justify-center gap-2 w-full rounded-card bg-seve hover:bg-seve/90 text-white font-display font-bold text-sm py-3 transition disabled:opacity-50"
                >
                  <Send className="w-4 h-4" />
                  <span>
                    Préparer l’envoi à {selectedAudience.count} {AUDIENCE_LABELS[audience]?.toLowerCase() || 'destinataire(s)'}
                  </span>
                </button>
              ) : (
                <div className="rounded-card border border-safran/40 bg-safran/10 p-4 space-y-3">
                  <p className="text-xs text-white font-semibold">
                    Confirmer la diffusion à <strong>{selectedAudience.count}</strong> compte(s) ({AUDIENCE_LABELS[audience]})
                    {sendSms ? ` + SMS (${selectedAudience.withPhoneCount})` : ''} ?
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => void handleSend()}
                      className="inline-flex items-center gap-2 rounded-card bg-seve hover:bg-seve/90 text-white font-display font-bold text-xs px-4 py-2 transition disabled:opacity-60"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{sending ? 'Diffusion en cours…' : 'Confirmer et envoyer maintenant'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={sending}
                      onClick={() => setConfirmOpen(false)}
                      className="rounded-card border border-white/20 px-4 py-2 text-xs text-brume/80 hover:text-white transition"
                    >
                      Annuler
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Live Preview & History */}
          <div className="space-y-5">
            <div className="rounded-card bg-nuit/60 border border-white/10 p-5 space-y-3">
              <p className="text-[11px] font-display font-semibold uppercase tracking-wider text-brume/60 flex items-center gap-1.5">
                <Bell className="w-3.5 h-3.5 text-safran" />
                <span>Aperçu notification client / vendeur</span>
              </p>
              <div className="rounded-card bg-white text-nuit p-3.5 border border-encre/10 shadow-sm space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-mono uppercase tracking-wider text-seve font-bold">
                    Annonce ZandoGo
                  </span>
                  <span className="text-[10px] text-encre/45">À l’instant</span>
                </div>
                <p className="text-xs font-display font-bold text-nuit break-words">
                  {title.trim() || 'Titre de votre annonce'}
                </p>
                <p className="text-xs text-encre/75 break-words leading-relaxed">
                  {body.trim() || 'Votre message apparaîtra ici tel que les utilisateurs le recevront dans la cloche de notifications.'}
                </p>
                {actionRoute && (
                  <span className="inline-block mt-1 px-2.5 py-1 rounded-card bg-seve text-white text-[10px] font-display font-bold">
                    Ouvrir
                  </span>
                )}
              </div>
              {sendSms && (
                <div className="rounded-card bg-[#111917] border border-white/10 p-3 text-[11px] text-brume/75 space-y-1">
                  <p className="font-semibold text-safran flex items-center gap-1">
                    <MessageSquare className="w-3 h-3" />
                    <span>Aperçu SMS</span>
                  </p>
                  <p className="break-words font-mono text-[10px] text-brume/85">
                    {`${title.trim() || 'ZandoGo'}: ${body.trim() || 'Votre message'}`.slice(0, 155)}
                  </p>
                </div>
              )}
            </div>

            <div className="rounded-card bg-nuit/60 border border-white/10 p-5 space-y-3">
              <h2 className="font-display font-bold text-sm text-white">Historique des diffusions</h2>
              {history.length === 0 ? (
                <p className="text-xs text-brume/50">Aucune annonce envoyée pour le moment.</p>
              ) : (
                <div className="space-y-2.5 max-h-[26rem] overflow-y-auto pr-1">
                  {history.map((item) => (
                    <div
                      key={item.id}
                      className="rounded-card bg-white/5 border border-white/10 p-3 space-y-1 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[10px] font-mono uppercase tracking-wider text-safran">
                          {AUDIENCE_LABELS[item.audience || ''] || item.audience || 'Diffusion'}
                        </span>
                        <span className="text-[10px] text-brume/50">
                          {new Date(item.createdAt).toLocaleDateString('fr-FR', {
                            day: '2-digit',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      </div>
                      <p className="font-display font-semibold text-white truncate">
                        {item.title || 'Annonce'}
                      </p>
                      <p className="text-[11px] text-brume/65 line-clamp-2">{item.body}</p>
                      <p className="text-[10px] text-brume/50">
                        {item.recipientCount ?? 0} destinataire(s)
                        {item.variantsCount && item.variantsCount > 1
                          ? ` · ${item.variantsCount} variantes IA`
                          : ''}
                        {item.smsRequested ? ` · SMS: ${item.smsSentCount ?? 0}` : ''}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </AdminLayout>
  );
}
