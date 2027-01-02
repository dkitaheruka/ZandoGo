export const PAYMENT_REMINDER_INTERVAL_DAYS = 7;
export const PAYMENT_REMINDER_INTERVAL_MS = PAYMENT_REMINDER_INTERVAL_DAYS * 24 * 60 * 60 * 1000;
export const PAYMENT_REMINDER_NOTIFICATION_TYPE = 'order.payment_reminder';
export const PAYMENT_REMINDER_AUDIT_ACTION = 'order.payment_reminder_preference';

export interface ReminderEligibilityInput {
  status: string;
  paidAt?: Date | string | null;
  hasSuccessfulPayment?: boolean;
  createdAt: Date | string;
  reminderDisabled?: boolean;
  lastReminderSentAt?: Date | string | null;
  now?: Date;
}

export interface AuditPreferenceEntry {
  entityId: string;
  afterState: unknown;
  createdAt: Date | string;
}

export interface ReminderNotificationEntry {
  data: unknown;
  createdAt: Date | string;
}

function toTimestamp(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function isReminderDisabledInState(afterState: unknown): boolean {
  if (!afterState || typeof afterState !== 'object') return false;
  return (afterState as { disabled?: unknown }).disabled === true;
}

/**
 * Construit la carte `orderId -> disabled` en retenant l'entrée la plus récente
 * par commande.
 */
export function extractLatestReminderPreferences(
  entries: AuditPreferenceEntry[],
): Map<string, boolean> {
  const sorted = [...entries].sort((a, b) => {
    const tA = toTimestamp(a.createdAt) ?? 0;
    const tB = toTimestamp(b.createdAt) ?? 0;
    return tB - tA;
  });

  const map = new Map<string, boolean>();
  for (const entry of sorted) {
    if (!entry.entityId || map.has(entry.entityId)) continue;
    map.set(entry.entityId, isReminderDisabledInState(entry.afterState));
  }
  return map;
}

/**
 * Construit la carte `orderId -> dernière date d'envoi de rappel`.
 */
export function extractLatestReminderDates(
  entries: ReminderNotificationEntry[],
): Map<string, Date> {
  const map = new Map<string, Date>();
  for (const entry of entries) {
    if (!entry.data || typeof entry.data !== 'object') continue;
    const orderId = (entry.data as { orderId?: unknown }).orderId;
    if (typeof orderId !== 'string' || !orderId) continue;

    const ts = toTimestamp(entry.createdAt);
    if (ts === null) continue;

    const prev = map.get(orderId);
    if (!prev || ts > prev.getTime()) {
      map.set(orderId, new Date(ts));
    }
  }
  return map;
}

/**
 * Une commande impayée devient éligible après 1 semaine sans paiement,
 * puis une nouvelle fois chaque semaine tant qu'elle reste non payée et
 * que le client n'a pas désactivé le rappel pour cette unique commande.
 */
export function isOrderEligibleForPaymentReminder(input: ReminderEligibilityInput): boolean {
  if (input.status !== 'PENDING_PAYMENT') return false;
  if (input.paidAt) return false;
  if (input.hasSuccessfulPayment) return false;
  if (input.reminderDisabled) return false;

  const nowMs = (input.now ?? new Date()).getTime();
  const createdMs = toTimestamp(input.createdAt);
  if (createdMs === null) return false;
  if (nowMs - createdMs < PAYMENT_REMINDER_INTERVAL_MS) return false;

  const lastSentMs = toTimestamp(input.lastReminderSentAt);
  if (lastSentMs !== null && nowMs - lastSentMs < PAYMENT_REMINDER_INTERVAL_MS) {
    return false;
  }

  return true;
}

export function formatReminderDelayLabel(createdAt: Date | string, now = new Date()): string {
  const createdMs = toTimestamp(createdAt);
  if (createdMs === null) return '1 semaine';
  const weeks = Math.max(1, Math.floor((now.getTime() - createdMs) / PAYMENT_REMINDER_INTERVAL_MS));
  return weeks === 1 ? '1 semaine' : `${weeks} semaines`;
}
