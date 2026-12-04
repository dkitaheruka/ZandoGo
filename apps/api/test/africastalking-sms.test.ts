import { afterEach, describe, expect, it } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { AuditService } from '../src/common/audit/audit.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { AfricasTalkingSmsService } from '../src/modules/realtime/africastalking-sms.service';
import {
  buildMessagingEndpoint,
  describeSmsStatusCode,
  filterOptedOutRecipients,
  isSuccessSmsStatusCode,
  normalizeSmsRecipient,
  parseAfricasTalkingResponse,
  resolveNetworkName,
  verifyAfricasTalkingCallbackToken,
} from '../src/modules/realtime/africastalking-sms.helpers';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Africa's Talking SMS protocol & compliance helpers", () => {
  it('normalizes local RDC and East African numbers to E.164 format', () => {
    expect(normalizeSmsRecipient('0820 001 122')).toBe('+243820001122');
    expect(normalizeSmsRecipient('+243 820-001-122')).toBe('+243820001122');
    expect(normalizeSmsRecipient('+254711123456')).toBe('+254711123456');
    expect(normalizeSmsRecipient('250788123456')).toBe('+250788123456');
    expect(normalizeSmsRecipient('')).toBe('');
  });

  describe("Africa's Talking SMS service", () => {
    it('posts a normalized recipient and reports provider-accepted messages', async () => {
      let requestUrl = '';
      let requestBody = '';
      globalThis.fetch = async (input, init) => {
        requestUrl = String(input);
        requestBody = String(init?.body || '');
        return new Response(
          JSON.stringify({
            SMSMessageData: {
              Message: 'Sent to 1/1',
              Recipients: [
                {
                  statusCode: 102,
                  number: '+243820001122',
                  status: 'Queued',
                  messageId: 'ATPid_QueuedSample',
                },
              ],
            },
          }),
          { status: 201 },
        );
      };

      const service = new AfricasTalkingSmsService(
        new ConfigService({
          AFRICASTALKING_API_KEY: 'test-key',
          AFRICASTALKING_USERNAME: 'sandbox',
          AFRICASTALKING_SENDER_ID: 'ZandoGo',
        }),
        {} as PrismaService,
        {} as AuditService,
      );
      const result = await service.sendSms('0820 001 122', 'Test message');

      expect(requestUrl).toBe('https://api.sandbox.africastalking.com/version1/messaging');
      expect(new URLSearchParams(requestBody).get('to')).toBe('+243820001122');
      expect(new URLSearchParams(requestBody).has('from')).toBe(false);
      expect(result.sent).toBe(true);
      expect(result.status).toBe('Queued');
      expect(result.messageId).toBe('ATPid_QueuedSample');
    });

    it('omits unregistered sender IDs from sandbox bulk requests', async () => {
      let requestBody = '';
      globalThis.fetch = async (_input, init) => {
        requestBody = String(init?.body || '');
        return new Response(
          JSON.stringify({
            SMSMessageData: {
              Message: 'Sent to 1/1',
              Recipients: [
                {
                  statusCode: 102,
                  number: '+243820001122',
                  status: 'Queued',
                  messageId: 'ATPid_BulkQueuedSample',
                },
              ],
            },
          }),
          { status: 201 },
        );
      };

      const service = new AfricasTalkingSmsService(
        new ConfigService({
          AFRICASTALKING_API_KEY: 'test-key',
          AFRICASTALKING_USERNAME: 'sandbox',
          AFRICASTALKING_SENDER_ID: 'ZandoGo',
        }),
        { platformSetting: { findUnique: async () => null } } as unknown as PrismaService,
        {} as AuditService,
      );
      const result = await service.sendBulkSms(['0820 001 122'], 'Sandbox bulk test');

      expect(result.sent).toBe(true);
      expect(new URLSearchParams(requestBody).has('from')).toBe(false);
    });

    it('reports provider rejections and skips network calls without an API key', async () => {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            SMSMessageData: {
              Message: 'Rejected',
              Recipients: [{ statusCode: 405, status: 'InsufficientBalance' }],
            },
          }),
          { status: 200 },
        );

      const configuredService = new AfricasTalkingSmsService(
        new ConfigService({
          AFRICASTALKING_API_KEY: 'test-key',
          AFRICASTALKING_USERNAME: 'sandbox',
        }),
        {} as PrismaService,
        {} as AuditService,
      );
      const rejected = await configuredService.sendSms('0820 001 122', 'Test message');

      expect(rejected.sent).toBe(false);
      expect(rejected.status).toBe('InsufficientBalance');

      globalThis.fetch = async () => {
        throw new Error('fetch should not run without an API key');
      };
      const unconfiguredService = new AfricasTalkingSmsService(
        new ConfigService({ AFRICASTALKING_USERNAME: 'sandbox' }),
        {} as PrismaService,
        {} as AuditService,
      );
      const skipped = await unconfiguredService.sendSms('0820 001 122', 'Sensitive OTP');

      expect(skipped.sent).toBe(false);
      expect(skipped.status).toBe('SKIPPED_NO_API_KEY');
    });

    it('defaults automatic notifications to enabled and persists admin changes per case', async () => {
      let storedValue: Record<string, boolean> | null = null;
      const prisma = {
        platformSetting: {
          findUnique: async () =>
            storedValue
              ? { value: storedValue, updatedAt: new Date('2026-01-01T00:00:00.000Z') }
              : null,
          upsert: async ({ update }: { update: { value: Record<string, boolean> } }) => {
            storedValue = update.value;
            return { value: storedValue, updatedAt: new Date('2026-01-02T00:00:00.000Z') };
          },
        },
      } as unknown as PrismaService;
      const audit = { log: async () => undefined } as unknown as AuditService;
      const service = new AfricasTalkingSmsService(new ConfigService({}), prisma, audit);

      expect(await service.isNotificationEnabled('PAYMENT_SUCCESS_CLIENT')).toBe(true);

      const updated = await service.updateNotificationSettings('admin-1', {
        PAYMENT_SUCCESS_CLIENT: false,
        DELIVERY_FEE_CREDITED_DELIVERY: false,
      });

      expect(updated.settings.PAYMENT_SUCCESS_CLIENT).toBe(false);
      expect(updated.settings.DELIVERY_FEE_CREDITED_DELIVERY).toBe(false);
      expect(updated.settings.PAYMENT_FAILED_CLIENT).toBe(true);
      expect(await service.isNotificationEnabled('PAYMENT_SUCCESS_CLIENT')).toBe(false);
    });

    it('rejects unknown notification settings and skips disabled SMS without contacting the provider', async () => {
      let storedValue: Record<string, boolean> = { PAYMENT_SUCCESS_CLIENT: false };
      const prisma = {
        platformSetting: {
          findUnique: async () => ({ value: storedValue, updatedAt: new Date() }),
          upsert: async ({ update }: { update: { value: Record<string, boolean> } }) => {
            storedValue = update.value;
            return { value: storedValue, updatedAt: new Date() };
          },
        },
      } as unknown as PrismaService;
      const audit = { log: async () => undefined } as unknown as AuditService;
      const service = new AfricasTalkingSmsService(
        new ConfigService({
          AFRICASTALKING_API_KEY: 'test-key',
          AFRICASTALKING_USERNAME: 'sandbox',
        }),
        prisma,
        audit,
      );
      globalThis.fetch = async () => {
        throw new Error('fetch should not run when the SMS case is disabled');
      };

      await expect(
        service.updateNotificationSettings('admin-1', { UNKNOWN_CASE: false }),
      ).rejects.toThrow('Cas SMS inconnu');
      const skipped = await service.sendSms('0820 001 122', 'Test', {
        notificationKey: 'PAYMENT_SUCCESS_CLIENT',
      });
      expect(skipped.sent).toBe(false);
      expect(skipped.status).toBe('SKIPPED_DISABLED');
    });
  });

  it('classifies Africa’s Talking statusCodes 100/101/102 as accepted and 401-502 as rejected', () => {
    expect(isSuccessSmsStatusCode(100)).toBe(true);
    expect(isSuccessSmsStatusCode(101)).toBe(true);
    expect(isSuccessSmsStatusCode(102)).toBe(true);

    expect(isSuccessSmsStatusCode(401)).toBe(false);
    expect(isSuccessSmsStatusCode(402)).toBe(false);
    expect(isSuccessSmsStatusCode(403)).toBe(false);
    expect(isSuccessSmsStatusCode(405)).toBe(false);
    expect(isSuccessSmsStatusCode(406)).toBe(false);
    expect(isSuccessSmsStatusCode(409)).toBe(false);
    expect(isSuccessSmsStatusCode(500)).toBe(false);
    expect(describeSmsStatusCode(405)).toBe('InsufficientBalance');
    expect(describeSmsStatusCode(406)).toBe('UserInBlacklist');
  });

  it('routes Sandbox to /version1/messaging and Live bulk_json to /version1/messaging/bulk', () => {
    expect(buildMessagingEndpoint({ isSandbox: true, mode: 'standard' })).toBe(
      'https://api.sandbox.africastalking.com/version1/messaging',
    );
    expect(buildMessagingEndpoint({ isSandbox: true, mode: 'bulk_json' })).toBe(
      'https://api.sandbox.africastalking.com/version1/messaging',
    );
    expect(buildMessagingEndpoint({ isSandbox: false, mode: 'standard' })).toBe(
      'https://api.africastalking.com/version1/messaging',
    );
    expect(buildMessagingEndpoint({ isSandbox: false, mode: 'bulk_json' })).toBe(
      'https://api.africastalking.com/version1/messaging/bulk',
    );
  });

  it('parses Africa’s Talking SMSMessageData response including cost, messageId, and rejections', () => {
    const okPayload = {
      SMSMessageData: {
        Message: 'Sent to 1/1 Total Cost: KES 0.8000',
        Recipients: [
          {
            statusCode: 101,
            number: '+243820001122',
            status: 'Success',
            cost: 'KES 0.8000',
            messageId: 'ATPid_SampleTxnId123',
          },
        ],
      },
    };
    const parsedOk = parseAfricasTalkingResponse(okPayload);
    expect(parsedOk.anyAccepted).toBe(true);
    expect(parsedOk.recipients[0].messageId).toBe('ATPid_SampleTxnId123');
    expect(parsedOk.recipients[0].cost).toBe('KES 0.8000');

    const failPayload = {
      SMSMessageData: {
        Message: 'Sent to 0/1 Total Cost: 0',
        Recipients: [
          {
            statusCode: 409,
            number: '+234800000000',
            status: 'DoNotDisturbRejection',
            cost: '0',
            messageId: 'None',
          },
        ],
      },
    };
    const parsedFail = parseAfricasTalkingResponse(failPayload);
    expect(parsedFail.anyAccepted).toBe(false);
    expect(parsedFail.recipients[0].accepted).toBe(false);
    expect(parsedFail.recipients[0].messageId).toBeUndefined();
  });

  it('excludes Bulk SMS Opt-Out numbers and deduplicates recipients', () => {
    const result = filterOptedOutRecipients(
      ['0820001122', '+243820001122', '+243991112233', '+250788000111'],
      ['+243991112233'],
    );
    expect(result.allowed).toEqual(['+243820001122', '+250788000111']);
    expect(result.excluded).toEqual(['+243991112233']);
  });

  it('resolves telco networkCode values and validates webhook token fail-closed in production', () => {
    expect(resolveNetworkName('63902')).toBe('Safaricom Kenya');
    expect(resolveNetworkName('63510')).toBe('MTN Rwanda');
    expect(resolveNetworkName('99999')).toBe('Athena (Sandbox)');

    expect(
      verifyAfricasTalkingCallbackToken({
        expectedSecret: undefined,
        providedToken: undefined,
        isProduction: true,
      }),
    ).toBe(false);
    expect(
      verifyAfricasTalkingCallbackToken({
        expectedSecret: 'secret-at-token-32-chars-minimum',
        providedToken: 'wrong-token',
        isProduction: true,
      }),
    ).toBe(false);
    expect(
      verifyAfricasTalkingCallbackToken({
        expectedSecret: 'secret-at-token-32-chars-minimum',
        providedToken: 'secret-at-token-32-chars-minimum',
        isProduction: true,
      }),
    ).toBe(true);
  });
});
