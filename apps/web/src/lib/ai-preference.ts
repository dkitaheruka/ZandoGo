const AI_MODEL_STORAGE_KEY = 'zandogo_preferred_ai_model';
const AI_LANG_STORAGE_KEY = 'zandogo_preferred_ai_lang';

export type AiLanguage = string;

export const AI_LANGUAGES: { code: AiLanguage; label: string }[] = [
  { code: 'fr', label: 'FR · Français' },
  { code: 'sw', label: 'SW · Kiswahili' },
  { code: 'ln', label: 'LN · Lingala' },
  { code: 'en', label: 'EN · English' },
];

const LANGUAGE_ALIASES: Record<string, string> = {
  fr: 'fr', french: 'fr', francais: 'fr', 'français': 'fr',
  en: 'en', english: 'en', anglais: 'en',
  sw: 'sw', kiswahili: 'sw', swahili: 'sw',
  ln: 'ln', lingala: 'ln',
  es: 'es', spanish: 'es', espanol: 'es', 'español': 'es',
  pt: 'pt', portuguese: 'pt', portugues: 'pt', 'português': 'pt',
  de: 'de', german: 'de', deutsch: 'de',
  ar: 'ar', arabic: 'ar', 'العربية': 'ar',
  zh: 'zh', chinese: 'zh', '中文': 'zh',
  rw: 'rw', kinyarwanda: 'rw', rn: 'rn', kirundi: 'rn',
};

export function normalizeLanguageKey(language?: string | null): string {
  const normalized = String(language || '').trim().toLocaleLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  return LANGUAGE_ALIASES[normalized] || normalized;
}

export function getLanguageTranslation(translations: Record<string, string> | undefined, language: string): string | undefined {
  if (!translations) return undefined;
  if (translations[language]) return translations[language];
  const targetKey = normalizeLanguageKey(language);
  const match = Object.entries(translations).find(([key]) => normalizeLanguageKey(key) === targetKey);
  return match?.[1];
}

export function getPreferredAiModel(): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(AI_MODEL_STORAGE_KEY)?.trim() || '';
  } catch {
    return '';
  }
}

export function setPreferredAiModel(model: string): void {
  if (typeof window === 'undefined') return;
  const trimmed = model.trim();
  try {
    if (trimmed) {
      window.localStorage.setItem(AI_MODEL_STORAGE_KEY, trimmed);
    } else {
      window.localStorage.removeItem(AI_MODEL_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

export function getPreferredAiLanguage(): AiLanguage {
  if (typeof window === 'undefined') return 'auto';
  try {
    const raw = window.localStorage.getItem(AI_LANG_STORAGE_KEY);
    if (raw && raw.length <= 80) return raw;
    return 'auto';
  } catch {
    return 'auto';
  }
}

export function setPreferredAiLanguage(lang: AiLanguage): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(AI_LANG_STORAGE_KEY, lang);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}
