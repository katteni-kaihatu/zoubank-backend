import {
  Body,
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpException,
  Param,
  Patch,
  Post,
  Query,
  Session,
} from '@nestjs/common';
import { SessionData } from 'express-session';
import { UserService } from './user.service';
import { ApiKeyService } from './api-key.service';

@Controller('accounts')
export class AccountsController {
  constructor(
    private readonly users: UserService,
    private readonly keys: ApiKeyService,
  ) {}
  private owner(session: SessionData): string {
    if (!session.user?.id) throw new HttpException('Unauthorized', 401);
    return session.user.id;
  }
  @Get('/')
  async list(
    @Session() session: SessionData,
    @Headers('authorization') authorization?: string,
  ) {
    if (!session.user?.id && authorization)
      return [await this.keys.readAccount(authorization)];
    return this.users.listAccounts(this.owner(session));
  }
  @Post('/')
  create(@Session() session: SessionData, @Body() body: unknown) {
    return this.users.createOwnedAccount(this.owner(session), body);
  }
  @Get('/resolve')
  resolve(
    @Session() session: SessionData,
    @Query() query: Record<string, unknown>,
  ) {
    this.owner(session);
    return this.users.resolveAccount(query);
  }
  @Get('/:id')
  get(
    @Session() session: SessionData,
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
    @Query('includeHistory') includeHistory?: string,
  ) {
    if (
      includeHistory !== undefined &&
      !['true', 'false'].includes(includeHistory)
    )
      throw new BadRequestException('Invalid includeHistory');
    if (!session.user?.id && authorization)
      return this.keys.readAccount(
        authorization,
        id,
        includeHistory !== 'false',
      );
    return this.users.getOwnedAccount(
      this.owner(session),
      id,
      includeHistory !== 'false',
    );
  }
  @Patch('/:id')
  update(
    @Session() session: SessionData,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.users.updateOwnedAccount(this.owner(session), id, body);
  }
}
