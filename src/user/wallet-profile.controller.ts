import {
  Body,
  Controller,
  Headers,
  Header,
  HttpCode,
  Param,
  Post,
  Session,
} from '@nestjs/common';
import type { SessionData } from 'express-session';
import { BankAdminService } from '../admin/bank-admin.service';
import { checkBankOrigin, sessionActor } from './account-access';
import { WalletProfileService } from './wallet-profile.service';

@Controller()
export class WalletProfileController {
  constructor(
    private readonly profiles: WalletProfileService,
    private readonly admin: BankAdminService,
  ) {}

  @Post('accounts/:accountId/profiles')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  profilesForAccount(
    @Session() session: SessionData,
    @Headers('origin') origin: string,
    @Param('accountId') accountId: string,
    @Body() body: unknown,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    return this.profiles.forAccount(actor, accountId, body);
  }

  @Post('admin/profiles')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  async adminProfiles(
    @Session() session: SessionData,
    @Headers('origin') origin: string,
    @Body() body: unknown,
  ) {
    const actor = sessionActor(session);
    checkBankOrigin(origin);
    await this.admin.administrator(actor);
    return this.profiles.lookupWallets(this.profiles.accountIds(body));
  }
}
