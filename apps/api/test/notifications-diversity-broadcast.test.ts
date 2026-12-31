import { describe, expect, it } from 'bun:test';
import { BadRequestException } from '@nestjs/common';
import { RoleName } from '@prisma/client';
import { AssistantService } from '../src/modules/assistant/assistant.service';
import { NotificationsBroadcastService } from '../src/modules/realtime/notifications-broadcast.service';
import type { NotificationsGateway } from '../src/modules/realtime/notifications.gateway';
import type { AuditService } from '../src/common/audit/audit.service';
import type { AfricasTalkingSmsService } from '../src/modules/realtime/africastalking-sms.service';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { ConfigService } from '@nestjs/config';
import type { FinanceService } from '../src/modules/finance/finance.service';

describe('AI Notification Diversity & Admin Broadcast', () => {
  it('rotates fallback phrasings across consecutive notifications and skips admin.broadcast', async () => {
    const logged: Array<{ finalText: string }> = [];
    const prisma = {
      platformSetting: { findUnique: async () => null },
      aiMessageLog: {
        create: async ({ data }: { data: { finalText: string } }) => {
          logged.push(data);
          return data;
        },
      },
    } as unknown as PrismaService;
    const config = {
      get: (key: string) => (key === 'AI_MODE' ? 'cloud' : undefined),
    } as unknown as ConfigService;

    const assistant = new AssistantService(
      config,
      prisma,
      {} as FinanceService,
      {} as AfricasTalkingSmsService,
    );

    const first = await assistant.diversifyNotificationText({
      type: 'order.created',
      title: 'Nouvelle commande',
      body: 'Votre commande ZG-101 d’un montant de $25.00 est bien enregistrée.',
      recipientRole: 'CLIENT',
    });
    const second = await assistant.diversifyNotificationText({
      type: 'order.created',
      title: 'Nouvelle commande',
      body: 'Votre commande ZG-101 d’un montant de $25.00 est bien enregistrée.',
      recipientRole: 'CLIENT',
    });

    expect(first.body).toContain('ZG-101');
    expect(first.body).toContain('$25.00');
    expect(second.body).toContain('ZG-101');
    expect(second.body).toContain('$25.00');
    expect(second.body).not.toBe(first.body);

    const broadcast = await assistant.diversifyNotificationText({
      type: 'admin.broadcast',
      title: 'Annonce',
      body: 'Message officiel identique pour vérification.',
    });
    expect(broadcast.body).toBe('Message officiel identique pour vérification.');
    expect(logged.length).toBeGreaterThanOrEqual(2);
  });

  it('sends admin broadcast to resolved audience, rotates variants, emits live socket events, and audits', async () => {
    const createdNotifications: Array<Record<string, unknown>> = [];
    const emitted: Array<{ userId: string; payload: Record<string, unknown> }> = [];
    const auditEntries: Array<Record<string, unknown>> = [];

    const prisma = {
      vendorStore: { findMany: async () => [{ ownerId: 'v1' }, { ownerId: 'v2' }] },
      userRole: {
        findMany: async ({ where }: { where: { role?: unknown } }) => {
          const r = where?.role;
          if (r && typeof r === 'object' && 'in' in r) {
            return [{ userId: 'v2' }, { userId: 'v3' }];
          }
          if (r === RoleName.CUSTOMER) {
            return [{ userId: 'c1' }, { userId: 'c2' }];
          }
          return [];
        },
      },
      deliveryAgent: { findMany: async () => [{ userId: 'd1' }] },
      user: {
        findMany: async ({ where }: { where?: { id?: { in?: string[] } } }) => {
          const ids = where?.id?.in || ['v1', 'v2', 'v3', 'c1', 'c2', 'd1'];
          return ids.map((id) => ({ id, phone: `+24382000${id}` }));
        },
      },
      notification: {
        createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
          createdNotifications.push(...data);
          return { count: data.length };
        },
      },
    } as unknown as PrismaService;

    const gateway = {
      emitLiveNotification: (userId: string, payload: Record<string, unknown>) => {
        emitted.push({ userId, payload });
      },
    } as unknown as NotificationsGateway;

    const audit = {
      log: async (entry: Record<string, unknown>) => {
        auditEntries.push(entry);
      },
    } as unknown as AuditService;

    const sms = {
      sendBulkSms: async (phones: string[]) => ({
        sent: true,
        provider: 'AFRICASTALKING' as const,
        totalRequested: phones.length,
        sentCount: phones.length,
        skippedOptOutCount: 0,
        summaryMessage: 'OK',
        recipients: [],
      }),
    } as unknown as AfricasTalkingSmsService;

    const service = new NotificationsBroadcastService(
      prisma,
      gateway,
      audit,
      sms,
      {} as AssistantService,
    );

    const res = await service.sendAdminBroadcast(
      { id: 'admin-1', roles: [RoleName.ADMIN] } as any,
      {
        audience: 'ALL_VENDORS',
        title: 'Mise à jour stock',
        body: 'Merci de vérifier vos stocks.',
        actionRoute: '/vendor',
        sendSms: true,
        variants: [
          { title: 'V1 Titre', body: 'Variante un pour boutiques.' },
          { title: 'V2 Titre', body: 'Variante deux pour boutiques.' },
        ],
      },
    );

    expect(res.recipientCount).toBe(3);
    expect(res.variantsCount).toBe(2);
    expect(res.aiUsed).toBe(true);
    expect(res.sms.sentCount).toBe(3);
    expect(createdNotifications.length).toBe(3);
    expect(createdNotifications[0].title).toBe('V1 Titre');
    expect(createdNotifications[1].title).toBe('V2 Titre');
    expect(createdNotifications[2].title).toBe('V1 Titre');
    expect(emitted.length).toBe(3);
    expect(auditEntries.length).toBe(1);
    expect(auditEntries[0].action).toBe('notification.admin_broadcast');

    await expect(
      service.sendAdminBroadcast(
        { id: 'admin-1', roles: [RoleName.ADMIN] } as any,
        {
          audience: 'ALL_CUSTOMERS',
          title: 'Test',
          body: 'Test route dangereuse',
          actionRoute: '//evil.example.com',
        },
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
