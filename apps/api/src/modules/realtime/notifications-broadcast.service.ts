import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, RoleName } from '@prisma/client';
import { randomUUID } from 'crypto';
import { AuditService } from '../../common/audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AssistantService } from '../assistant/assistant.service';
import type { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { AfricasTalkingSmsService } from './africastalking-sms.service';
import type { AdminBroadcastDto, BroadcastAudience } from './dto/admin-broadcast.dto';
import { NotificationsGateway } from './notifications.gateway';

interface RecipientRow {
  id: string;
  phone: string | null;
}

export function sanitizeSafeInternalRoute(route?: string): string | null {
  const trimmed = (route || '').trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    throw new BadRequestException('Le lien interne doit commencer par un seul "/" (ex: /products).');
  }
  return trimmed.slice(0, 160);
}

@Injectable()
export class NotificationsBroadcastService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsGateway: NotificationsGateway,
    private readonly audit: AuditService,
    private readonly sms: AfricasTalkingSmsService,
    private readonly assistant: AssistantService,
  ) {}

  private async resolveAudienceRecipients(audience: BroadcastAudience): Promise<RecipientRow[]> {
    const activeFilter = { status: { notIn: ['BANNED' as const, 'SUSPENDED' as const] } };

    if (audience === 'ALL_USERS') {
      return this.prisma.user.findMany({
        where: activeFilter,
        select: { id: true, phone: true },
      });
    }

    if (audience === 'ALL_VENDORS') {
      const [stores, roles] = await Promise.all([
        this.prisma.vendorStore.findMany({ select: { ownerId: true } }),
        this.prisma.userRole.findMany({
          where: { role: { in: [RoleName.VENDOR_OWNER, RoleName.VENDOR_STAFF] } },
          select: { userId: true },
        }),
      ]);
      const ids = Array.from(
        new Set([...stores.map((s) => s.ownerId), ...roles.map((r) => r.userId)].filter(Boolean)),
      );
      if (!ids.length) return [];
      return this.prisma.user.findMany({
        where: { id: { in: ids }, ...activeFilter },
        select: { id: true, phone: true },
      });
    }

    if (audience === 'ALL_DELIVERY') {
      const [agents, roles] = await Promise.all([
        this.prisma.deliveryAgent.findMany({ select: { userId: true } }),
        this.prisma.userRole.findMany({
          where: { role: RoleName.DELIVERY_AGENT },
          select: { userId: true },
        }),
      ]);
      const ids = Array.from(
        new Set([...agents.map((a) => a.userId), ...roles.map((r) => r.userId)].filter(Boolean)),
      );
      if (!ids.length) return [];
      return this.prisma.user.findMany({
        where: { id: { in: ids }, ...activeFilter },
        select: { id: true, phone: true },
      });
    }

    const customerRoles = await this.prisma.userRole.findMany({
      where: { role: RoleName.CUSTOMER },
      select: { userId: true },
    });
    const ids = Array.from(new Set(customerRoles.map((r) => r.userId).filter(Boolean)));
    if (!ids.length) return [];
    return this.prisma.user.findMany({
      where: { id: { in: ids }, ...activeFilter },
      select: { id: true, phone: true },
    });
  }

  async getBroadcastAudiences() {
    const [vendors, customers, delivery, allUsers] = await Promise.all([
      this.resolveAudienceRecipients('ALL_VENDORS'),
      this.resolveAudienceRecipients('ALL_CUSTOMERS'),
      this.resolveAudienceRecipients('ALL_DELIVERY'),
      this.resolveAudienceRecipients('ALL_USERS'),
    ]);
    const summarize = (list: RecipientRow[]) => ({
      count: list.length,
      withPhoneCount: list.filter((u) => Boolean(u.phone && u.phone.trim())).length,
    });
    return {
      ALL_VENDORS: summarize(vendors),
      ALL_CUSTOMERS: summarize(customers),
      ALL_DELIVERY: summarize(delivery),
      ALL_USERS: summarize(allUsers),
    };
  }

  async listBroadcastHistory() {
    const logs = await this.prisma.auditLog.findMany({
      where: { action: 'notification.admin_broadcast' },
      orderBy: { createdAt: 'desc' },
      take: 30,
      include: { actor: { select: { id: true, fullName: true, email: true } } },
    });
    return logs.map((log) => ({
      id: log.id,
      createdAt: log.createdAt.toISOString(),
      actorName: log.actor?.fullName || log.actor?.email || 'Administrateur',
      ...((log.afterState && typeof log.afterState === 'object' ? log.afterState : {}) as Record<
        string,
        unknown
      >),
    }));
  }

  async sendAdminBroadcast(admin: AuthenticatedUser, dto: AdminBroadcastDto) {
    const safeRoute = sanitizeSafeInternalRoute(dto.actionRoute);
    const recipients = await this.resolveAudienceRecipients(dto.audience);
    if (recipients.length === 0) {
      throw new BadRequestException('Aucun destinataire actif trouvé pour cette audience.');
    }

    const baseTitle = dto.title.trim();
    const baseBody = dto.body.trim();
    let pool: Array<{ title: string; body: string }> = [{ title: baseTitle, body: baseBody }];
    let aiUsed = false;

    if (dto.variants && dto.variants.length > 0) {
      const cleaned = dto.variants
        .map((v) => ({ title: v.title.trim(), body: v.body.trim() }))
        .filter((v) => v.title && v.body);
      if (cleaned.length > 0) {
        pool = cleaned;
        aiUsed = true;
      }
    } else if (dto.varyWithAi) {
      try {
        const draft = await this.assistant.composeBroadcastDrafts({
          audience: dto.audience,
          topic: `${baseTitle} — ${baseBody}`,
          tone: dto.tone || 'WARM',
          channel: dto.sendSms ? 'both' : 'inapp',
          variantsCount: 3,
        });
        if (draft.variants.length > 0) {
          pool = [
            { title: baseTitle, body: baseBody },
            ...draft.variants.map((v) => ({ title: v.title, body: v.body })),
          ];
          aiUsed = true;
        }
      } catch {
        // Garde le message validé par l'admin si la génération de variantes complémentaires échoue
      }
    }

    const broadcastId = randomUUID();
    const now = new Date();
    const rows: Prisma.NotificationCreateManyInput[] = [];
    const livePayloads: Array<{ userId: string; payload: Record<string, unknown> }> = [];

    recipients.forEach((recipient, index) => {
      const chosen = pool[index % pool.length];
      const id = randomUUID();
      const data: Prisma.InputJsonObject = {
        broadcast: true,
        broadcastId,
        audience: dto.audience,
        ...(safeRoute ? { route: safeRoute } : {}),
        ...(pool.length > 1 ? { variantIndex: (index % pool.length) + 1 } : {}),
      };
      rows.push({
        id,
        userId: recipient.id,
        type: 'admin.broadcast',
        title: chosen.title,
        body: chosen.body,
        data,
        isRead: false,
        createdAt: now,
      });
      livePayloads.push({
        userId: recipient.id,
        payload: {
          id,
          userId: recipient.id,
          type: 'admin.broadcast',
          title: chosen.title,
          body: chosen.body,
          data,
          isRead: false,
          createdAt: now.toISOString(),
        },
      });
    });

    const CHUNK_SIZE = 500;
    for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
      await this.prisma.notification.createMany({
        data: rows.slice(i, i + CHUNK_SIZE),
      });
    }

    for (const item of livePayloads) {
      this.notificationsGateway.emitLiveNotification(item.userId, item.payload);
    }

    let smsSummary: { requested: boolean; sentCount: number; message: string } = {
      requested: Boolean(dto.sendSms),
      sentCount: 0,
      message: 'SMS non demandé.',
    };

    if (dto.sendSms) {
      const phones = Array.from(
        new Set(recipients.map((r) => (r.phone || '').trim()).filter(Boolean)),
      );
      if (phones.length > 0) {
        const smsText = `${baseTitle}: ${baseBody}`.slice(0, 155);
        const smsRes = await this.sms.sendBulkSms(phones, smsText);
        smsSummary = {
          requested: true,
          sentCount: smsRes.sentCount,
          message: smsRes.summaryMessage,
        };
      } else {
        smsSummary = {
          requested: true,
          sentCount: 0,
          message: 'Aucun numéro de téléphone enregistré pour cette audience.',
        };
      }
    }

    await this.audit.log({
      actorUserId: admin.id,
      action: 'notification.admin_broadcast',
      entityType: 'NotificationBroadcast',
      entityId: broadcastId,
      afterState: {
        audience: dto.audience,
        title: baseTitle,
        body: baseBody,
        recipientCount: recipients.length,
        variantsCount: pool.length,
        aiUsed,
        actionRoute: safeRoute,
        smsRequested: Boolean(dto.sendSms),
        smsSentCount: smsSummary.sentCount,
        smsSummary: smsSummary.message,
      },
    });

    return {
      broadcastId,
      audience: dto.audience,
      recipientCount: recipients.length,
      variantsCount: pool.length,
      aiUsed,
      sms: smsSummary,
    };
  }
}
