/**
 * Gestion stricte des montants monétaires : AUCUN arrondissement silencieux.
 * Les colonnes SQL de ZandoGo stockent les montants USD avec 2 décimales exactes (centimes).
 */
export interface ExactMoneyResult {
  ok: true;
  value: number;
  raw: string;
}

export interface ExactMoneyError {
  ok: false;
  error: string;
}

export function parseExactUsdInput(
  input: string | number,
  options: { min?: number; fieldLabel?: string } = {},
): ExactMoneyResult | ExactMoneyError {
  const min = options.min ?? 0;
  const label = options.fieldLabel ?? 'Le montant';

  const normalized = String(input ?? '')
    .trim()
    .replace(/\s+/g, '')
    .replace(',', '.');

  if (!normalized) {
    return { ok: false, error: `${label} est requis.` };
  }

  if (!/^-?\d+(\.\d+)?$/.test(normalized)) {
    return {
      ok: false,
      error: `${label} doit être un nombre valide (ex : 12.50).`,
    };
  }

  const decimalPart = normalized.split('.')[1];
  if (decimalPart && decimalPart.length > 2) {
    return {
      ok: false,
      error: `${label} accepte au maximum 2 décimales exactes (ex : 12.50). Aucun arrondissement automatique n'est effectué.`,
    };
  }

  const value = Number(normalized);
  if (!Number.isFinite(value)) {
    return { ok: false, error: `${label} est invalide.` };
  }

  if (value < min) {
    return {
      ok: false,
      error: `${label} doit être supérieur ou égal à $${formatExactUsd(min)}.`,
    };
  }

  return { ok: true, value, raw: normalized };
}

/**
 * Formate un montant USD sans perdre de précision ni arrondir un montant comportant plus de 2 décimales.
 */
export function formatExactUsd(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '0.00';
  const raw = String(value).trim();
  if (/^-?\d+(\.\d+)?$/.test(raw)) {
    const [intPart, decPart = ''] = raw.split('.');
    if (decPart.length >= 2) {
      return `${intPart}.${decPart}`;
    }
    return `${intPart}.${decPart.padEnd(2, '0')}`;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return '0.00';
  return num.toString().includes('.') ? num.toString().replace(/\.(\d)$/, '.$10') : `${num}.00`;
}
