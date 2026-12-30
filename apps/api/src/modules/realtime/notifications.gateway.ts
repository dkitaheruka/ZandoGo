import { Injectable, Logger, UseGuards } from '@nestjs/common';
import {
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Prisma, RoleName } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { WsJwtGuard } from '../../common/realtime/ws-jwt.guard';

export interface PushNotificationParams {
  userId: string;
  type: string;
  title: string;
  body: string;
  // JSON sérialisable uniquement : vérifié à la compilation chez chaque appelant
  data?: Prisma.InputJsonObject;
}

export type BroadcastNotificationParams = Omit<PushNotificationParams, 'userId'>;

@Injectable()
@WebSocketGateway({ namespace: '/notifications' })
export class NotificationsGateway implements OnGatewayConnection {
  private readonly logger = new Logger(NotificationsGateway.name);

  @WebSocketServer()
  private server: Server;

  constructor(
    private readonly prisma: PrismaService,
    private readonly wsJwtGuard: WsJwtGuard,
  ) {}

  async handleConnection(client: Socket) {
    if (!(await this.wsJwtGuard.authenticate(client))) {
      client.disconnect();
      return;
    }

    const user = client.data?.user as { id: string } | undefined;
    if (!user) {
      client.disconnect();
      return;
    }
    // Room personnelle : chaque utilisateur ne reçoit que ses propres notifications
    client.join(`user:${user.id}`);
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('notification:mark_read')
  async markAsRead(client: Socket, notificationId: string) {
    const user = client.data.user as { id: string };
    await this.prisma.notification.updateMany({
      where: { id: notificationId, userId: user.id },
      data: { isRead: true },
    });
  }

  /**
   * Point d'entrée unique utilisé par TOUS les autres modules (vendors,
   * kyc, disputes, delivery, orders, negotiations, wallets, ads, chat...)
   * pour notifier un utilisateur. Centralise la double écriture :
   * persistance en base (historique + rattrapage hors-ligne) + diffusion
   * temps réel immédiate (déclenche l'alarme sonore & la bannière).
   */
  async notifyUser(params: PushNotificationParams) {
    const notification = await this.prisma.notification.create({
      data: {
        userId: params.userId,
        type: params.type,
        title: params.title,
        body: params.body,
        data: params.data,
      },
    });

    this.server?.to(`user:${params.userId}`).emit('notification:new', notification);

    return notification;
  }

  /** Envoie une notification à plusieurs utilisateurs sans jamais bloquer le flux métier. */
  async notifyUsers(
    userIds: (string | null | undefined)[],
    params: BroadcastNotificationParams,
    excludeUserId?: string,
  ) {
    const uniqueIds = Array.from(
      new Set(userIds.filter((id): id is string => Boolean(id && id !== excludeUserId))),
    );
    if (uniqueIds.length === 0) return;
    const results = await Promise.allSettled(
      uniqueIds.map((userId) => this.notifyUser({ ...params, userId })),
    );
    for (const r of results) {
      if (r.status === 'rejected') {
        this.logger.warn(`Échec notification opérateur (${params.type}): ${String(r.reason)}`);
      }
    }
  }

  /** Notifie tous les administrateurs et super-administrateurs actifs. */
  async notifyAdmins(params: BroadcastNotificationParams, excludeUserId?: string) {
    try {
      const roles = await this.prisma.userRole.findMany({
        where: { role: { in: [RoleName.ADMIN, RoleName.SUPER_ADMIN] } },
        select: { userId: true },
      });
      await this.notifyUsers(
        roles.map((r) => r.userId),
        params,
        excludeUserId,
      );
    } catch (err) {
      this.logger.warn(`Échec notification admins (${params.type}): ${String(err)}`);
    }
  }

  /** Notifie le propriétaire d'une boutique et tous les membres VENDOR_STAFF rattachés. */
  async notifyStoreOperators(
    storeId: string,
    params: BroadcastNotificationParams,
    excludeUserId?: string,
  ) {
    try {
      const [store, staffRoles] = await Promise.all([
        this.prisma.vendorStore.findUnique({
          where: { id: storeId },
          select: { ownerId: true },
        }),
        this.prisma.userRole.findMany({
          where: { role: RoleName.VENDOR_STAFF, scopeId: storeId },
          select: { userId: true },
        }),
      ]);
      await this.notifyUsers(
        [store?.ownerId, ...staffRoles.map((r) => r.userId)],
        params,
        excludeUserId,
      );
    } catch (err) {
      this.logger.warn(`Échec notification boutique ${storeId} (${params.type}): ${String(err)}`);
    }
  }

  /** Notifie les livreurs disponibles du pool plateforme (course disponible). */
  async notifyAvailableDeliveryAgents(
    params: BroadcastNotificationParams,
    excludeUserId?: string,
  ) {
    try {
      const agents = await this.prisma.deliveryAgent.findMany({
        where: { affiliation: 'PLATFORM_POOL', status: 'AVAILABLE' },
        select: { userId: true },
      });
      await this.notifyUsers(
        agents.map((a) => a.userId),
        params,
        excludeUserId,
      );
    } catch (err) {
      this.logger.warn(`Échec notification livreurs (${params.type}): ${String(err)}`);
    }
  }
}
