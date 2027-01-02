import { describe, expect, it } from 'bun:test';
import {
  extractLatestReminderDates,
  extractLatestReminderPreferences,
  formatReminderDelayLabel,
  isOrderEligibleForPaymentReminder,
  PAYMENT_REMINDER_INTERVAL_MS,
} from '../src/modules/orders/payment-reminder.helper';

describe('payment-reminder.helper', () => {
  const now = new Date('2027-01-15T12:00:00.000Z');
  const eightDaysAgo = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
  const sixDaysAgo = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const exactlySevenDaysAgo = new Date(now.getTime() - PAYMENT_REMINDER_INTERVAL_MS);

  it('refuses orders younger than 1 week', () => {
    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        createdAt: sixDaysAgo,
        now,
      }),
    ).toBe(false);
  });

  it('accepts unpaid orders at exactly 7 days with no previous reminder', () => {
    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        createdAt: exactlySevenDaysAgo,
        now,
      }),
    ).toBe(true);
  });

  it('refuses paid, cancelled, or confirmed orders', () => {
    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PAID',
        createdAt: eightDaysAgo,
        now,
      }),
    ).toBe(false);
    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        paidAt: sixDaysAgo,
        createdAt: eightDaysAgo,
        now,
      }),
    ).toBe(false);
    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        hasSuccessfulPayment: true,
        createdAt: eightDaysAgo,
        now,
      }),
    ).toBe(false);
  });

  it('respects per-order opt-out without affecting other orders', () => {
    const prefs = extractLatestReminderPreferences([
      {
        entityId: 'ord-1',
        afterState: { disabled: true },
        createdAt: '2027-01-10T10:00:00.000Z',
      },
      {
        entityId: 'ord-2',
        afterState: { disabled: true },
        createdAt: '2027-01-08T10:00:00.000Z',
      },
      {
        entityId: 'ord-2',
        afterState: { disabled: false },
        createdAt: '2027-01-12T10:00:00.000Z',
      },
    ]);

    expect(prefs.get('ord-1')).toBe(true);
    expect(prefs.get('ord-2')).toBe(false);
    expect(prefs.get('ord-3')).toBeUndefined();

    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        createdAt: eightDaysAgo,
        reminderDisabled: prefs.get('ord-1'),
        now,
      }),
    ).toBe(false);

    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        createdAt: eightDaysAgo,
        reminderDisabled: prefs.get('ord-2'),
        now,
      }),
    ).toBe(true);
  });

  it('repeats weekly until paid or disabled', () => {
    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        createdAt: new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000),
        lastReminderSentAt: sixDaysAgo,
        now,
      }),
    ).toBe(false);

    expect(
      isOrderEligibleForPaymentReminder({
        status: 'PENDING_PAYMENT',
        createdAt: new Date(now.getTime() - 20 * 24 * 60 * 60 * 1000),
        lastReminderSentAt: exactlySevenDaysAgo,
        now,
      }),
    ).toBe(true);
  });

  it('tracks the most recent reminder timestamp per orderId', () => {
    const map = extractLatestReminderDates([
      { data: { orderId: 'ord-1' }, createdAt: '2027-01-05T00:00:00.000Z' },
      { data: { orderId: 'ord-1' }, createdAt: '2027-01-12T00:00:00.000Z' },
      { data: { orderId: 'ord-2' }, createdAt: '2027-01-08T00:00:00.000Z' },
      { data: null, createdAt: '2027-01-14T00:00:00.000Z' },
    ]);

    expect(map.get('ord-1')?.toISOString()).toBe('2027-01-12T00:00:00.000Z');
    expect(map.get('ord-2')?.toISOString()).toBe('2027-01-08T00:00:00.000Z');
    expect(map.size).toBe(2);
  });

  it('formats delay labels clearly in French', () => {
    expect(formatReminderDelayLabel(exactlySevenDaysAgo, now)).toBe('1 semaine');
    expect(
      formatReminderDelayLabel(new Date(now.getTime() - 16 * 24 * 60 * 60 * 1000), now),
    ).toBe('2 semaines');
  });
});
