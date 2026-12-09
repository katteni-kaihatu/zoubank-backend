import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Session,
} from '@nestjs/common';
import { SessionData } from 'express-session';
import { ResoniteWalletService } from './resonite-wallet.service';

@Controller('resonite/wallet')
export class ResoniteWalletController {
  constructor(private readonly walletService: ResoniteWalletService) {}

  @Get('config')
  getConfig() {
    return this.walletService.getConfig();
  }

  @Post('auth/start')
  @HttpCode(200)
  startBrowserAuth(@Body() body: Record<string, unknown>) {
    return this.walletService.startBrowserAuth(body);
  }

  @Get('auth/info/:loginId')
  getBrowserAuthInfo(
    @Session() session: SessionData,
    @Param('loginId') loginId: string,
  ) {
    return this.walletService.getBrowserAuthInfo(session?.user?.id, loginId);
  }

  @Post('auth/approve')
  @HttpCode(200)
  approveBrowserAuth(
    @Session() session: SessionData,
    @Headers('origin') origin: string | undefined,
    @Headers('sec-fetch-site') secFetchSite: string | undefined,
    @Headers('content-type') contentType: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    if (
      typeof contentType !== 'string' ||
      !contentType.toLowerCase().includes('application/json')
    ) {
      throw new BadRequestException('JSON content-type is required');
    }
    const expectedOrigin = this.walletService.getPublicOrigin();
    const originOk = typeof origin === 'string' && origin === expectedOrigin;
    const fetchSiteOk = secFetchSite === 'same-origin';
    if (!originOk && !fetchSiteOk) {
      throw new ForbiddenException('Cross-origin approval is not allowed');
    }
    return this.walletService.approveBrowserAuth(session?.user?.id, body);
  }

  @Post('auth/status')
  @HttpCode(200)
  pollBrowserAuth(@Body() body: Record<string, unknown>) {
    return this.walletService.pollBrowserAuth(body);
  }

  @Post('otp/request')
  @HttpCode(200)
  requestOtp(@Body() body: Record<string, unknown>) {
    return this.walletService.requestOtp(body);
  }

  @Post('otp/verify')
  @HttpCode(200)
  verifyOtp(@Body() body: Record<string, unknown>) {
    return this.walletService.verifyOtp(body);
  }

  @Post('summary')
  @HttpCode(200)
  getSummary(@Body() body: Record<string, unknown>) {
    return this.walletService.getSummary(body);
  }

  @Post('transactions')
  @HttpCode(200)
  getTransactions(@Body() body: Record<string, unknown>) {
    return this.walletService.getTransactions(body);
  }

  @Post('transfer')
  @HttpCode(200)
  transfer(@Body() body: Record<string, unknown>) {
    return this.walletService.transfer(body);
  }

  @Post('logout')
  @HttpCode(200)
  logout(@Body() body: Record<string, unknown>) {
    return this.walletService.logout(body);
  }
}
