import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AuthenticatedUser, CurrentUser } from '../auth/decorators/current-user.decorator';
import { ChatGateway } from './chat.gateway';
import { ChatService } from './chat.service';
import { StartConversationDto } from './dto/start-conversation.dto';

class SendChatMessageDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  content?: string;

  @IsOptional()
  @IsString()
  @MaxLength(7_000_000)
  attachmentUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(/^(auto|[\p{L}\p{M}\s().-]+)$/u)
  senderLanguage?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  @Matches(/^(auto|[\p{L}\p{M}\s().-]+)$/u)
  targetLanguage?: string;

  @IsOptional()
  @IsBoolean()
  autoTranslate?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  preferredModel?: string;
}

class TranslateChatMessageBodyDto {
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  @Matches(/^[\p{L}\p{M}\s().-]+$/u)
  targetLanguage: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  preferredModel?: string;
}

class ShareLocationDto {
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  label?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  googleMapsUrl?: string;
}

class DeliveryOfferDto {
  @IsIn(['PROPOSE', 'ACCEPT', 'COUNTER'])
  action: 'PROPOSE' | 'ACCEPT' | 'COUNTER';

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  feeUsd: number;
}

@UseGuards(JwtAuthGuard)
@Controller('chat')
export class ChatController {
  constructor(
    private readonly chat: ChatService,
    private readonly gateway: ChatGateway,
  ) {}

  @Get('conversations')
  listConversations(@CurrentUser() user: AuthenticatedUser) {
    return this.chat.listConversations(user);
  }

  @Post('conversations')
  startConversation(@CurrentUser() user: AuthenticatedUser, @Body() dto: StartConversationDto) {
    return this.chat.startConversation(user, dto);
  }

  @Get('conversations/:id/messages')
  listMessages(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.chat.listMessages(user, id);
  }

  @Post('conversations/:id/messages')
  async sendMessage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: SendChatMessageDto,
  ) {
    const msg = await this.chat.sendMessage(user, id, body.content, body.attachmentUrl, {
      senderLanguage: body.senderLanguage,
      targetLanguage: body.targetLanguage,
      autoTranslate: body.autoTranslate,
      preferredModel: body.preferredModel,
    });
    this.gateway.emitMessage(id, msg, user.id, body.content || 'Nouvelle pièce jointe');
    return msg;
  }

  @Post('conversations/:id/location')
  async shareLocation(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: ShareLocationDto,
  ) {
    const result = await this.chat.shareLocation(user, id, body);
    const sharedUrl = result.location?.googleMapsUrl || body.googleMapsUrl || '';
    const isDirections =
      /\/maps\/dir(?:\/|\?|$)/i.test(sharedUrl) ||
      /[?&](?:destination|daddr)=/i.test(sharedUrl);
    const preview = isDirections
      ? body.label
        ? `Itinéraire partagé : ${body.label}`
        : 'Itinéraire Google Maps partagé'
      : body.label
        ? `Position partagée : ${body.label}`
        : 'Position GPS partagée';
    this.gateway.emitMessage(id, result.message, user.id, preview);
    return result;
  }

  @Post('conversations/:id/delivery-offer')
  async deliveryOffer(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() body: DeliveryOfferDto,
  ) {
    const result = await this.chat.sendDeliveryOffer(user, id, body);
    this.gateway.emitMessage(
      id,
      result.message,
      user.id,
      `Offre livraison (${body.action}) : $${body.feeUsd}`,
    );
    return result;
  }

  @Post('messages/:messageId/translate')
  translateMessage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('messageId') messageId: string,
    @Body() body: TranslateChatMessageBodyDto,
  ) {
    return this.chat.translateMessage(user, messageId, body.targetLanguage, body.preferredModel);
  }
}
