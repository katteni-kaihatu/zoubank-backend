import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Session,
} from '@nestjs/common';
import type { SessionData } from 'express-session';
import { checkBankOrigin, sessionActor } from '../user/account-access';
import { PaymentAuthorizationService } from './payment-authorization.service';
import { GamePaymentService } from './game-payment.service';

@Controller()
export class PaymentAuthorizationController {
  constructor(
    private readonly service: PaymentAuthorizationService,
    private readonly payments: GamePaymentService,
  ) {}
  @Get('applications')
  applications(@Session() session: SessionData) {
    return this.service.applications(sessionActor(session));
  }
  @Post('applications')
  register(
    @Session() session: SessionData,
    @Headers('origin') origin: string,
    @Body() body: unknown,
  ) {
    checkBankOrigin(origin);
    return this.service.register(sessionActor(session), body);
  }
  @Delete('applications/:id')
  disable(
    @Session() session: SessionData,
    @Headers('origin') origin: string,
    @Param('id') id: string,
  ) {
    checkBankOrigin(origin);
    return this.service.disable(sessionActor(session), id);
  }
  @Get('payment-authorizations')
  list(@Session() session: SessionData) {
    return this.service.list(sessionActor(session));
  }
  @Delete('payment-authorizations/:id')
  revoke(
    @Session() session: SessionData,
    @Headers('origin') origin: string,
    @Param('id') id: string,
  ) {
    checkBankOrigin(origin);
    return this.service.revoke(sessionActor(session), id);
  }
  @Post('payment-authorizations/requests')
  async request(@Headers('authorization') auth: string, @Body() body: unknown) {
    return this.service.request(await this.payments.authenticate(auth), body);
  }
  @Get('payment-authorizations/requests/:id')
  consent(@Session() session: SessionData, @Param('id') id: string) {
    return this.service.consent(sessionActor(session), id);
  }
  @Post('payment-authorizations/requests/:id/approve')
  @HttpCode(200)
  approve(
    @Session() session: SessionData,
    @Headers('origin') origin: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    checkBankOrigin(origin);
    return this.service.approve(sessionActor(session), id, body);
  }
  @Get('payments/:id/authorization')
  async available(
    @Headers('authorization') auth: string,
    @Param('id') id: string,
  ) {
    return this.service.available(await this.payments.authenticate(auth), id);
  }
  @Post('payments/:id/approve-with-authorization')
  @HttpCode(200)
  async pay(
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.service.pay(await this.payments.authenticate(auth), id, body);
  }
}
