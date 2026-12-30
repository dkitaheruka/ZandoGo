import { Injectable, UseGuards } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service';
import { WsJwtGuard } from '../../common/realtime/ws-jwt.guard';
import { ChatService } from './chat.service';
import { NotificationsGateway } from './notifications.gateway';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';

@Injectable()
@WebSocketGateway({ namespace: '/chat' })
export class ChatGateway {
  @WebSocketServer()
  private server: Server;

  constructor(
    private readonly chatService: ChatService,
    private readonly notifications: NotificationsGateway,
    private readonly prisma: PrismaService,
  ) {}

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('chat:join')
  async joinConversation(@ConnectedSocket() client: Socket, @MessageBody() conversationId: string) {
    // Sans cette vérification, n'importe quel utilisateur connecté pouvait rejoindre
    // la room d'une conversation et lire les messages des autres en direct.
    const user = client.data.user as AuthenticatedUser;
    try {
      await this.chatService.assertParticipant(user.id, conversationId);
    } catch {
      throw new WsException('Conversation introuvable');
    }
    client.join(`conversation:${conversationId}`);
  }

  private async notifyChatRecipients(
    conversationId: string,
    senderId: string,
    preview: string,
  ) {
    try {
      const [participants, sender] = await Promise.all([
        this.prisma.conversationParticipant.findMany({
          where: { conversationId },
          select: { userId: true },
        }),
        this.prisma.user.findUnique({
          where: { id: senderId },
          select: { fullName: true, email: true },
        }),
      ]);
      const senderLabel = sender?.fullName || sender?.email || 'Utilisateur ZandoGo';
      const body = preview.trim().slice(0, 140) || 'Nouvelle pièce jointe reçue.';
      await this.notifications.notifyUsers(
        participants.map((p) => p.userId),
        {
          type: 'chat.message',
          title: `Nouveau message · ${senderLabel}`,
          body,
          data: { conversationId, senderId },
        },
        senderId,
      );
    } catch {
      // Ne jamais bloquer la diffusion temps réel du message
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('message:send')
  async sendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody()
    body: {
      conversationId: string;
      content: string;
      attachmentUrl?: string;
      senderLanguage?: string;
      targetLanguage?: string;
      autoTranslate?: boolean;
      preferredModel?: string;
    },
  ) {
    const user = client.data.user as AuthenticatedUser;
    const rawContent = typeof body?.content === 'string' ? body.content : '';
    const hasAttachment = typeof body?.attachmentUrl === 'string' && body.attachmentUrl.trim().length > 0;
    if (
      !body?.conversationId ||
      rawContent.length > 4000 ||
      (rawContent.trim().length === 0 && !hasAttachment)
    ) {
      throw new WsException('Contenu de message ou pièce jointe invalide');
    }
    const message = await this.chatService.sendMessage(
      user,
      body.conversationId,
      rawContent,
      body.attachmentUrl,
      {
        senderLanguage: body.senderLanguage,
        targetLanguage: body.targetLanguage,
        autoTranslate: body.autoTranslate,
        preferredModel: body.preferredModel,
      },
    );

    this.server.to(`conversation:${body.conversationId}`).emit('message:new', message);
    void this.notifyChatRecipients(body.conversationId, user.id, rawContent || 'Nouvelle pièce jointe');
    return message;
  }

  emitMessage(conversationId: string, message: unknown, senderId?: string, preview?: string) {
    this.server?.to(`conversation:${conversationId}`).emit('message:new', message);
    if (senderId) {
      void this.notifyChatRecipients(conversationId, senderId, preview || 'Nouveau message');
    }
  }

  @UseGuards(WsJwtGuard)
  @SubscribeMessage('message:read')
  async markRead(@ConnectedSocket() client: Socket, @MessageBody() conversationId: string) {
    const user = client.data.user as AuthenticatedUser;
    await this.chatService.markRead(user, conversationId);
    this.server.to(`conversation:${conversationId}`).emit('message:read', { conversationId, userId: user.id });
  }
}
