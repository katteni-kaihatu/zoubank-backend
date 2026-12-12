# 🐘銀行

KokoAuthでログインして使う、コミュニティ向けのポイント銀行です。複数口座、送金、連携サービスの支払い承認と報酬の精算に対応しています。

## ドキュメント

- [APIと支払い連携のガイド](docs/API.md)
- [アプリ登録と支払い許可](docs/PAYMENT-AUTHORIZATIONS.md)
- [支払いAPIのOpenAPI仕様](postman/specs/game-payments.openapi.yaml)
- [複数口座と送金先](MULTIPLE-ACCOUNTS.md)
- [ローカル開発](DEVELOPMENT.md)

銀行サイトの `/docs` にも、認証・送金・支払い連携の使い方を用意しています。

## 開発

Node.jsのバージョンは `package.json` のVolta設定に従います。DBとRedisの起動、環境変数、KokoAuthの接続先は [DEVELOPMENT.md](DEVELOPMENT.md) を参照してください。

```sh
npm ci
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

## 口座の役割

- `USER`：所有する口座の残高から送金します。
- `BOT`：自分の口座を送金元としてポイントを発行できます。
- `ADMIN`：管理操作を行えます。外部サービスには管理者キーではなく、登録したアプリの専用キーを使います。
