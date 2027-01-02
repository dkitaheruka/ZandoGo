import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { RoleName } from '@prisma/client';
import { normalizeAiLanguage } from '../../common/commerce-rules';
import { haversineDistanceKm } from '../../common/geo/haversine';
import {
  getStoreDeliveryConfigKey,
  parseStoreDeliveryConfig,
} from '../vendors/store-delivery-config.helper';
import { isSafeChatAttachmentUrl } from '../../common/security-rules';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { AssistantService } from '../assistant/assistant.service';
import { UploadsService } from '../uploads/uploads.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StartConversationDto } from './dto/start-conversation.dto';
import { PresenceService } from './presence.service';

export interface SendMessageOptions {
  senderLanguage?: string;
  targetLanguage?: string;
  autoTranslate?: boolean;
  preferredModel?: string;
}

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assistant: AssistantService,
    private readonly uploads: UploadsService,
    private readonly presence: PresenceService,
  ) {}

  private async hydrateAttachmentUrl<T extends { attachmentUrl?: string | null }>(msg: T): Promise<T> {
    if (msg.attachmentUrl && msg.attachmentUrl.startsWith('chat/')) {
      try {
        return {
          ...msg,
          attachmentUrl: await this.uploads.signedReadUrl(msg.attachmentUrl),
        };
      } catch {
        return msg;
      }
    }
    return msg;
  }

  private async resolveRecipientId(user: AuthenticatedUser, dto: StartConversationDto): Promise<string> {
    if (dto.otherUserId && dto.otherUserId !== user.id) {
      const explicit = await this.prisma.user.findUnique({ where: { id: dto.otherUserId } });
      if (explicit && explicit.status !== 'BANNED' && explicit.status !== 'SUSPENDED') {
        return explicit.id;
      }
    }

    if (dto.storeId && dto.storeId !== 'store-logistics') {
      const store = await this.prisma.vendorStore.findUnique({ where: { id: dto.storeId } });
      if (store && store.ownerId !== user.id) return store.ownerId;
    }

    if (dto.productId) {
      const product = await this.prisma.product.findUnique({
        where: { id: dto.productId },
        include: { store: { select: { ownerId: true } } },
      });
      if (product?.store?.ownerId && product.store.ownerId !== user.id) {
        return product.store.ownerId;
      }
    }

    if (dto.orderId && dto.type === 'CUSTOMER_DELIVERY') {
      const assigned = await this.prisma.delivery.findFirst({
        where: { subOrder: { orderId: dto.orderId }, agentId: { not: null } },
        include: {
          agent: true,
          subOrder: { include: { order: { select: { customerId: true } } } },
        },
      });
      if (assigned?.agent?.userId && assigned.agent.userId !== user.id) {
        return assigned.agent.userId;
      }
      if (
        assigned?.agent?.userId === user.id &&
        assigned.subOrder?.order?.customerId &&
        assigned.subOrder.order.customerId !== user.id
      ) {
        return assigned.subOrder.order.customerId;
      }
      const activeAgent = await this.prisma.deliveryAgent.findFirst({
        where: { userId: { not: user.id }, status: { in: ['AVAILABLE', 'BUSY'] } },
        orderBy: { id: 'asc' },
      });
      if (activeAgent) return activeAgent.userId;
      const anyAgent = await this.prisma.deliveryAgent.findFirst({
        where: { userId: { not: user.id } },
        orderBy: { id: 'asc' },
      });
      if (anyAgent) return anyAgent.userId;
    }

    if (dto.orderId) {
      const subOrder = await this.prisma.orderSubOrder.findFirst({
        where: { orderId: dto.orderId },
        include: { store: { select: { ownerId: true } } },
      });
      if (subOrder?.store?.ownerId && subOrder.store.ownerId !== user.id) {
        return subOrder.store.ownerId;
      }
    }

    const fallbackUser = await this.prisma.user.findFirst({
      where: {
        id: { not: user.id },
        status: 'ACTIVE',
        roles: { some: { role: { in: [RoleName.ADMIN, RoleName.SUPER_ADMIN, RoleName.DELIVERY_AGENT, RoleName.VENDOR_OWNER] } } },
      },
      orderBy: { createdAt: 'asc' },
    });
    if (!fallbackUser) {
      throw new NotFoundException('Aucun interlocuteur disponible pour démarrer la conversation');
    }
    return fallbackUser.id;
  }

  private formatMessage<T extends { metadata?: unknown; location?: unknown; deliveryProposal?: unknown }>(
    msg: T,
  ): T {
    const meta =
      msg.metadata && typeof msg.metadata === 'object'
        ? (msg.metadata as Record<string, any>)
        : null;
    if (!meta) return msg;

    const patch: Record<string, unknown> = {};
    if (meta.kind === 'LOCATION' && typeof meta.googleMapsUrl === 'string' && !msg.location) {
      try {
        const parsed = new URL(meta.googleMapsUrl.trim());
        const allowedHosts = new Set(['google.com', 'www.google.com', 'maps.google.com', 'maps.app.goo.gl', 'goo.gl']);
        if (parsed.protocol === 'https:' && allowedHosts.has(parsed.hostname)) {
          patch.location = {
            lat: Number(meta.lat) || 0,
            lng: Number(meta.lng) || 0,
            label: typeof meta.label === 'string' && meta.label.trim() ? meta.label.trim() : 'Position partagée',
            googleMapsUrl: parsed.href,
            ...(typeof meta.distanceKm === 'number' && Number.isFinite(meta.distanceKm)
              ? { distanceKm: meta.distanceKm }
              : {}),
          };
        }
      } catch {
        // Ignore malformed legacy URL metadata
      }
    }

    if (meta.kind === 'DELIVERY_OFFER' && typeof meta.feeUsd === 'number' && !msg.deliveryProposal) {
      patch.deliveryProposal = {
        action: meta.action,
        feeUsd: meta.feeUsd,
      };
    }

    return Object.keys(patch).length > 0 ? { ...msg, ...patch } : msg;
  }

  private formatConversation<T extends { metadata?: unknown; messages?: any[]; participants?: { userId: string }[] }>(
    conv: T,
    userId?: string,
  ) {
    const meta =
      conv.metadata && typeof conv.metadata === 'object'
        ? (conv.metadata as Record<string, any>)
        : {};
    const messages = (conv.messages || []).map((m) => this.formatMessage(m));
    const unreadCount = userId
      ? messages.filter((m) => m.senderId !== userId && !m.readAt).length
      : 0;
    const otherParticipant = userId
      ? (conv.participants || []).find((p) => p.userId !== userId)
      : undefined;
    const otherUserId = otherParticipant?.userId;
    const otherPresence = otherUserId ? this.presence.getUserStatus(otherUserId) : undefined;
    return {
      ...meta,
      ...conv,
      ...(conv.messages ? { messages } : {}),
      unreadCount,
      ...(otherUserId
        ? {
            otherUserId,
            otherUserOnline: otherPresence?.isOnline ?? false,
            otherUserLastSeenAt: otherPresence?.lastSeenAt ?? null,
          }
        : {}),
    };
  }

  async startConversation(user: AuthenticatedUser, dto: StartConversationDto) {
    const recipientId = await this.resolveRecipientId(user, dto);
    if (user.id === recipientId) {
      throw new BadRequestException('Une conversation ne peut pas être ouverte avec soi-même');
    }

    const recipient = await this.prisma.user.findUnique({ where: { id: recipientId } });
    if (!recipient || recipient.status === 'BANNED' || recipient.status === 'SUSPENDED') {
      throw new NotFoundException('Utilisateur introuvable');
    }

    const meta = {
      ...(dto.orderNumber ? { orderNumber: dto.orderNumber } : {}),
      ...(dto.storeId ? { storeId: dto.storeId } : {}),
      ...(dto.storeName ? { storeName: dto.storeName } : {}),
      ...(dto.productId ? { productId: dto.productId } : {}),
      ...(dto.productTitle ? { productTitle: dto.productTitle } : {}),
      ...(dto.productImage ? { productImage: dto.productImage } : {}),
      ...(dto.productPriceUsd !== undefined ? { productPriceUsd: dto.productPriceUsd } : {}),
    };

    const existing = await this.prisma.conversation.findFirst({
      where: {
        type: dto.type,
        orderId: dto.orderId ?? null,
        AND: [
          { participants: { some: { userId: user.id } } },
          { participants: { some: { userId: recipientId } } },
        ],
      },
      include: { participants: true, messages: { orderBy: { sentAt: 'asc' }, take: 50 } },
    });
    if (existing) {
      const nextMeta = {
        ...((existing.metadata as Record<string, any> | null) || {}),
        ...meta,
      };
      const updated = Object.keys(meta).length > 0
        ? await this.prisma.conversation.update({
            where: { id: existing.id },
            data: { metadata: nextMeta },
            include: { participants: true, messages: { orderBy: { sentAt: 'asc' }, take: 50 } },
          })
        : existing;
      return this.formatConversation(updated, user.id);
    }

    const created = await this.prisma.conversation.create({
      data: {
        type: dto.type,
        orderId: dto.orderId,
        metadata: Object.keys(meta).length > 0 ? meta : undefined,
        participants: {
          create: [{ userId: user.id }, { userId: recipientId }],
        },
      },
      include: { participants: true, messages: { orderBy: { sentAt: 'asc' }, take: 50 } },
    });
    return this.formatConversation(created, user.id);
  }

  async listConversations(user: AuthenticatedUser) {
    const convs = await this.prisma.conversation.findMany({
      where: { participants: { some: { userId: user.id } } },
      include: {
        participants: true,
        messages: { orderBy: { sentAt: 'asc' }, take: 50 },
      },
      orderBy: { id: 'desc' },
    });
    return Promise.all(
      convs.map(async (conv) =>
        this.formatConversation(
          {
            ...conv,
            messages: await Promise.all(conv.messages.map((m) => this.hydrateAttachmentUrl(m))),
          },
          user.id,
        ),
      ),
    );
  }

  async shareLocation(
    user: AuthenticatedUser,
    conversationId: string,
    dto: { lat: number; lng: number; label?: string; googleMapsUrl?: string },
  ) {
    await this.assertParticipant(user.id, conversationId);
    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conv) throw new NotFoundException('Conversation introuvable');

    let googleMapsUrl = `https://www.google.com/maps/search/?api=1&query=${dto.lat},${dto.lng}`;
    if (dto.googleMapsUrl) {
      let sharedUrl: URL;
      try {
        sharedUrl = new URL(dto.googleMapsUrl);
      } catch {
        throw new BadRequestException('Lien Google Maps invalide');
      }
      const allowedHosts = new Set(['google.com', 'www.google.com', 'maps.google.com', 'maps.app.goo.gl', 'goo.gl']);
      if (sharedUrl.protocol !== 'https:' || !allowedHosts.has(sharedUrl.hostname)) {
        throw new BadRequestException('Le lien doit provenir de Google Maps en HTTPS');
      }
      googleMapsUrl = sharedUrl.href;
    }

    let isDirectionsUrl = false;
    try {
      const parsed = new URL(googleMapsUrl);
      isDirectionsUrl =
        /^\/maps\/dir(?:\/|$)/i.test(parsed.pathname) ||
        parsed.searchParams.has('destination') ||
        parsed.searchParams.has('daddr');
    } catch {
      isDirectionsUrl = false;
    }

    let distanceKm: number | null = null;
    if (conv.type === 'CUSTOMER_DELIVERY' && conv.orderId) {
      const pickup = await this.prisma.delivery.findFirst({
        where: { subOrder: { orderId: conv.orderId } },
        select: { pickupLat: true, pickupLng: true },
        orderBy: { createdAt: 'asc' },
      });
      if (pickup) {
        distanceKm = Number(
          haversineDistanceKm(pickup.pickupLat, pickup.pickupLng, dto.lat, dto.lng).toFixed(1),
        );
      }
    }

    const location = {
      lat: dto.lat,
      lng: dto.lng,
      label: dto.label || (isDirectionsUrl ? 'Itinéraire partagé' : 'Position partagée'),
      googleMapsUrl,
    };

    const nextMeta = {
      ...((conv.metadata as Record<string, any> | null) || {}),
      clientLocation: location,
      distanceKm,
    };

    const contentPrefix = isDirectionsUrl
      ? 'Itinéraire Google Maps partagé'
      : 'Position Google Maps partagée';

    const [message] = await this.prisma.$transaction([
      this.prisma.message.create({
        data: {
          conversationId,
          senderId: user.id,
          content: `${contentPrefix} : ${location.label}${distanceKm !== null ? ` (${distanceKm} km du point de retrait)` : ''} — ${googleMapsUrl}`,
          sourceLanguage: 'fr',
          metadata: { kind: 'LOCATION', ...location, distanceKm },
        },
      }),
      this.prisma.conversation.update({
        where: { id: conversationId },
        data: { metadata: nextMeta },
      }),
    ]);

    if (conv.type === 'CUSTOMER_DELIVERY' && conv.orderId && distanceKm !== null) {
      await this.prisma.delivery.updateMany({
        where: { subOrder: { orderId: conv.orderId } },
        data: {
          dropoffLat: dto.lat,
          dropoffLng: dto.lng,
          distanceKm,
          clientGoogleMapsUrl: googleMapsUrl,
        },
      });
    }

    return { location, distanceKm, message: this.formatMessage(message) };
  }

  async sendDeliveryOffer(
    user: AuthenticatedUser,
    conversationId: string,
    dto: { action: 'PROPOSE' | 'ACCEPT' | 'COUNTER'; feeUsd: number },
  ) {
    await this.assertParticipant(user.id, conversationId);
    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conv) throw new NotFoundException('Conversation introuvable');
    if (conv.type !== 'CUSTOMER_DELIVERY' || !conv.orderId) {
      throw new BadRequestException('Cette conversation ne concerne pas une livraison associée à une commande.');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: conv.orderId },
      include: {
        subOrders: {
          include: { delivery: { include: { agent: true } } },
        },
      },
    });
    if (!order) throw new NotFoundException('Commande introuvable');
    const isCustomer = order.customerId === user.id;
    const isAssignedDriver = order.subOrders.some((subOrder) => subOrder.delivery?.agent?.userId === user.id);
    if (!isCustomer && !isAssignedDriver) {
      throw new BadRequestException('Seul le client ou le livreur attribué peut négocier le tarif.');
    }
    if (order.status !== 'PENDING_PAYMENT') {
      throw new BadRequestException('Après paiement, utilisez le suivi de la commande pour approuver un supplément.');
    }

    const storeIds = Array.from(new Set(order.subOrders.map((so) => so.storeId)));
    if (storeIds.length > 0) {
      const cfgRows = await this.prisma.platformSetting.findMany({
        where: { key: { in: storeIds.map(getStoreDeliveryConfigKey) } },
        select: { key: true, value: true },
      });
      const cfgMap = new Map(
        cfgRows.map((row) => [
          row.key.slice('store_delivery_config:'.length),
          parseStoreDeliveryConfig(row.value),
        ]),
      );
      const allNonNegotiable = storeIds.every((sid) => {
        const cfg = cfgMap.get(sid);
        return cfg && cfg.fixedFeeUsd !== null && !cfg.negotiableWithClient;
      });
      if (allNonNegotiable) {
        throw new BadRequestException(
          'La boutique a défini un tarif de livraison fixe non négociable.',
        );
      }
    }

    const metadata = (conv.metadata as Record<string, unknown> | null) || {};
    const previousOffer =
      metadata.deliveryNegotiation && typeof metadata.deliveryNegotiation === 'object'
        ? (metadata.deliveryNegotiation as Record<string, unknown>)
        : {};
    const previousProposer = typeof previousOffer.proposedByUserId === 'string'
      ? previousOffer.proposedByUserId
      : null;
    if (
      dto.action === 'ACCEPT' &&
      (!previousProposer || previousProposer === user.id || previousOffer.status === 'AGREED')
    ) {
      throw new BadRequestException('Une nouvelle proposition de l’autre partie est requise avant acceptation.');
    }
    if (dto.action === 'ACCEPT' && !Number.isFinite(Number(previousOffer.feeUsd))) {
      throw new BadRequestException('Aucune proposition valide n’attend votre décision.');
    }
    const requestedFee = Number(dto.feeUsd);
    if (dto.action !== 'ACCEPT' && (!Number.isFinite(requestedFee) || requestedFee <= 0)) {
      throw new BadRequestException('Le tarif proposé est invalide.');
    }
    const feeUsd = dto.action === 'ACCEPT' ? Number(previousOffer.feeUsd) : requestedFee;
    const status = dto.action === 'ACCEPT' ? 'AGREED' : 'PROPOSED';
    const deliveryNegotiation = {
      status,
      feeUsd,
      proposedByUserId: dto.action === 'ACCEPT' ? previousProposer : user.id,
      acceptedByUserId: dto.action === 'ACCEPT' ? user.id : null,
    };

    const nextMeta = {
      ...metadata,
      deliveryNegotiation,
    };

    const label =
      dto.action === 'ACCEPT'
        ? `Tarif de livraison accepté à $${feeUsd.toFixed(2)}.`
        : dto.action === 'COUNTER'
        ? `Contre-offre de livraison : $${feeUsd.toFixed(2)}.`
        : `Proposition de tarif livraison : $${feeUsd.toFixed(2)}.`;

    const saved = await this.prisma.$transaction(async (tx) => {
      const message = await tx.message.create({
        data: {
          conversationId,
          senderId: user.id,
          content: label,
          sourceLanguage: 'fr',
          metadata: { kind: 'DELIVERY_OFFER', action: dto.action, feeUsd },
        },
      });
      await tx.conversation.update({
        where: { id: conversationId },
        data: { metadata: nextMeta },
      });

      let updatedOrder: { id: string; deliveryFee: number; total: number } | undefined;
      if (dto.action === 'ACCEPT') {
        const nextTotal = Number((Number(order.total) - Number(order.shippingFee) + feeUsd).toFixed(2));
        const updated = await tx.order.update({
          where: { id: order.id, status: 'PENDING_PAYMENT' },
          data: { shippingFee: feeUsd, total: nextTotal },
        });
        await tx.delivery.updateMany({
          where: { subOrder: { orderId: order.id } },
          data: {
            negotiatedFeeUsd: feeUsd,
            estimatedFee: feeUsd,
            feeNegotiationStatus: 'AGREED',
          },
        });
        updatedOrder = {
          id: updated.id,
          deliveryFee: Number(updated.shippingFee),
          total: Number(updated.total),
        };
      } else {
        await tx.delivery.updateMany({
          where: { subOrder: { orderId: order.id } },
          data: {
            negotiatedFeeUsd: feeUsd,
            feeNegotiationStatus: isCustomer ? 'PENDING_DRIVER' : 'COUNTERED',
          },
        });
      }

      return { message, order: updatedOrder };
    });

    return {
      order: saved.order,
      deliveryNegotiation,
      message: this.formatMessage(saved.message),
    };
  }

  async assertParticipant(userId: string, conversationId: string): Promise<void> {
    const participant = await this.prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: { conversationId: true },
    });
    if (!participant) throw new NotFoundException('Conversation introuvable');
  }

  async listMessages(user: AuthenticatedUser, conversationId: string) {
    await this.assertParticipant(user.id, conversationId);
    const rows = await this.prisma.message.findMany({
      where: { conversationId },
      orderBy: { sentAt: 'asc' },
      take: 200,
    });
    return Promise.all(rows.map(async (m) => this.formatMessage(await this.hydrateAttachmentUrl(m))));
  }

  async sendMessage(
    user: AuthenticatedUser,
    conversationId: string,
    content?: string,
    attachmentUrl?: string,
    options?: SendMessageOptions,
  ) {
    await this.assertParticipant(user.id, conversationId);
    const normalizedContent = (content ?? '').trim();
    const trimmedAttachment = attachmentUrl?.trim() || undefined;
    if (!normalizedContent && !trimmedAttachment) {
      throw new BadRequestException('Un message ou une photo est requis');
    }
    if (normalizedContent.length > 4000) {
      throw new BadRequestException('Le message ne peut pas dépasser 4000 caractères');
    }
    if (trimmedAttachment) {
      if (!isSafeChatAttachmentUrl(trimmedAttachment)) {
        throw new BadRequestException('Pièce jointe photo invalide ou non autorisée');
      }
      if (trimmedAttachment.startsWith('chat/')) {
        this.uploads.assertOwnedKey(user, 'CHAT_IMAGE', trimmedAttachment);
      }
    }

    const participants = await this.prisma.conversationParticipant.findMany({
      where: { conversationId },
      select: { userId: true },
    });
    const participantUsers = await this.prisma.user.findMany({
      where: { id: { in: participants.map((p) => p.userId) } },
      select: { id: true, preferredLanguage: true },
    });

    const senderRecord = participantUsers.find((u) => u.id === user.id);
    const normalizeTarget = (value?: string | null) => {
      const target = String(value || '').trim().slice(0, 80);
      return /^[\p{L}\p{M}\s().-]+$/u.test(target) && target.toLowerCase() !== 'auto' ? target : 'fr';
    };
    let sourceLang = normalizeTarget(options?.senderLanguage || senderRecord?.preferredLanguage);
    const recipientTargets = new Set<string>();
    for (const u of participantUsers) {
      if (u.id !== user.id) {
        recipientTargets.add(normalizeTarget(u.preferredLanguage));
      }
    }
    if (options?.targetLanguage && options.targetLanguage.toLowerCase() !== 'auto') {
      recipientTargets.add(normalizeTarget(options.targetLanguage));
    }
    // Always ensure French is available when a client writes in Lingala/Kiswahili/English
    if (sourceLang !== 'fr') {
      recipientTargets.add('fr');
    }

    const translations: Record<string, string> = {};

    if (options?.autoTranslate !== false && normalizedContent) {
      for (const targetLang of recipientTargets) {
        if (targetLang === sourceLang && options?.senderLanguage) continue;
        try {
          const translated = await Promise.race([
            this.assistant.translateChatMessage({
              text: normalizedContent,
              sourceLanguage: options?.senderLanguage && options.senderLanguage !== 'auto' ? sourceLang : 'auto',
              targetLanguage: targetLang,
              preferredModel: options?.preferredModel,
            }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 4500)),
          ]);
          if (translated && translated.translatedText) {
            sourceLang = translated.detectedLanguage;
            if (translated.detectedLanguage !== targetLang) {
              translations[targetLang] = translated.translatedText;
            }
          }
        } catch {
          // Never block message delivery if AI translation is temporarily offline
        }
      }
    }

    const created = await this.prisma.message.create({
      data: {
        conversationId,
        senderId: user.id,
        content: normalizedContent,
        sourceLanguage: sourceLang,
        translations: Object.keys(translations).length > 0 ? translations : undefined,
        attachmentUrl: trimmedAttachment,
      },
    });

    const hydrated = await this.hydrateAttachmentUrl(created);

    return {
      ...hydrated,
    };
  }

  async translateMessage(
    user: AuthenticatedUser,
    messageId: string,
    targetLanguageRaw: string,
    preferredModel?: string,
  ) {
    const message = await this.prisma.message.findUnique({ where: { id: messageId } });
    if (!message) {
      throw new NotFoundException('Message introuvable');
    }
    await this.assertParticipant(user.id, message.conversationId);

    const targetLanguage = /^[\p{L}\p{M}\s().-]+$/u.test(targetLanguageRaw.trim())
      ? targetLanguageRaw.trim().slice(0, 80)
      : 'fr';
    const existingTranslations =
      (message.translations && typeof message.translations === 'object'
        ? (message.translations as Record<string, string>)
        : {}) || {};

    if (existingTranslations[targetLanguage]) {
      return {
        ...message,
        translatedText: existingTranslations[targetLanguage],
        targetLanguage,
        cached: true,
      };
    }

    const result = await this.assistant.translateChatMessage({
      text: message.content,
      sourceLanguage: 'auto',
      targetLanguage,
      preferredModel,
    });

    const nextTranslations: Record<string, string> = {
      ...existingTranslations,
      ...(result.detectedLanguage !== targetLanguage ? { [targetLanguage]: result.translatedText } : {}),
    };

    const updated = await this.prisma.message.update({
      where: { id: messageId },
      data: {
        sourceLanguage: result.detectedLanguage,
        translations: nextTranslations,
      },
    });

    return {
      ...updated,
      translatedText: result.translatedText,
      targetLanguage,
      cached: false,
    };
  }

  async markRead(user: AuthenticatedUser, conversationId: string) {
    await this.assertParticipant(user.id, conversationId);
    return this.prisma.message.updateMany({
      where: { conversationId, senderId: { not: user.id }, readAt: null },
      data: { readAt: new Date() },
    });
  }
}

