import {
  Body,
  Controller,
  Get,
  HttpException,
  Param,
  Patch,
  Post,
  Query,
  Session,
} from '@nestjs/common';
import { SessionData } from 'express-session';
import { UserService } from './user.service';

@Controller('accounts')
export class AccountsController {
  constructor(private readonly users: UserService) {}
  private owner(session: SessionData): string {
    if (!session.user?.id) throw new HttpException('Unauthorized', 401);
    return session.user.id;
  }
  @Get('/')
  list(@Session() session: SessionData) {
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
  get(@Session() session: SessionData, @Param('id') id: string) {
    return this.users.getOwnedAccount(this.owner(session), id);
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
