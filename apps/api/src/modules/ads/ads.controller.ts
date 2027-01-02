import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { AdsService } from './ads.service';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { PayCampaignDto } from './dto/pay-campaign.dto';

@Controller('ads')
export class AdsController {
  constructor(private readonly adsService: AdsService) {}

  @UseGuards(JwtAuthGuard)
  @Post('campaigns')
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateCampaignDto) {
    return this.adsService.createCampaign(user, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('campaigns/mine')
  getMine(@CurrentUser() user: AuthenticatedUser) {
    return this.adsService.getMyCampaigns(user);
  }

  @UseGuards(JwtAuthGuard)
  @Post('campaigns/:id/pay')
  pay(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: PayCampaignDto,
  ) {
    return this.adsService.payCampaign(user, id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Get('campaigns/:id/stats')
  getStats(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.adsService.getCampaignStats(user, id);
  }

  /** Suivi public — appelé par le frontend à chaque affichage/clic d'une annonce */
  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('campaigns/:id/impressions')
  trackImpression(
    @Param('id') id: string,
    @CurrentUser() user?: AuthenticatedUser | null,
    @Query('page') page?: string,
  ) {
    const safePage = typeof page === 'string' ? page.slice(0, 120) : undefined;
    return this.adsService.recordImpression(id, user?.id, safePage);
  }

  @UseGuards(OptionalJwtAuthGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('campaigns/:id/clicks')
  trackClick(@Param('id') id: string, @CurrentUser() user?: AuthenticatedUser | null) {
    return this.adsService.recordClick(id, user?.id);
  }
}
