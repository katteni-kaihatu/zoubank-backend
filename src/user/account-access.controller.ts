import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  Post,
  Session,
} from '@nestjs/common';
import type { SessionData } from 'express-session';
import { BankAdminService } from '../admin/bank-admin.service';
import { ApiKeyService } from './api-key.service';
import { checkBankOrigin, sessionActor } from './account-access';

@Controller('accounts')
export class AccountAccessController {
  constructor(
    private readonly keys: ApiKeyService,
    private readonly admin: BankAdminService,
  ) {}

  @Get(':accountId/api-keys')
  list(@Session() session: SessionData, @Param('accountId') accountId: string) {
    return this.keys.list(sessionActor(session), accountId);
  }

  @Post(':accountId/api-keys')
  create(
    @Session() session: SessionData,
    @Param('accountId') accountId: string,
    @Headers('origin') origin: string,
    @Body() body: unknown,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    return this.keys.create(actor, accountId, body);
  }

  @Delete(':accountId/api-keys/:keyId')
  revoke(
    @Session() session: SessionData,
    @Param('accountId') accountId: string,
    @Param('keyId') keyId: string,
    @Headers('origin') origin: string,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    return this.keys.revoke(actor, accountId, keyId);
  }

  @Get(':accountId/bot-requests')
  requests(
    @Session() session: SessionData,
    @Param('accountId') accountId: string,
  ) {
    return this.admin.requestsFor(sessionActor(session), accountId);
  }

  @Post(':accountId/bot-requests')
  request(
    @Session() session: SessionData,
    @Param('accountId') accountId: string,
    @Headers('origin') origin: string,
    @Body() body: unknown,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    return this.admin.requestRole(actor, accountId, body);
  }
}
