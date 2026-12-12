import { Module } from '@nestjs/common';
import { JwtService } from './jwt/jwt.service';
import { AuthService } from './auth/auth.service';
import { UserService } from './user/user.service';
import { PrismaService } from './prisma/prisma.service';
import { ConfigModule } from '@nestjs/config';

import { AuthController } from './auth/auth.controller';
import { UserController } from './user/user.controller';
import { AccountsController } from './user/accounts.controller';
import { AdminController } from './admin/admin.controller';
import { TransactionController } from './transaction/transaction.controller';
import { TransactionService } from './transaction/transaction.service';
import { ProxyController } from './proxy/proxy.controller';
import { ProxyService } from './proxy/proxy.service';
import { GamePaymentController } from './game/game-payment.controller';
import { GamePaymentService } from './game/game-payment.service';
import { ApiKeyService } from './user/api-key.service';
import { AccountAccessController } from './user/account-access.controller';
import { BankAdminService } from './admin/bank-admin.service';
import { BankAdminController } from './admin/bank-admin.controller';
import { WalletProfileService } from './user/wallet-profile.service';
import { WalletProfileController } from './user/wallet-profile.controller';
import { AccountActivityController } from './user/account-activity.controller';
import { AccountActivityService } from './user/account-activity.service';
import { PublicStatisticsController } from './statistics/public-statistics.controller';
import { PublicStatisticsService } from './statistics/public-statistics.service';
import { ResoniteWalletController } from './resonite-wallet/resonite-wallet.controller';
import { ResoniteWalletService } from './resonite-wallet/resonite-wallet.service';
import { ResoniteBotService } from './resonite-wallet/resonite-bot.service';
import { WalletStoreService } from './resonite-wallet/wallet-store.service';
import { PaymentAuthorizationController } from './game/payment-authorization.controller';
import { PaymentAuthorizationService } from './game/payment-authorization.service';

@Module({
  imports: [ConfigModule.forRoot()],
  controllers: [
    UserController,
    AccountsController,
    AuthController,
    AdminController,
    TransactionController,
    ProxyController,
    GamePaymentController,
    PaymentAuthorizationController,
    AccountAccessController,
    BankAdminController,
    WalletProfileController,
    AccountActivityController,
    PublicStatisticsController,
    ResoniteWalletController,
  ],
  providers: [
    PrismaService,
    AuthService,
    JwtService,
    UserService,
    TransactionService,
    ProxyService,
    GamePaymentService,
    PaymentAuthorizationService,
    ApiKeyService,
    BankAdminService,
    WalletProfileService,
    AccountActivityService,
    PublicStatisticsService,
    WalletStoreService,
    ResoniteBotService,
    ResoniteWalletService,
  ],
})
export class AppModule {}
