import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Session,
} from '@nestjs/common';
import type { SessionData } from 'express-session';
import { checkBankOrigin, sessionActor } from '../user/account-access';
import { BankAdminService } from './bank-admin.service';

@Controller('admin')
export class BankAdminController {
  constructor(private readonly admin: BankAdminService) {}

  @Get('me')
  async me(@Session() session: SessionData) {
    const result = await this.admin.administrator(sessionActor(session), false);
    return { isAdmin: result.isAdmin };
  }

  @Get('accounts')
  accounts(@Session() session: SessionData, @Query('q') q?: string) {
    return this.admin.accounts(sessionActor(session), q);
  }

  @Get('accounts/:accountId')
  account(
    @Session() session: SessionData,
    @Param('accountId') accountId: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.admin.account(sessionActor(session), accountId, query);
  }

  @Get('bot-requests')
  requests(@Session() session: SessionData) {
    return this.admin.requests(sessionActor(session));
  }

  @Get('actions')
  actions(@Session() session: SessionData) {
    return this.admin.actions(sessionActor(session));
  }

  @Post('bot-requests/:requestId/:decision')
  review(
    @Session() session: SessionData,
    @Param('requestId') requestId: string,
    @Param('decision') decision: string,
    @Headers('origin') origin: string,
    @Body() body: unknown,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    return this.admin.review(actor, requestId, decision, body);
  }

  @Post('accounts/:accountId/demote')
  demote(
    @Session() session: SessionData,
    @Param('accountId') accountId: string,
    @Headers('origin') origin: string,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    return this.admin.demote(actor, accountId);
  }

  @Post('accounts/:accountId/fund')
  fund(
    @Session() session: SessionData,
    @Param('accountId') accountId: string,
    @Headers('origin') origin: string,
    @Body() body: unknown,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    return this.admin.fund(actor, accountId, body);
  }
}
