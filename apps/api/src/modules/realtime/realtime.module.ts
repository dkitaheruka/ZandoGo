import { Module } from '@nestjs/common';
import { AuditModule } from '../../common/audit/audit.module';
import { WsJwtGuard } from '../../common/realtime/ws-jwt.guard';
import { AssistantModule } from '../assistant/assistant.module';
import { AuthModule } from '../auth/auth.module';
import { UploadsModule } from '../uploads/uploads.module';
import { AfricasTalkingSmsController } from './africastalking-sms.controller';
import { SmsModule } from './sms.module';
import { ChatController } from './chat.controller';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import { NotificationsBroadcastService } from './notifications-broadcast.service';
import { NotificationsController } from './notifications.controller';
import { NotificationsGateway } from './notifications.gateway';
import { PresenceController } from './presence.controller';
import { PresenceGateway } from './presence.gateway';
import { PresenceService } from './presence.service';
import { TrackingGateway } from './tracking.gateway';

@Module({
  imports: [AuditModule, AuthModule, AssistantModule, SmsModule, UploadsModule],
  controllers: [AfricasTalkingSmsController, ChatController, NotificationsController, PresenceController],
  providers: [
    ChatGateway,
    ChatService,
    NotificationsBroadcastService,
    NotificationsGateway,
    PresenceGateway,
    PresenceService,
    TrackingGateway,
    WsJwtGuard,
  ],
  exports: [
    SmsModule,
    ChatService,
    NotificationsBroadcastService,
    NotificationsGateway,
    PresenceGateway,
    PresenceService,
    TrackingGateway,
  ],
})
export class RealtimeModule {}
