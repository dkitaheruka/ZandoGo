import { FormEvent, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  MessageSquare,
  Handshake,
  Check,
  Send,
  ShieldCheck,
  ArrowRight,
  ArrowLeft,
  Truck,
  ExternalLink,
  MapPin,
  Navigation,
  X,
  Sparkles,
  Languages,
  ImagePlus,
  Camera,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Search,
} from 'lucide-react';
import { api } from '../lib/api';
import { safeGoogleMapsUrl } from '../lib/notification-alerts';
import {
  acceptAttribute,
  compressImageFileWithStats,
  formatCompressionSummary,
  uploadFile,
  validateFile,
  type CompressedImageResult,
} from '../lib/upload';
import {
  AI_LANGUAGES,
  type AiLanguage,
  getPreferredAiLanguage,
  getLanguageTranslation,
  normalizeLanguageKey,
  setPreferredAiLanguage,
} from '../lib/ai-preference';
import { useAuth } from '../lib/auth-context';
import { useUserPresence } from '../lib/presence-context';
import { useStore } from '../lib/store-context';
import { OnlineBadge } from '../components/OnlineBadge';
import { LANGUAGE_SUGGESTIONS } from '../lib/language-suggestions';
import type { ChatMessage, Conversation, NegotiationOffer } from '../lib/types';

interface EnrichedConversation extends Conversation {
  city?: string;
  storeId?: string;
  negotiationId?: string;
}

const QUICK_DESTINATIONS = [
  { label: 'Kinshasa', lat: -4.3217, lng: 15.3125 },
  { label: 'Lubumbashi', lat: -11.6609, lng: 27.4794 },
  { label: 'Goma', lat: -1.6741, lng: 29.2285 },
  { label: 'Bukavu', lat: -2.5083, lng: 28.8608 },
  { label: 'Kisangani', lat: 0.5153, lng: 25.1910 },
  { label: 'Butembo', lat: 0.1416, lng: 29.2912 },
  { label: 'Beni', lat: 0.4911, lng: 29.4731 },
  { label: 'Kolwezi', lat: -10.7148, lng: 25.4667 },
  { label: 'Matadi', lat: -5.8167, lng: 13.4500 },
  { label: 'Bunia', lat: 1.5594, lng: 30.2522 },
  { label: 'Kigali (Rwanda)', lat: -1.9441, lng: 30.0619 },
  { label: 'Bujumbura (Burundi)', lat: -3.3822, lng: 29.3644 },
];

function isGoogleMapsDirectionsUrl(raw?: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return (
      /^\/maps\/dir(?:\/|$)/i.test(parsed.pathname) ||
      parsed.searchParams.has('destination') ||
      parsed.searchParams.has('daddr')
    );
  } catch {
    return /\/maps\/dir(?:\/|\?|$)/i.test(raw) || /[?&](?:destination|daddr)=/i.test(raw);
  }
}

function buildGoogleMapsDirectionsUrl(coords: { lat: number; lng: number }): string {
  return `https://www.google.com/maps/dir/?api=1&destination=${coords.lat},${coords.lng}&travelmode=driving`;
}

function buildGoogleMapsPinUrl(coords: { lat: number; lng: number }): string {
  return `https://www.google.com/maps/search/?api=1&query=${coords.lat},${coords.lng}`;
}

function extractGoogleMapsCoords(raw: string): { lat: number; lng: number } | null {
  const destMatch = raw.match(/[?&](?:destination|daddr)=(-?\d+\.\d+)(?:%2C|,)\s*(-?\d+\.\d+)/i);
  if (destMatch) return { lat: Number(destMatch[1]), lng: Number(destMatch[2]) };
  const placeMatch = raw.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
  if (placeMatch) return { lat: Number(placeMatch[1]), lng: Number(placeMatch[2]) };
  const atMatch = raw.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (atMatch) return { lat: Number(atMatch[1]), lng: Number(atMatch[2]) };
  const qMatch = raw.match(/[?&](?:q|query|ll)=(-?\d+\.\d+)(?:%2C|,)\s*(-?\d+\.\d+)/i);
  if (qMatch) return { lat: Number(qMatch[1]), lng: Number(qMatch[2]) };
  const plainMatch = raw.match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  if (plainMatch) return { lat: Number(plainMatch[1]), lng: Number(plainMatch[2]) };
  return null;
}

function parseGoogleMapsShare(raw: string): { url: string; coords: { lat: number; lng: number }; isDirections: boolean } | null {
  try {
    const url = new URL(raw.trim());
    const allowedHosts = ['google.com', 'www.google.com', 'maps.google.com', 'maps.app.goo.gl', 'goo.gl'];
    if (url.protocol !== 'https:' || !allowedHosts.includes(url.hostname)) return null;
    const coords = extractGoogleMapsCoords(url.href);
    return coords ? { url: url.href, coords, isDirections: isGoogleMapsDirectionsUrl(url.href) } : null;
  } catch {
    return null;
  }
}

interface ResolvedMessageLocation {
  lat?: number;
  lng?: number;
  label: string;
  googleMapsUrl: string;
  distanceKm?: number;
  isDirections: boolean;
}

const URL_IN_TEXT_REGEX = /(https?:\/\/[^\s<>"{}|\\^`[\]]+)/gi;

function extractGoogleMapsUrlFromText(text?: string | null): string | null {
  if (!text) return null;
  const matches = text.match(URL_IN_TEXT_REGEX);
  if (!matches) return null;
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[.,);:!?]+$/, '');
    const safe = safeGoogleMapsUrl(cleaned);
    if (safe) return safe;
  }
  return null;
}

function resolveMessageLocation(m: ChatMessage): ResolvedMessageLocation | null {
  if (m.location) {
    const safe = safeGoogleMapsUrl(m.location.googleMapsUrl);
    if (safe) {
      const isDirections = isGoogleMapsDirectionsUrl(safe);
      return {
        lat: Number.isFinite(m.location.lat) ? m.location.lat : undefined,
        lng: Number.isFinite(m.location.lng) ? m.location.lng : undefined,
        label: m.location.label || (isDirections ? 'Itinéraire partagé' : 'Position partagée'),
        googleMapsUrl: safe,
        distanceKm: m.location.distanceKm,
        isDirections,
      };
    }
  }
  const meta = (m as { metadata?: Record<string, any> | null }).metadata;
  if (meta && meta.kind === 'LOCATION') {
    const safe = safeGoogleMapsUrl(meta.googleMapsUrl);
    if (safe) {
      const isDirections = isGoogleMapsDirectionsUrl(safe);
      return {
        lat: typeof meta.lat === 'number' && Number.isFinite(meta.lat) ? meta.lat : undefined,
        lng: typeof meta.lng === 'number' && Number.isFinite(meta.lng) ? meta.lng : undefined,
        label:
          typeof meta.label === 'string' && meta.label.trim()
            ? meta.label.trim()
            : isDirections
              ? 'Itinéraire partagé'
              : 'Position partagée',
        googleMapsUrl: safe,
        distanceKm: typeof meta.distanceKm === 'number' && Number.isFinite(meta.distanceKm) ? meta.distanceKm : undefined,
        isDirections,
      };
    }
  }
  const extractedUrl = extractGoogleMapsUrlFromText(m.content);
  if (extractedUrl) {
    const coords = extractGoogleMapsCoords(extractedUrl);
    const isDirections = isGoogleMapsDirectionsUrl(extractedUrl);
    return {
      lat: coords?.lat,
      lng: coords?.lng,
      label: isDirections ? 'Itinéraire Google Maps partagé' : 'Position Google Maps partagée',
      googleMapsUrl: extractedUrl,
      isDirections,
    };
  }
  return null;
}

function stripLocationUrlFromText(text: string, url: string, hasStructuredLabel: boolean): string {
  const withoutUrl = text
    .split(url)
    .join('')
    .replace(/\s*[—–-]\s*$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // Si la carte affiche déjà le libellé structuré, on masque le préfixe redondant
  if (hasStructuredLabel && /^(?:Position|Itin[ée]raire) Google Maps partag[ée]e?\s*:?/i.test(withoutUrl)) {
    return '';
  }
  return withoutUrl;
}

function renderTextWithLinks(text: string, mine: boolean) {
  const parts = text.split(URL_IN_TEXT_REGEX);
  return parts.map((part, idx) => {
    if (!/^https?:\/\//i.test(part)) return part;
    const trailing = part.match(/[.,);:!?]+$/)?.[0] ?? '';
    const rawUrl = trailing ? part.slice(0, -trailing.length) : part;
    let safeHref: string | null = null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        safeHref = parsed.href;
      }
    } catch {
      safeHref = null;
    }
    if (!safeHref) return part;
    return (
      <span key={`${idx}-${rawUrl.slice(0, 12)}`}>
        <a
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          className={`underline font-semibold break-all [overflow-wrap:anywhere] ${
            mine ? 'text-safran hover:text-white' : 'text-seve hover:text-nuit'
          }`}
        >
          {rawUrl}
        </a>
        {trailing}
      </span>
    );
  });
}

function getConversationInitials(name?: string | null): string {
  const clean = (name || 'ZG').trim();
  if (!clean) return 'ZG';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

function formatMessageTime(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

function formatConversationTimestamp(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  if (sameDay) return formatMessageTime(iso);
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Hier';
  return date.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });
}

function formatMessageDayLabel(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return "Aujourd'hui";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Hier';
  return date.toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'long',
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  });
}

function formatDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function ChatPage() {
  const { user } = useAuth();
  const { formatPrimaryPrice } = useStore();
  const navigate = useNavigate();
  const location = useLocation();
  const requestedId = (location.state as { conversationId?: string } | null)?.conversationId;

  const [conversations, setConversations] = useState<EnrichedConversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [negotiations, setNegotiations] = useState<NegotiationOffer[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [acceptingNotice, setAcceptingNotice] = useState<string | null>(null);

  // Google Maps Sharing & Delivery Fee Negotiation inside Chat
  const [mapsModalOpen, setMapsModalOpen] = useState(false);
  const [mapsShareMode, setMapsShareMode] = useState<'ROUTE' | 'PIN'>('ROUTE');
  const [mapsUrlInput, setMapsUrlInput] = useState('');
  const [mapsError, setMapsError] = useState<string | null>(null);
  const [deliveryOfferInput, setDeliveryOfferInput] = useState('5');
  const [deliveryBusy, setDeliveryBusy] = useState(false);
  const [suggestingAi, setSuggestingAi] = useState(false);
  const [aiSuggestError, setAiSuggestError] = useState<string | null>(null);
  const [aiLanguage, setAiLanguage] = useState<AiLanguage>(() => getPreferredAiLanguage());
  const [aiLanguageDraft, setAiLanguageDraft] = useState(aiLanguage);
  const [recipientLanguage, setRecipientLanguage] = useState<'auto' | AiLanguage>('auto');
  const [autoTranslateEnabled, setAutoTranslateEnabled] = useState(true);
  const [translatingIds, setTranslatingIds] = useState<Record<string, boolean>>({});
  const [revealedOriginals, setRevealedOriginals] = useState<Record<string, boolean>>({});
  const [pendingPhoto, setPendingPhoto] = useState<{
    file: File;
    name: string;
    previewUrl: string;
    stats: CompressedImageResult;
  } | null>(null);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<string | null>(null);
  const [loadingConversations, setLoadingConversations] = useState(true);
  const [langSettingsOpen, setLangSettingsOpen] = useState(false);
  const [negotiationExpanded, setNegotiationExpanded] = useState(false);
  const [convSearch, setConvSearch] = useState('');

  const bottomRef = useRef<HTMLDivElement>(null);
  const chatPhotoInputRef = useRef<HTMLInputElement>(null);
  const chatCameraInputRef = useRef<HTMLInputElement>(null);

  const langDisplayName = (code?: string) => {
    if (code === 'auto') return 'la langue du message';
    if (code === 'ln') return 'Lingala';
    if (code === 'sw') return 'Kiswahili';
    if (code === 'en') return 'English';
    if (code === 'fr') return 'Français';
    if (code === 'es') return 'Español';
    if (code === 'pt') return 'Português';
    if (code === 'de') return 'Deutsch';
    if (code === 'ar') return 'العربية';
    if (code === 'zh') return '中文';
    return code || 'Français';
  };

  function loadAll() {
    api
      .get<NegotiationOffer[]>('/negotiations')
      .then(({ data }) => setNegotiations(data || []))
      .catch(() => {});

    api
      .get<EnrichedConversation[]>('/chat/conversations')
      .then(({ data }) => {
        if (data && data.length > 0) {
          setConversations(data);
          const requested = requestedId && data.find((c) => c.id === requestedId);
          const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 768;
          setActiveId((prev) => (requested ? requested.id : prev || (isDesktop ? data[0].id : null)));
        }
      })
      .catch(() => {})
      .finally(() => setLoadingConversations(false));
  }

  useEffect(() => {
    loadAll();
  }, [requestedId]);

  useEffect(() => {
    setNegotiationExpanded(false);
    const activeConv = conversations.find((c) => c.id === activeId);
    if (activeConv) {
      setMessages(activeConv.messages || []);
      if (activeConv.deliveryNegotiation) {
        setDeliveryOfferInput(String(activeConv.deliveryNegotiation.proposedFeeUsd));
      }
    }
  }, [activeId, conversations]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  async function handleLanguageChange(next: AiLanguage) {
    const normalized = next.trim().slice(0, 80) || 'auto';
    if (normalized === aiLanguage) {
      setAiLanguageDraft(normalized);
      return;
    }
    setAiLanguage(normalized);
    setAiLanguageDraft(normalized);
    setPreferredAiLanguage(normalized);
    api.patch('/users/me/language', { preferredLanguage: normalized }).catch(() => {});
  }

  async function handleTranslateMessage(msg: ChatMessage, targetLang: AiLanguage = (aiLanguage === 'auto' ? 'fr' : aiLanguage)) {
    if (!msg.content.trim() || translatingIds[msg.id]) return;
    setTranslatingIds((prev) => ({ ...prev, [msg.id]: true }));
    setAiSuggestError(null);
    try {
      const { data } = await api.post<{
        id: string;
        sourceLanguage?: string;
        translations?: Record<string, string>;
        translatedText?: string;
      }>(`/chat/messages/${msg.id}/translate`, {
        targetLanguage: targetLang,
      });

      const patchMsg = (item: ChatMessage): ChatMessage => {
        if (item.id !== msg.id) return item;
        const mergedTranslations = {
          ...(item.translations || {}),
          ...(data.translations || {}),
          ...(data.translatedText && (data.sourceLanguage || item.sourceLanguage) !== targetLang
            ? { [targetLang]: data.translatedText }
            : {}),
        };
        return {
          ...item,
          sourceLanguage: data.sourceLanguage || item.sourceLanguage,
          translations: mergedTranslations,
        };
      };

      setMessages((prev) => prev.map(patchMsg));
      setConversations((prev) =>
        prev.map((c) => (c.id === msg.conversationId ? { ...c, messages: (c.messages || []).map(patchMsg) } : c)),
      );
    } catch (err: any) {
      setAiSuggestError(
        err?.response?.data?.message ||
          "Traduction momentanément indisponible. Réessayez dans quelques instants.",
      );
    } finally {
      setTranslatingIds((prev) => ({ ...prev, [msg.id]: false }));
    }
  }

  async function handleChatPhotoSelect(e: React.ChangeEvent<HTMLInputElement>) {
    setPhotoError(null);
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const validationMsg = validateFile(file, 'CHAT_IMAGE');
    if (validationMsg) {
      setPhotoError(validationMsg);
      return;
    }

    try {
      const { file: optimizedFile, stats } = await compressImageFileWithStats(file);
      setPendingPhoto({ file: optimizedFile, name: optimizedFile.name, previewUrl: stats.dataUrl, stats });
    } catch (err: any) {
      setPhotoError(err?.message || 'Impossible de charger cette photo.');
    }
  }

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    const content = draft.trim();
    const photoToSend = pendingPhoto;
    if ((!content && !photoToSend) || !activeId || sending) return;

    const tempId = `m-${Date.now()}`;
    const optimisticMsg: ChatMessage = {
      id: tempId,
      conversationId: activeId,
      senderId: user?.id || 'usr-1',
      content,
      attachmentUrl: photoToSend?.previewUrl || undefined,
      sourceLanguage: aiLanguage,
      createdAt: new Date().toISOString(),
    };

    setMessages((prev) => [...prev, optimisticMsg]);
    setConversations((prev) =>
      prev.map((c) => (c.id === activeId ? { ...c, messages: [...(c.messages || []), optimisticMsg] } : c)),
    );
    setDraft('');
    setPendingPhoto(null);
    setPhotoError(null);
    setSending(true);
    try {
      let attachmentUrl: string | undefined;
      if (photoToSend) {
        if (import.meta.env.VITE_API_URL) {
          attachmentUrl = await uploadFile(photoToSend.file, 'CHAT_IMAGE');
        } else {
          attachmentUrl = photoToSend.previewUrl;
        }
      }

      const { data: savedMsg } = await api.post<ChatMessage>(`/chat/conversations/${activeId}/messages`, {
        content,
        attachmentUrl,
        senderLanguage: aiLanguage,
        targetLanguage: recipientLanguage,
        autoTranslate: autoTranslateEnabled,
      });
      if (savedMsg && savedMsg.id) {
        const replaceTemp = (list: ChatMessage[]) =>
          list.map((item) => (item.id === tempId ? { ...optimisticMsg, ...savedMsg } : item));
        setMessages(replaceTemp);
        setConversations((prev) =>
          prev.map((c) => (c.id === activeId ? { ...c, messages: replaceTemp(c.messages || []) } : c)),
        );
      }
    } catch (err: any) {
      setPhotoError(
        err?.response?.data?.message || err?.message || "Échec de l'envoi du message ou de la photo.",
      );
      setMessages((prev) => prev.filter((item) => item.id !== tempId));
      setConversations((prev) =>
        prev.map((c) =>
          c.id === activeId ? { ...c, messages: (c.messages || []).filter((item) => item.id !== tempId) } : c,
        ),
      );
      if (content) setDraft(content);
      if (photoToSend) setPendingPhoto(photoToSend);
    } finally {
      setSending(false);
    }
  }

  async function handleAcceptNegotiatedQuote(neg: NegotiationOffer) {
    setAcceptingNotice('Validation du prix convenu et ajout au panier…');
    try {
      await api.post(`/negotiations/${neg.id}/accept`);
      setAcceptingNotice('Offre spéciale ajoutée au panier avec le tarif négocié !');
      setTimeout(() => {
        navigate('/cart');
      }, 1000);
    } catch (err: any) {
      const apiMsg = err?.response?.data?.message;
      setAcceptingNotice(
        Array.isArray(apiMsg) ? apiMsg.join(' ') : apiMsg || 'Erreur lors de la validation.',
      );
    }
  }

  async function handleSendLocation(
    coords: { lat: number; lng: number },
    label: string,
    customUrl?: string,
    mode: 'ROUTE' | 'PIN' = mapsShareMode,
  ) {
    if (!activeId) return;
    setDeliveryBusy(true);
    setMapsError(null);
    try {
      const googleMapsUrl =
        customUrl && customUrl.startsWith('https://')
          ? customUrl
          : mode === 'ROUTE'
            ? buildGoogleMapsDirectionsUrl(coords)
            : buildGoogleMapsPinUrl(coords);
      const isDirections = isGoogleMapsDirectionsUrl(googleMapsUrl);
      const { data } = await api.post(`/chat/conversations/${activeId}/location`, {
        lat: coords.lat,
        lng: coords.lng,
        label,
        googleMapsUrl,
      });
      setConversations((prev) =>
        prev.map((c) =>
          c.id === activeId
            ? {
                ...c,
                clientLocation: data.location,
                distanceKm: data.distanceKm,
                messages: [...(c.messages || []), data.message],
              }
            : c,
        ),
      );
      setMapsModalOpen(false);
      setMapsUrlInput('');
      setAcceptingNotice(
        data.distanceKm !== null && data.distanceKm !== undefined
          ? `${isDirections ? 'Itinéraire partagé' : 'Position partagée'} (${data.distanceKm} km du point de retrait).`
          : `${isDirections ? 'Itinéraire partagé' : 'Position partagée'} dans la conversation.`,
      );
    } catch (error: any) {
      setMapsError(error?.response?.data?.message || 'Impossible de partager ce point. Vérifiez la connexion et réessayez.');
    } finally {
      setDeliveryBusy(false);
    }
  }

  async function handleDeliveryOffer(action: 'PROPOSE' | 'ACCEPT') {
    if (!activeId) return;
    const feeUsd = Math.max(0, Number(deliveryOfferInput) || 0);
    setDeliveryBusy(true);
    try {
      const { data } = await api.post(`/chat/conversations/${activeId}/delivery-offer`, {
        action,
        feeUsd,
      });
      setConversations((prev) =>
        prev.map((c) =>
          c.id === activeId
            ? {
                ...c,
                deliveryNegotiation: data.deliveryNegotiation,
                messages: [...(c.messages || []), data.message],
              }
            : c,
        ),
      );
      setAcceptingNotice(
        action === 'ACCEPT'
          ? `Tarif livraison validé à $${feeUsd.toFixed(2)} ! Vous pouvez maintenant payer la commande.`
          : `Offre de $${feeUsd.toFixed(2)} envoyée au livreur.`,
      );
    } catch (err) {
      const apiMessage = (err as { response?: { data?: { message?: string | string[] } } }).response?.data
        ?.message;
      setAcceptingNotice(
        Array.isArray(apiMessage)
          ? apiMessage.join(' ')
          : apiMessage || 'Impossible de mettre à jour le tarif de livraison.',
      );
    } finally {
      setDeliveryBusy(false);
    }
  }

  async function handleSuggestReply() {
    if (!activeConv || suggestingAi) return;
    setSuggestingAi(true);
    setAiSuggestError(null);
    try {
      const { data } = await api.post<{ suggestion: string }>(
        '/assistant/suggest-reply',
        {
          conversationTitle: activeConv.storeName,
          productTitle: activeConv.productTitle,
          productPriceUsd: activeConv.productPriceUsd,
          distanceKm: activeConv.distanceKm,
          conversationType: activeConv.type,
          hasClientLocation: Boolean(activeConv.clientLocation),
          deliveryProposedFeeUsd: activeConv.deliveryNegotiation?.proposedFeeUsd,
          messages: messages.slice(-6).map((m) => {
            const mine = m.senderId === user?.id || m.senderId === 'usr-me' || m.senderId === 'usr-1';
            return {
              sender: mine ? 'Moi' : activeConv.storeName || 'Interlocuteur',
              content: m.content,
            };
          }),
          language: aiLanguage,
        },
      );
      setDraft(data.suggestion);
      setAcceptingNotice('Suggestion prête. Relisez ou modifiez avant de l’envoyer.');
    } catch (err: any) {
      setAiSuggestError(
        err?.response?.data?.message ||
          "Suggestion momentanément indisponible. Réessayez dans quelques instants.",
      );
    } finally {
      setSuggestingAi(false);
    }
  }

  const getUserPresence = useUserPresence(conversations.map((c) => c.otherUserId));

  const activeConv = conversations.find((c) => c.id === activeId);
  const activeInterlocutorPresence = activeConv?.otherUserId
    ? getUserPresence(activeConv.otherUserId)
    : undefined;
  const activeIsOnline = activeInterlocutorPresence?.isOnline ?? activeConv?.otherUserOnline ?? false;
  const activeLastSeenAt =
    activeInterlocutorPresence?.lastSeenAt ?? activeConv?.otherUserLastSeenAt ?? null;
  const activeNegotiation =
    negotiations.find((n) => n.id === activeConv?.negotiationId) ||
    negotiations.find(
      (n) =>
        activeConv?.type === 'CUSTOMER_VENDOR' &&
        ((activeConv?.productId && n.productId === activeConv.productId) ||
          (activeConv?.storeId && n.storeId === activeConv.storeId)),
    );

  const initials = getConversationInitials(activeConv?.storeName);
  const safeClientLocationUrl = activeConv?.clientLocation?.googleMapsUrl
    ? safeGoogleMapsUrl(activeConv.clientLocation.googleMapsUrl)
    : null;
  const normalizedConvSearch = convSearch.trim().toLowerCase();
  const visibleConversations = normalizedConvSearch
    ? conversations.filter((c) => {
        const haystack = [
          c.storeName,
          c.city,
          c.productTitle,
          c.type === 'CUSTOMER_DELIVERY' ? 'livreur livraison' : 'vendeur',
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(normalizedConvSearch);
      })
    : conversations;

  return (
    <div className="flex h-full min-h-0 w-full flex-1 overflow-hidden bg-white">
      {/* Left: Conversations Sidebar */}
      <aside
        aria-label="Liste des conversations"
        className={`${
          activeConv ? 'hidden' : 'flex'
        } min-h-0 w-full shrink-0 flex-col bg-white md:flex md:w-[310px] md:border-r md:border-encre/10 lg:w-[340px]`}
      >
        <div className="shrink-0 space-y-2 border-b border-encre/10 px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-2 min-w-0">
              <h1 className="font-display text-base font-extrabold tracking-tight text-nuit">
                Messages
              </h1>
              <span className="text-xs font-medium text-encre/45 tabular-nums">
                {conversations.length}
              </span>
            </div>
            <span
              className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-seve"
              title="Paiement protégé sous séquestre ZandoGo"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>Séquestre</span>
            </span>
          </div>

          {conversations.length > 0 && (
            <label className="flex min-h-9 items-center gap-2 rounded-xl bg-brume/80 px-3 text-encre/60 focus-within:bg-brume focus-within:ring-2 focus-within:ring-seve/25">
              <Search className="h-3.5 w-3.5 shrink-0 text-encre/45" aria-hidden="true" />
              <input
                type="search"
                value={convSearch}
                onChange={(e) => setConvSearch(e.target.value)}
                placeholder="Rechercher une discussion…"
                aria-label="Rechercher une discussion"
                className="min-w-0 flex-1 bg-transparent text-xs text-nuit placeholder:text-encre/45 outline-none"
              />
              {convSearch && (
                <button
                  type="button"
                  onClick={() => setConvSearch('')}
                  aria-label="Effacer la recherche"
                  className="shrink-0 rounded-full p-0.5 text-encre/45 hover:text-nuit"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </label>
          )}
        </div>

        <div className="flex-1 divide-y divide-encre/5 overflow-y-auto">
          {loadingConversations && conversations.length === 0 ? (
            <div className="space-y-1 p-2" aria-busy="true" aria-label="Chargement des conversations">
              {[0, 1, 2, 3, 4].map((i) => (
                <div key={i} className="flex items-center gap-3 rounded-xl px-2.5 py-2.5">
                  <div className="h-11 w-11 shrink-0 animate-pulse rounded-full bg-brume" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="h-3 w-2/3 animate-pulse rounded bg-brume" />
                    <div className="h-2.5 w-full animate-pulse rounded bg-brume/80" />
                  </div>
                </div>
              ))}
            </div>
          ) : conversations.length === 0 ? (
            <div className="flex h-full min-h-[16rem] flex-col items-center justify-center px-6 py-10 text-center">
              <span className="flex h-12 w-12 items-center justify-center rounded-full bg-seve/10 text-seve">
                <MessageSquare className="h-6 w-6" />
              </span>
              <p className="mt-3 font-display text-sm font-bold text-nuit">
                Aucun message pour l&apos;instant
              </p>
              <p className="mt-1 max-w-[16rem] text-xs leading-relaxed text-encre/55">
                Ouvrez un produit ou une boutique pour discuter avec un vendeur ou un livreur.
              </p>
              <Link
                to="/products"
                className="mt-4 inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-seve px-4 font-display text-xs font-bold text-white transition hover:bg-seve/90"
              >
                <span>Explorer le catalogue</span>
                <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          ) : visibleConversations.length === 0 ? (
            <div className="px-6 py-10 text-center text-xs text-encre/55">
              Aucune discussion trouvée pour « {convSearch.trim()} ».
            </div>
          ) : (
            visibleConversations.map((c) => {
              const active = c.id === activeId;
              const lastMsg = c.messages[c.messages.length - 1];
              const isDelivery = c.type === 'CUSTOMER_DELIVERY';
              const convOnline = getUserPresence(c.otherUserId)?.isOnline ?? c.otherUserOnline ?? false;
              const convInitials = getConversationInitials(c.storeName);
              const previewText = lastMsg
                ? lastMsg.attachmentUrl
                  ? lastMsg.content
                    ? lastMsg.content
                    : 'Photo partagée'
                  : lastMsg.content || (lastMsg.location ? 'Position partagée' : 'Nouveau message')
                : 'Nouvelle conversation';
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setActiveId(c.id)}
                  aria-current={active ? 'true' : undefined}
                  className={`flex min-h-[68px] w-full items-center gap-3 px-3.5 py-2.5 text-left transition ${
                    active
                      ? 'bg-seve/10'
                      : 'hover:bg-brume/60 active:bg-brume'
                  }`}
                >
                  <div className="relative shrink-0">
                    <div
                      className={`flex h-11 w-11 items-center justify-center rounded-full font-display text-xs font-bold ${
                        active
                          ? 'bg-seve text-white'
                          : isDelivery
                          ? 'bg-safran/20 text-nuit'
                          : 'bg-nuit text-safran'
                      }`}
                    >
                      {convInitials}
                    </div>
                    {convOnline && (
                      <span
                        className="absolute bottom-0 right-0 h-3 w-3 rounded-full border-2 border-white bg-seve"
                        aria-label="En ligne"
                      />
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span
                        className={`truncate font-display text-sm ${
                          active ? 'font-extrabold text-seve' : 'font-bold text-nuit'
                        }`}
                      >
                        {c.storeName || 'Boutique Partenaire'}
                      </span>
                      <span className="shrink-0 text-[10px] font-medium text-encre/45 tabular-nums">
                        {formatConversationTimestamp(lastMsg?.createdAt)}
                      </span>
                    </div>

                    <p className="mt-0.5 flex items-center gap-1 truncate text-xs text-encre/60">
                      {lastMsg?.attachmentUrl && <Camera className="h-3 w-3 shrink-0 text-encre/45" />}
                      <span className="truncate">{previewText}</span>
                    </p>

                    <div className="mt-0.5 flex items-center gap-1 text-[11px] text-encre/45">
                      {isDelivery ? (
                        <Truck className="h-3 w-3 shrink-0 text-seve/80" />
                      ) : (
                        <Handshake className="h-3 w-3 shrink-0 text-encre/40" />
                      )}
                      <span className="truncate">
                        {isDelivery ? 'Livreur' : 'Vendeur'}
                        {c.city ? ` · ${c.city}` : ''}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Right: Full-Height Active Chat Workspace */}
      <section
        aria-label={activeConv ? `Discussion avec ${activeConv.storeName || 'interlocuteur'}` : 'Espace de discussion'}
        className={`${activeConv ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-1 flex-col bg-[#F1F4F2] md:flex`}
      >
        {!activeConv ? (
          <div className="flex flex-1 flex-col items-center justify-center bg-white px-6 text-center">
            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-brume text-seve">
              <MessageSquare className="h-7 w-7" />
            </span>
            <h2 className="mt-4 font-display text-base font-bold text-nuit">
              Sélectionnez une discussion
            </h2>
            <p className="mt-1 max-w-xs text-xs leading-relaxed text-encre/55">
              Choisissez un vendeur ou un livreur à gauche pour voir vos messages et négocier librement.
            </p>
          </div>
        ) : (
          <>
            {/* 1. Single Clean Chat Header */}
            <div className="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-encre/10 bg-white px-2 sm:h-14 sm:px-4">
              <div className="flex min-w-0 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setActiveId(null)}
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-nuit transition hover:bg-brume md:hidden"
                  aria-label="Retour aux conversations"
                >
                  <ArrowLeft className="h-5 w-5" />
                </button>

                <div className="relative shrink-0">
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-nuit font-display text-xs font-bold text-safran">
                    {initials}
                  </div>
                  {activeIsOnline && (
                    <span
                      className="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full border-2 border-white bg-seve"
                      aria-hidden="true"
                    />
                  )}
                </div>

                <div className="min-w-0">
                  <p className="truncate font-display text-sm font-bold leading-tight text-nuit">
                    {activeConv.storeName || 'Boutique Partenaire'}
                  </p>
                  <div className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-encre/55">
                    <OnlineBadge
                      compact
                      isOnline={activeIsOnline}
                      lastSeenAt={activeLastSeenAt}
                    />
                    <span className="hidden sm:inline">·</span>
                    <span className="hidden truncate sm:inline">
                      {activeConv.type === 'CUSTOMER_DELIVERY'
                        ? `Livreur${activeConv.distanceKm ? ` · ${activeConv.distanceKm} km` : ''}`
                        : 'Vendeur vérifié'}
                    </span>
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setMapsError(null);
                  setMapsShareMode('ROUTE');
                  setMapsModalOpen(true);
                }}
                className="inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-seve/10 px-3 text-xs font-display font-bold text-seve transition hover:bg-seve/20"
                title="Partager un itinéraire ou une position Google Maps"
              >
                <Navigation className="h-3.5 w-3.5 shrink-0" />
                <span>Itinéraire</span>
              </button>
            </div>

            {/* 2. Ultra-Slim Context Strip (Product / Negotiation — only when present) */}
            {(activeConv.productTitle || activeConv.productPriceUsd) && (
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-encre/8 bg-white px-3 py-1.5 sm:px-4">
                <div className="flex min-w-0 items-center gap-2">
                  <img
                    src={activeConv.productImage || '/src/assets/images/marketplace_parcel_default_1794567970796.jpg'}
                    alt={activeConv.productTitle || 'Produit lié'}
                    className="h-7 w-7 shrink-0 rounded-md border border-encre/10 object-cover"
                  />
                  <p className="min-w-0 truncate text-xs text-nuit">
                    <span className="font-semibold">{activeConv.productTitle || 'Article ZandoGo'}</span>
                    {activeConv.productPriceUsd && (
                      <span className="ml-1.5 font-bold text-seve tabular-nums">
                        {formatPrimaryPrice(activeConv.productPriceUsd)}
                      </span>
                    )}
                  </p>
                </div>

                <Link
                  to={activeConv.productId ? `/products/${activeConv.productId}` : '/products'}
                  className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-[11px] font-semibold text-seve transition hover:bg-seve/10"
                >
                  <span>Fiche</span>
                  <ExternalLink className="h-3 w-3" />
                </Link>
              </div>
            )}

            {activeConv.type === 'CUSTOMER_DELIVERY' && activeConv.deliveryNegotiation && (() => {
              const agreed = activeConv.deliveryNegotiation.status === 'AGREED';
              return (
                <div
                  className={`shrink-0 border-b px-3 py-1.5 sm:px-4 ${
                    agreed
                      ? 'border-seve/20 bg-seve/10 text-nuit'
                      : 'border-safran/35 bg-[#FFF9EB] text-nuit'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setNegotiationExpanded((v) => !v)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <Truck className={`h-3.5 w-3.5 shrink-0 ${agreed ? 'text-seve' : 'text-nuit/75'}`} />
                      <p className="min-w-0 truncate text-xs font-semibold text-nuit">
                        Livraison{' '}
                        <span className="font-display font-extrabold tabular-nums">
                          ${Number(activeConv.deliveryNegotiation.proposedFeeUsd).toFixed(2)}
                        </span>
                        <span className={`ml-1.5 text-[11px] font-medium ${agreed ? 'text-seve' : 'text-encre/60'}`}>
                          ·{' '}
                          {agreed
                            ? 'Convenu'
                            : activeConv.deliveryNegotiation.status === 'COUNTERED'
                            ? 'Contre-offre'
                            : 'En discussion'}
                          {activeConv.distanceKm ? ` · ${activeConv.distanceKm} km` : ''}
                        </span>
                      </p>
                      {negotiationExpanded ? (
                        <ChevronUp className="h-3.5 w-3.5 shrink-0 text-encre/50" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-encre/50" />
                      )}
                    </button>

                    <Link
                      to="/orders"
                      className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-seve px-2.5 text-[11px] font-display font-bold text-white transition hover:bg-seve/90"
                    >
                      <span>Payer</span>
                      <ArrowRight className="h-3 w-3" />
                    </Link>
                  </div>

                  {negotiationExpanded && (
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-encre/10 pt-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <div className="relative w-24">
                          <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 font-mono text-xs font-bold text-seve">
                            $
                          </span>
                          <input
                            type="number"
                            step="0.5"
                            min="1"
                            value={deliveryOfferInput}
                            onChange={(e) => setDeliveryOfferInput(e.target.value)}
                            aria-label="Tarif de livraison proposé en dollars"
                            className="min-h-8 w-full rounded-lg border border-encre/20 bg-white pl-6 pr-2 font-display text-xs font-bold text-nuit outline-none focus:border-seve"
                          />
                        </div>
                        <button
                          type="button"
                          disabled={deliveryBusy}
                          onClick={() => handleDeliveryOffer('PROPOSE')}
                          className="min-h-8 rounded-lg bg-nuit px-3 font-display text-xs font-bold text-white transition hover:bg-nuit/90 disabled:opacity-50"
                        >
                          Proposer
                        </button>
                        {!agreed && (
                          <button
                            type="button"
                            disabled={deliveryBusy}
                            onClick={() => handleDeliveryOffer('ACCEPT')}
                            className="min-h-8 rounded-lg bg-seve px-3 font-display text-xs font-bold text-white transition hover:bg-seve/90 disabled:opacity-50"
                          >
                            Valider
                          </button>
                        )}
                      </div>

                      {safeClientLocationUrl && (
                        <a
                          href={safeClientLocationUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-seve hover:underline"
                        >
                          <MapPin className="h-3 w-3 shrink-0" />
                          <span>Point de livraison</span>
                          <ExternalLink className="h-3 w-3 shrink-0" />
                        </a>
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            {activeNegotiation && activeConv.type === 'CUSTOMER_VENDOR' && (() => {
              const unitPrice = activeNegotiation.agreedPriceUsd || activeNegotiation.requestedPriceUsd;
              const deliveryFee = activeNegotiation.agreedDeliveryFeeUsd ?? activeNegotiation.requestedDeliveryFeeUsd ?? 3.5;
              const total = unitPrice * activeNegotiation.requestedQty + deliveryFee;
              const accepted = activeNegotiation.status === 'ACCEPTED_BY_VENDOR';
              return (
                <div
                  className={`shrink-0 border-b px-3 py-1.5 sm:px-4 ${
                    accepted
                      ? 'border-seve/20 bg-seve/10 text-nuit'
                      : 'border-safran/35 bg-[#FFF9EB] text-nuit'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setNegotiationExpanded((v) => !v)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <Handshake className={`h-3.5 w-3.5 shrink-0 ${accepted ? 'text-seve' : 'text-nuit/75'}`} />
                      <p className="min-w-0 truncate text-xs font-semibold text-nuit">
                        Offre{' '}
                        <span className="font-display font-extrabold tabular-nums">
                          ${total.toFixed(2)}
                        </span>
                        <span className={`ml-1.5 text-[11px] font-medium ${accepted ? 'text-seve' : 'text-encre/60'}`}>
                          ·{' '}
                          {accepted
                            ? 'Validée'
                            : activeNegotiation.status === 'CONVERTED_TO_ORDER'
                            ? 'Au panier'
                            : 'En attente'}
                        </span>
                      </p>
                      {negotiationExpanded ? (
                        <ChevronUp className="h-3.5 w-3.5 shrink-0 text-encre/50" />
                      ) : (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-encre/50" />
                      )}
                    </button>

                    {accepted && (
                      <button
                        type="button"
                        onClick={() => handleAcceptNegotiatedQuote(activeNegotiation)}
                        className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-seve px-2.5 text-[11px] font-display font-bold text-white transition hover:bg-seve/90"
                      >
                        <span>Commander</span>
                        <ArrowRight className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  {negotiationExpanded && (
                    <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 border-t border-encre/10 pt-2 text-[11px] text-encre/75">
                      <span>
                        Article : <strong className="text-nuit tabular-nums">${unitPrice} × {activeNegotiation.requestedQty} pcs</strong>
                      </span>
                      <span>
                        Transport : <strong className="text-nuit tabular-nums">${deliveryFee}</strong> ({activeNegotiation.destinationCity || activeConv.city || 'Ville à préciser'})
                      </span>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Inline Dismissible Notice */}
            {acceptingNotice && (
              <div
                role="status"
                className="flex shrink-0 items-center justify-between gap-2 border-b border-seve/20 bg-seve/10 px-3 py-1.5 text-xs font-medium text-seve sm:px-4"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Check className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate">{acceptingNotice}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setAcceptingNotice(null)}
                  aria-label="Fermer la notification"
                  className="shrink-0 rounded-full p-0.5 text-seve/70 transition hover:bg-seve/15 hover:text-seve"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* 3. Wide, Unobstructed Messages Stream */}
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col px-3 py-3 sm:px-6 sm:py-4">
                {messages.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center py-10 text-center">
                    <span className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-seve shadow-2xs">
                      <MessageSquare className="h-5 w-5" />
                    </span>
                    <p className="mt-3 text-xs font-semibold text-nuit">
                      Démarrez la discussion
                    </p>
                    <p className="mt-1 max-w-[16rem] text-[11px] leading-relaxed text-encre/55">
                      Écrivez un message, envoyez une photo ou partagez votre position Google Maps.
                    </p>
                  </div>
                ) : (
                  messages.map((m, idx) => {
                    const prev = idx > 0 ? messages[idx - 1] : null;
                    const showDaySeparator =
                      !prev || formatDayKey(prev.createdAt) !== formatDayKey(m.createdAt);
                    const mine = m.senderId === user?.id || m.senderId === 'usr-me' || m.senderId === 'usr-1';
                    const sameAuthorAsPrev =
                      !showDaySeparator && prev && prev.senderId === m.senderId;
                    const displayLanguage = aiLanguage === 'auto' ? 'fr' : aiLanguage;
                    const incomingTranslated =
                      !mine && autoTranslateEnabled
                        ? getLanguageTranslation(m.translations, displayLanguage)
                        : undefined;
                    const isIncomingTranslated =
                      Boolean(incomingTranslated) &&
                      (!m.sourceLanguage ||
                        normalizeLanguageKey(m.sourceLanguage) !== normalizeLanguageKey(displayLanguage));
                    const outgoingTranslationEntries =
                      mine && m.translations ? Object.entries(m.translations) : [];
                    const isTranslating = Boolean(translatingIds[m.id]);
                    const showOriginal = Boolean(revealedOriginals[m.id]);

                    const resolvedLocation = resolveMessageLocation(m);
                    const rawDisplayContent = isIncomingTranslated
                      ? incomingTranslated || ''
                      : m.content || '';
                    const hasStructuredLocation = Boolean(
                      m.location ||
                        (m as { metadata?: { kind?: string } | null }).metadata?.kind === 'LOCATION',
                    );
                    const visibleContent = resolvedLocation
                      ? stripLocationUrlFromText(
                          rawDisplayContent,
                          resolvedLocation.googleMapsUrl,
                          hasStructuredLocation,
                        )
                      : rawDisplayContent;

                    return (
                      <div key={m.id}>
                        {showDaySeparator && (
                          <div className="my-3 flex justify-center">
                            <span className="rounded-full bg-white/90 px-3 py-0.5 text-[11px] font-medium text-encre/55 shadow-2xs">
                              {formatMessageDayLabel(m.createdAt)}
                            </span>
                          </div>
                        )}

                        <div
                          className={`flex min-w-0 ${mine ? 'justify-end' : 'justify-start'} ${
                            sameAuthorAsPrev ? 'mt-1' : 'mt-2.5'
                          }`}
                        >
                          <div
                            className={`min-w-0 max-w-[84%] space-y-1.5 rounded-2xl px-3.5 py-2 text-[13.5px] leading-relaxed break-words [overflow-wrap:anywhere] sm:max-w-[70%] sm:text-sm lg:max-w-[62%] ${
                              mine
                                ? 'rounded-br-sm bg-seve text-white shadow-[0_1px_2px_rgba(12,28,34,0.12)]'
                                : 'rounded-bl-sm bg-white text-encre shadow-[0_1px_2px_rgba(12,28,34,0.06)]'
                            }`}
                          >
                            {isIncomingTranslated && (
                              <div className="flex items-center gap-1 text-[10px] font-semibold text-seve">
                                <Languages className="h-3 w-3 shrink-0" />
                                <span>
                                  {langDisplayName(m.sourceLanguage)} → {langDisplayName(displayLanguage)}
                                </span>
                              </div>
                            )}

                            {m.attachmentUrl && (
                              <button
                                type="button"
                                onClick={() => setLightboxImage(m.attachmentUrl || null)}
                                className="block overflow-hidden rounded-xl bg-black/5 transition hover:opacity-95"
                                title="Agrandir la photo"
                              >
                                <img
                                  src={m.attachmentUrl}
                                  alt="Photo partagée dans le chat"
                                  referrerPolicy="no-referrer"
                                  className="max-h-64 w-auto rounded-xl object-cover"
                                />
                              </button>
                            )}

                            {visibleContent && (
                              <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                                {renderTextWithLinks(visibleContent, mine)}
                              </p>
                            )}

                            {isIncomingTranslated && (
                              <div className="space-y-1 border-t border-encre/10 pt-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setRevealedOriginals((prevState) => ({
                                      ...prevState,
                                      [m.id]: !prevState[m.id],
                                    }))
                                  }
                                  className="text-[11px] font-medium text-encre/55 underline hover:text-nuit"
                                >
                                  {showOriginal
                                    ? "Masquer l'original"
                                    : `Original (${langDisplayName(m.sourceLanguage)})`}
                                </button>
                                {showOriginal && (
                                  <p className="rounded-lg bg-brume/70 px-2.5 py-1.5 text-xs italic text-encre/75">
                                    {m.content}
                                  </p>
                                )}
                              </div>
                            )}

                            {!mine && !isIncomingTranslated && m.content.trim().length > 0 && (
                              <button
                                type="button"
                                disabled={isTranslating}
                                onClick={() => handleTranslateMessage(m, displayLanguage)}
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-seve transition hover:text-nuit disabled:opacity-50"
                              >
                                <Languages className="h-3 w-3" />
                                <span>
                                  {isTranslating
                                    ? 'Traduction…'
                                    : `Traduire en ${langDisplayName(displayLanguage)}`}
                                </span>
                              </button>
                            )}

                            {mine && outgoingTranslationEntries.length > 0 && (
                              <div className="space-y-1 border-t border-white/20 pt-1.5">
                                {outgoingTranslationEntries.map(([targetCode, translatedText]) => (
                                  <p key={targetCode} className="text-xs text-white/90">
                                    <span className="font-semibold text-safran">
                                      {langDisplayName(targetCode)} :
                                    </span>{' '}
                                    {translatedText}
                                  </p>
                                ))}
                              </div>
                            )}

                            {resolvedLocation && (
                              <div
                                className={`w-full min-w-0 space-y-2 rounded-xl p-2.5 ${
                                  mine
                                    ? 'bg-white/15 text-white'
                                    : 'bg-brume/85 text-nuit'
                                }`}
                              >
                                <div className="flex min-w-0 items-start gap-2.5">
                                  <span
                                    className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                                      mine
                                        ? 'bg-safran text-nuit'
                                        : 'bg-seve/15 text-seve'
                                    }`}
                                  >
                                    {resolvedLocation.isDirections ? (
                                      <Navigation className="h-4 w-4" />
                                    ) : (
                                      <MapPin className="h-4 w-4" />
                                    )}
                                  </span>
                                  <div className="min-w-0 flex-1">
                                    <p
                                      className={`text-[10px] font-semibold uppercase tracking-wide ${
                                        mine ? 'text-safran' : 'text-seve'
                                      }`}
                                    >
                                      {resolvedLocation.isDirections ? 'Itinéraire guidé' : 'Position fixe'}
                                    </p>
                                    <p
                                      className={`break-words font-display text-xs font-bold leading-snug ${
                                        mine ? 'text-white' : 'text-nuit'
                                      }`}
                                    >
                                      {resolvedLocation.label}
                                    </p>
                                    {(typeof resolvedLocation.lat === 'number' &&
                                      typeof resolvedLocation.lng === 'number') ||
                                    typeof resolvedLocation.distanceKm === 'number' ? (
                                      <p
                                        className={`mt-0.5 break-words font-mono text-[10px] ${
                                          mine ? 'text-white/75' : 'text-encre/60'
                                        }`}
                                      >
                                        {typeof resolvedLocation.lat === 'number' &&
                                        typeof resolvedLocation.lng === 'number'
                                          ? `${resolvedLocation.lat.toFixed(4)}, ${resolvedLocation.lng.toFixed(4)}`
                                          : ''}
                                        {typeof resolvedLocation.distanceKm === 'number'
                                          ? `${typeof resolvedLocation.lat === 'number' ? ' · ' : ''}${resolvedLocation.distanceKm} km`
                                          : ''}
                                      </p>
                                    ) : null}
                                  </div>
                                </div>
                                <a
                                  href={resolvedLocation.googleMapsUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={`flex min-h-10 w-full items-center justify-center gap-1.5 rounded-lg px-3 py-2 font-display text-xs font-bold transition ${
                                    mine
                                      ? 'bg-safran text-nuit hover:bg-safran/90'
                                      : 'bg-seve text-white hover:bg-seve/90'
                                  }`}
                                >
                                  <Navigation className="h-3.5 w-3.5 shrink-0" />
                                  <span>
                                    {resolvedLocation.isDirections
                                      ? "Ouvrir l'itinéraire Google Maps"
                                      : 'Ouvrir dans Google Maps'}
                                  </span>
                                  <ExternalLink className="h-3 w-3 shrink-0" />
                                </a>
                                {!resolvedLocation.isDirections &&
                                  typeof resolvedLocation.lat === 'number' &&
                                  typeof resolvedLocation.lng === 'number' && (
                                    <a
                                      href={buildGoogleMapsDirectionsUrl({
                                        lat: resolvedLocation.lat,
                                        lng: resolvedLocation.lng,
                                      })}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className={`flex min-h-9 w-full items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-semibold transition ${
                                        mine
                                          ? 'bg-white/15 text-white hover:bg-white/25'
                                          : 'bg-white text-seve hover:bg-seve/10'
                                      }`}
                                    >
                                      <Navigation className="h-3 w-3 shrink-0" />
                                      <span>Tracer l&apos;itinéraire</span>
                                      <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                                    </a>
                                  )}
                              </div>
                            )}

                            {m.deliveryProposal && (
                              <div
                                className={`rounded-lg px-2.5 py-1.5 text-xs ${
                                  mine
                                    ? 'bg-white/15 text-white'
                                    : 'bg-safran/20 text-nuit'
                                }`}
                              >
                                Tarif course proposé :{' '}
                                <strong className="tabular-nums">
                                  ${m.deliveryProposal.feeUsd.toFixed(2)}
                                </strong>
                              </div>
                            )}

                            <div
                              className={`flex items-center justify-end gap-1 text-[10px] tabular-nums ${
                                mine ? 'text-white/75' : 'text-encre/40'
                              }`}
                            >
                              <span>{formatMessageTime(m.createdAt)}</span>
                              {mine && <CheckCheck className="h-3 w-3" aria-hidden="true" />}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
                <div ref={bottomRef} />
              </div>
            </div>

            {/* 4. Single Unified Bottom Dock */}
            <div className="shrink-0 border-t border-encre/10 bg-white">
              {/* Pop-up AI & Language Quick Bar (only when toggled open or on error) */}
              {(langSettingsOpen || aiSuggestError) && (
                <div className="border-b border-encre/8 bg-brume/50 px-3 py-2.5 sm:px-4">
                  <div className="mx-auto max-w-4xl space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={suggestingAi}
                          onClick={handleSuggestReply}
                          className="inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-full bg-nuit px-3 text-[11px] font-display font-bold text-safran transition hover:bg-nuit/90 disabled:opacity-50"
                        >
                          <Sparkles className="h-3.5 w-3.5 shrink-0" />
                          <span>{suggestingAi ? 'Rédaction…' : 'Suggérer une réponse'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setAutoTranslateEnabled((v) => !v)}
                          aria-pressed={autoTranslateEnabled}
                          className={`inline-flex min-h-8 items-center gap-1 whitespace-nowrap rounded-full px-3 text-[11px] font-semibold transition ${
                            autoTranslateEnabled
                              ? 'bg-seve/15 text-seve'
                              : 'bg-white text-encre/60 hover:bg-encre/10'
                          }`}
                        >
                          <Languages className="h-3.5 w-3.5 shrink-0" />
                          <span>Trad. auto {autoTranslateEnabled ? 'ON' : 'OFF'}</span>
                        </button>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          setLangSettingsOpen(false);
                          setAiSuggestError(null);
                        }}
                        aria-label="Fermer les outils de rédaction"
                        className="rounded-full p-1 text-encre/45 transition hover:bg-encre/10 hover:text-nuit"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </div>

                    {aiSuggestError && (
                      <p className="text-[11px] font-medium text-wax">{aiSuggestError}</p>
                    )}

                    {langSettingsOpen && (
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label className="flex flex-col gap-1 text-[11px] font-semibold text-encre/70">
                          <span>Ma langue</span>
                          <input
                            value={aiLanguageDraft}
                            onChange={(e) => setAiLanguageDraft(e.target.value)}
                            onBlur={() => handleLanguageChange(aiLanguageDraft)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleLanguageChange(aiLanguageDraft);
                            }}
                            list="zandogo-chat-languages"
                            aria-label="Ma langue dans ce chat"
                            className="min-h-9 rounded-xl border border-encre/15 bg-white px-3 text-xs text-nuit outline-none focus:border-seve"
                          />
                        </label>

                        <label className="flex flex-col gap-1 text-[11px] font-semibold text-encre/70">
                          <span>Langue du destinataire</span>
                          <input
                            value={recipientLanguage}
                            onChange={(e) =>
                              setRecipientLanguage(e.target.value as 'auto' | AiLanguage)
                            }
                            list="zandogo-chat-languages"
                            aria-label="Langue du destinataire"
                            className="min-h-9 rounded-xl border border-encre/15 bg-white px-3 text-xs text-nuit outline-none focus:border-seve"
                          />
                          <datalist id="zandogo-chat-languages">
                            <option value="auto">Auto (profil)</option>
                            {AI_LANGUAGES.map((l) => (
                              <option key={l.code} value={l.code}>
                                {l.label}
                              </option>
                            ))}
                            {LANGUAGE_SUGGESTIONS.map((language) => (
                              <option key={language} value={language} />
                            ))}
                          </datalist>
                        </label>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Pending Photo Preview & Validation Error */}
              {(pendingPhoto || photoError) && (
                <div className="border-b border-encre/8 bg-brume/45 px-3 py-2 sm:px-4">
                  <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2">
                    {pendingPhoto && (
                      <div className="flex min-w-0 items-center gap-2.5">
                        <img
                          src={pendingPhoto.previewUrl}
                          alt={pendingPhoto.name}
                          className="h-11 w-11 shrink-0 rounded-xl border border-encre/10 object-cover"
                        />
                        <div className="min-w-0 text-xs">
                          <p className="max-w-[12rem] truncate font-semibold text-nuit">
                            {pendingPhoto.name}
                          </p>
                          <p className="font-mono text-[10px] text-seve">
                            {formatCompressionSummary(pendingPhoto.stats)}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setPendingPhoto(null)}
                          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-encre/50 transition hover:bg-wax/10 hover:text-wax"
                          aria-label="Retirer la photo"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    )}
                    {photoError && (
                      <p className="text-[11px] font-semibold text-wax">{photoError}</p>
                    )}
                  </div>
                </div>
              )}

              {/* Single Clean Composer Row */}
              <form onSubmit={handleSend} className="px-2 py-2 sm:px-4 sm:py-2.5">
                <div className="mx-auto flex w-full max-w-4xl items-center gap-1 sm:gap-1.5">
                  <input
                    ref={chatPhotoInputRef}
                    type="file"
                    accept={acceptAttribute('CHAT_IMAGE')}
                    onChange={handleChatPhotoSelect}
                    className="hidden"
                  />
                  <input
                    ref={chatCameraInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    onChange={handleChatPhotoSelect}
                    className="hidden"
                  />

                  <button
                    type="button"
                    onClick={() => chatPhotoInputRef.current?.click()}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-encre/60 transition hover:bg-brume hover:text-seve sm:h-10 sm:w-10"
                    title="Choisir une photo depuis la galerie"
                    aria-label="Joindre une photo depuis la galerie"
                  >
                    <ImagePlus className="h-5 w-5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => chatCameraInputRef.current?.click()}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-encre/60 transition hover:bg-brume hover:text-nuit sm:h-10 sm:w-10"
                    title="Prendre une photo avec la caméra"
                    aria-label="Prendre une photo avec la caméra"
                  >
                    <Camera className="h-5 w-5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => setLangSettingsOpen((v) => !v)}
                    aria-expanded={langSettingsOpen}
                    title="Suggestion IA & traduction"
                    aria-label="Ouvrir les outils de suggestion IA et traduction"
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition sm:h-10 sm:w-10 ${
                      langSettingsOpen || suggestingAi
                        ? 'bg-nuit text-safran'
                        : 'text-encre/60 hover:bg-brume hover:text-nuit'
                    }`}
                  >
                    <Sparkles className="h-[18px] w-[18px]" />
                  </button>

                  <input
                    type="text"
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder="Écrire un message…"
                    className="min-h-10 min-w-0 flex-1 rounded-full bg-brume/85 px-3.5 text-base text-encre placeholder-encre/45 outline-none transition focus:bg-brume focus:ring-2 focus:ring-seve/30 sm:px-4 sm:text-sm"
                  />

                  <button
                    type="submit"
                    disabled={(!draft.trim() && !pendingPhoto) || sending}
                    aria-label="Envoyer le message"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-seve text-white shadow-xs transition hover:bg-seve/90 disabled:opacity-40 sm:w-auto sm:gap-1.5 sm:px-4"
                  >
                    <span className="hidden font-display text-xs font-bold sm:inline">
                      {sending ? 'Envoi…' : 'Envoyer'}
                    </span>
                    <Send className="h-4 w-4" />
                  </button>
                </div>
              </form>
            </div>
          </>
        )}
      </section>

      {/* Share Google Maps Modal (Bottom Sheet on Mobile) */}
      {mapsModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-nuit/70 backdrop-blur-xs sm:items-center sm:p-4"
          onClick={() => setMapsModalOpen(false)}
        >
          <div
            className="w-full max-w-md max-h-[88dvh] space-y-4 overflow-y-auto rounded-t-3xl bg-white p-5 pb-[calc(1.25rem+env(safe-area-inset-bottom))] shadow-2xl sm:rounded-2xl sm:p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto h-1 w-10 rounded-full bg-encre/15 sm:hidden" aria-hidden="true" />

            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="flex items-center gap-2 font-display text-base font-bold text-nuit">
                  {mapsShareMode === 'ROUTE' ? (
                    <Navigation className="h-4 w-4 shrink-0 text-seve" />
                  ) : (
                    <MapPin className="h-4 w-4 shrink-0 text-seve" />
                  )}
                  <span>
                    {mapsShareMode === 'ROUTE'
                      ? 'Envoyer un itinéraire'
                      : 'Partager une position'}
                  </span>
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-encre/60">
                  {mapsShareMode === 'ROUTE'
                    ? "Valable partout (toutes villes en RDC et ailleurs). Le destinataire ouvre directement le trajet guidé dans Google Maps (sans suivi continu)."
                    : "Valable partout (toutes villes en RDC et ailleurs). Envoyez un repère fixe ou un lien Google Maps sans suivi continu."}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMapsModalOpen(false)}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-encre/50 transition hover:bg-brume hover:text-nuit"
                aria-label="Fermer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1 rounded-xl bg-brume p-1" role="tablist" aria-label="Mode de partage">
              <button
                type="button"
                role="tab"
                aria-selected={mapsShareMode === 'ROUTE'}
                onClick={() => setMapsShareMode('ROUTE')}
                className={`flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-display font-bold transition ${
                  mapsShareMode === 'ROUTE'
                    ? 'bg-white text-seve shadow-2xs'
                    : 'text-encre/60 hover:text-nuit'
                }`}
              >
                <Navigation className="h-3.5 w-3.5 shrink-0" />
                <span>Itinéraire</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mapsShareMode === 'PIN'}
                onClick={() => setMapsShareMode('PIN')}
                className={`flex min-h-9 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-display font-bold transition ${
                  mapsShareMode === 'PIN'
                    ? 'bg-white text-nuit shadow-2xs'
                    : 'text-encre/60 hover:text-nuit'
                }`}
              >
                <MapPin className="h-3.5 w-3.5 shrink-0" />
                <span>Position fixe</span>
              </button>
            </div>

            <button
              type="button"
              disabled={deliveryBusy}
              onClick={() => {
                setMapsError(null);
                if (navigator.geolocation) {
                  navigator.geolocation.getCurrentPosition(
                    (pos) =>
                      handleSendLocation(
                        { lat: pos.coords.latitude, lng: pos.coords.longitude },
                        mapsShareMode === 'ROUTE'
                          ? 'Itinéraire vers ma position'
                          : 'Ma position actuelle',
                        undefined,
                        mapsShareMode,
                      ),
                    () =>
                      setMapsError(
                        'Position inaccessible. Autorisez la localisation ou collez un lien Google Maps ci-dessous.',
                      ),
                    { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 },
                  );
                } else {
                  setMapsError(
                    'La géolocalisation est indisponible dans ce navigateur. Collez un lien Google Maps ci-dessous.',
                  );
                }
              }}
              className="flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-seve px-4 font-display text-xs font-bold text-white transition hover:bg-seve/90 disabled:opacity-50"
            >
              <Navigation className="h-4 w-4 shrink-0" />
              <span>
                {mapsShareMode === 'ROUTE'
                  ? 'Utiliser ma position comme destination'
                  : 'Utiliser ma position actuelle'}
              </span>
            </button>

            <div className="space-y-2">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-encre/50">
                {mapsShareMode === 'ROUTE'
                  ? 'Villes rapides (RDC & région)'
                  : 'Repères rapides (RDC & région)'}
              </p>
              <div className="grid grid-cols-2 gap-1.5">
                {QUICK_DESTINATIONS.map((z) => (
                  <button
                    key={z.label}
                    type="button"
                    disabled={deliveryBusy}
                    onClick={() =>
                      handleSendLocation({ lat: z.lat, lng: z.lng }, z.label, undefined, mapsShareMode)
                    }
                    className="flex min-h-10 items-center gap-2 rounded-xl bg-brume/70 px-3 py-2 text-left text-xs font-medium text-nuit transition hover:bg-seve/10 hover:text-seve disabled:opacity-50"
                  >
                    {mapsShareMode === 'ROUTE' ? (
                      <Navigation className="h-3.5 w-3.5 shrink-0 text-seve" />
                    ) : (
                      <MapPin className="h-3.5 w-3.5 shrink-0 text-seve" />
                    )}
                    <span className="truncate">{z.label}</span>
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-encre/50">
                Pour une adresse exacte dans n&apos;importe quelle ville ou pays, utilisez votre GPS ci-dessus ou collez un lien Google Maps ci-dessous.
              </p>
            </div>

            <div className="space-y-2 border-t border-encre/10 pt-3">
              <label className="block text-xs font-semibold text-nuit">
                Ou coller un lien Google Maps (n&apos;importe quelle ville)
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="url"
                  value={mapsUrlInput}
                  onChange={(e) => setMapsUrlInput(e.target.value)}
                  placeholder="https://www.google.com/maps/dir/..."
                  className="min-h-10 min-w-0 flex-1 rounded-xl border border-encre/15 bg-brume/40 px-3 text-base text-nuit outline-none focus:border-seve focus:bg-white sm:text-xs"
                />
                <button
                  type="button"
                  disabled={!parseGoogleMapsShare(mapsUrlInput) || deliveryBusy}
                  onClick={() => {
                    const parsed = parseGoogleMapsShare(mapsUrlInput);
                    if (!parsed) {
                      setMapsError(
                        'Collez un lien Google Maps HTTPS qui contient les coordonnées du trajet ou du point.',
                      );
                      return;
                    }
                    handleSendLocation(
                      parsed.coords,
                      parsed.isDirections
                        ? 'Itinéraire Google Maps partagé'
                        : 'Point Google Maps partagé',
                      parsed.url,
                      parsed.isDirections ? 'ROUTE' : mapsShareMode,
                    );
                  }}
                  className="min-h-10 shrink-0 rounded-xl bg-nuit px-4 font-display text-xs font-bold text-white transition hover:bg-nuit/90 disabled:opacity-40"
                >
                  Envoyer
                </button>
              </div>
              {mapsUrlInput.trim() && !parseGoogleMapsShare(mapsUrlInput) && (
                <p className="text-[11px] text-encre/55">
                  Le lien doit être un lien Google Maps HTTPS avec des coordonnées lisibles.
                </p>
              )}
            </div>

            {mapsError && (
              <p role="alert" className="rounded-xl bg-wax/10 px-3 py-2 text-xs font-medium text-wax">
                {mapsError}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Lightbox Photo Modal */}
      {lightboxImage && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-nuit/90 p-4 backdrop-blur-xs"
          onClick={() => setLightboxImage(null)}
        >
          <div className="relative max-h-[88dvh] max-w-3xl" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setLightboxImage(null)}
              className="absolute -right-2 -top-2 flex h-9 w-9 items-center justify-center rounded-full bg-white text-nuit shadow-lg transition hover:bg-brume"
              aria-label="Fermer l'aperçu"
            >
              <X className="h-4 w-4" />
            </button>
            <img
              src={lightboxImage}
              alt="Aperçu photo plein écran"
              referrerPolicy="no-referrer"
              className="max-h-[84dvh] w-auto rounded-2xl border border-white/15 object-contain shadow-2xl"
            />
          </div>
        </div>
      )}
    </div>
  );
}
