import {
  Controller,
  Get,
  Headers,
  HttpException,
  NotFoundException,
  Param,
  Query,
  Session,
} from '@nestjs/common';
import { SessionData } from 'express-session';
import { ApiKeyService } from './api-key.service';
import { AccountActivityService } from './account-activity.service';

@Controller('accounts')
export class AccountActivityController {
  constructor(
    private readonly activity: AccountActivityService,
    private readonly keys: ApiKeyService,
  ) {}
  private async actor(
    session: SessionData,
    accountId: string,
    authorization?: string,
  ) {
    if (session.user?.id) return session.user.id as string;
    if (!authorization) throw new HttpException('Unauthorized', 401);
    const { account } = await this.keys.authenticate(
      authorization,
      'account:read',
    );
    if (account.id !== accountId)
      throw new NotFoundException('Account not found');
    return account.id;
  }
  @Get('/:id/activity')
  async aggregate(
    @Session() session: SessionData,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers('authorization') authorization?: string,
  ) {
    return this.activity.activity(
      await this.actor(session, id, authorization),
      id,
      query,
    );
  }
  @Get('/:id/transactions')
  async transactions(
    @Session() session: SessionData,
    @Param('id') id: string,
    @Query() query: Record<string, unknown>,
    @Headers('authorization') authorization?: string,
  ) {
    return this.activity.transactions(
      await this.actor(session, id, authorization),
      id,
      query,
    );
  }
}
