import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Session,
  UnauthorizedException,
} from '@nestjs/common';
import { SessionData } from 'express-session';
import { GamePaymentService } from './game-payment.service';

@Controller(['payments', 'game-payments'])
export class GamePaymentController {
  constructor(private readonly service: GamePaymentService) {}

  @Get('application')
  async application(@Headers('authorization') auth: string) {
    const app = await this.service.authenticate(auth);
    return {
      id: app.id,
      name: app.name,
      walletId: app.walletId,
      maxStake: app.maxStake,
      maxReward: app.maxReward,
      maxBonusPercent: app.maxBonusPercent,
      returnUrl: app.returnUrl,
      referenceParameter: app.referenceParameter,
    };
  }

  @Post()
  async create(
    @Headers('authorization') auth: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.service.create(await this.service.authenticate(auth), body);
  }

  @Get(':id')
  async get(
    @Param('id') id: string,
    @Headers('authorization') auth: string,
    @Session() session: SessionData,
  ) {
    return this.service.get(
      id,
      session.user?.id,
      auth ? await this.service.authenticate(auth) : undefined,
    );
  }

  @Post(':id/approve')
  @HttpCode(200)
  async approve(
    @Param('id') id: string,
    @Headers('origin') origin: string,
    @Session() session: SessionData,
    @Body() body: Record<string, unknown>,
  ) {
    this.service.checkOrigin(origin);
    if (!session.user?.id) throw new UnauthorizedException();
    return this.service.approve(id, session.user.id, body);
  }

  @Post(':id/start')
  @HttpCode(200)
  async start(@Param('id') id: string, @Headers('authorization') auth: string) {
    return this.service.transition(
      id,
      await this.service.authenticate(auth),
      'start',
    );
  }

  @Post(':id/settle')
  @HttpCode(200)
  async settle(
    @Param('id') id: string,
    @Headers('authorization') auth: string,
    @Body() body: Record<string, unknown>,
  ) {
    if (
      !body ||
      Array.isArray(body) ||
      Object.keys(body).some((k) => !['amount', 'bonusCount'].includes(k))
    )
      throw new BadRequestException();
    return this.service.transition(
      id,
      await this.service.authenticate(auth),
      'settle',
      body.amount as number,
      (body.bonusCount ?? 0) as number,
    );
  }

  @Post(':id/refund')
  @HttpCode(200)
  async refund(
    @Param('id') id: string,
    @Headers('authorization') auth: string,
  ) {
    return this.service.transition(
      id,
      await this.service.authenticate(auth),
      'refund',
    );
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(
    @Param('id') id: string,
    @Headers('authorization') auth: string,
  ) {
    return this.service.transition(
      id,
      await this.service.authenticate(auth),
      'cancel',
    );
  }
}
