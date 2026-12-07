import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpException,
  Logger,
  Post,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import { JwtService } from '../jwt/jwt.service';
import { UserService } from '../user/user.service';

@Controller('auth')
export class AuthController {
  logger = new Logger(AuthController.name);

  constructor(
    private readonly userService: UserService,
    private readonly jwtService: JwtService,
  ) {}

  @Get()
  getHello(): string {
    return 'Hello World!';
  }

  @Post('/')
  async login(@Req() req: Request) {
    try {
      const authorizationHeader = req.header('Authorization');
      const jwt = authorizationHeader?.split('Bearer ')[1];

      const result = await this.jwtService.verify(jwt);
      if (result.payload.purpose) throw new HttpException('Unauthorized', 401);
      this.logger.log('JWT verified');
      if (typeof result.payload.id === 'string' && result.payload.id) {
        const user = await this.userService.upsertUserByAuthIdentity(
          result.payload.id,
          typeof result.payload.resoniteUserId === 'string'
            ? result.payload.resoniteUserId
            : null,
          typeof result.payload.displayName === 'string'
            ? result.payload.displayName
            : null,
          this.aliases(result.payload.authUserIds),
        );
        req.session.user = user;
        return user;
      } else {
        throw new HttpException('Unauthorized', 401);
      }
    } catch (e) {
      if (e instanceof HttpException) throw e;
      this.logger.error('Failed to verify JWT', e);
      throw new HttpException('Unauthorized', 401);
    }
  }

  private aliases(value: unknown): string[] {
    if (value === undefined) return [];
    if (
      !Array.isArray(value) ||
      value.length > 20 ||
      value.some((id) => typeof id !== 'string' || !id || id.length > 128)
    ) {
      throw new HttpException('Invalid Auth identities', 401);
    }
    return value as string[];
  }

  @Post('/reconcile')
  async reconcile(@Req() req: Request) {
    const token = req.header('Authorization')?.split('Bearer ')[1];
    try {
      const { payload } = await this.jwtService.verify(token);
      if (
        payload.purpose !== 'reconcile-accounts' ||
        typeof payload.id !== 'string' ||
        !payload.id
      )
        throw new HttpException('Unauthorized', 401);
      const user = await this.userService.reconcileAuthIdentity(
        payload.id,
        this.aliases(payload.authUserIds),
        typeof payload.resoniteUserId === 'string'
          ? payload.resoniteUserId
          : null,
        typeof payload.displayName === 'string' ? payload.displayName : null,
      );
      return { success: true, walletId: user?.id ?? null };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException('Unauthorized', 401);
    }
  }

  @Delete('/')
  @HttpCode(204)
  async logout(@Req() req: Request) {
    req.session.destroy((err) => {
      if (err) {
        this.logger.error('Failed to destroy session', err);
        throw new HttpException('Failed to destroy session', 500);
      }
    });
    return;
  }
}
