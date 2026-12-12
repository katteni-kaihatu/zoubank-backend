# 🐘銀行 API・サービス連携ガイド

🐘銀行はKokoAuthを利用するポイント銀行です。通常の送金APIと、本人の承認を受けて料金を引き落とす支払いAPIがあります。

アプリの自己登録、許可枠の追加、サービス内での支払い確認については、[アプリ登録と支払い許可](PAYMENT-AUTHORIZATIONS.md)を参照してください。

公開APIの基点は `https://zoubank.resonite.love/api` です。以下では、この基点からのパスを記載します。バックエンドへ直接接続するローカルテストでは `/api` を付けません。

## 認証を選ぶ

| 用途 | 認証 |
| --- | --- |
| 口座一覧・口座管理・本人による支払い承認 | 銀行のログインCookie `zoubank-session` |
| 通常の送金 | 銀行のログインCookie、または送金元のユーザー用APIキー |
| サービスの支払い依頼・開始・精算・返金 | アプリ用APIキー `Authorization: Bearer <key>` |

アプリ用キーとユーザー用キーは別です。アプリ用キーは、そのアプリに属する支払いだけを操作できます。利用者の送金用キーをサービスへ渡す必要はありません。

銀行の `/login` からKokoAuthへ進むと、認証後に銀行の `/login?RLToken=…` へ戻ります。フロントエンドはトークンをURLから取り除き、`POST /auth` に渡して銀行セッションを作ります。ログインしただけでは料金を引き落としません。

## 口座と通常の送金

- `GET /user`：ログイン中の利用者を取得します。
- `GET /accounts`：所有口座の一覧を取得します。
- `POST /accounts`：口座を追加します。
- `PATCH /accounts/{id}`：所有口座の名義を変更します。支店名・口座番号は変更できません。
- `GET /accounts/resolve?recipient=…`：口座ID、KokoAuth ID、支店名と口座番号、Misskeyのアドレスなどから送金先を確認します。`@kokoa@misskey.grid-space.io` のようなアドレスは、連携済みの利用者のメイン口座に対応します。先頭の `@` は省略できます。ぐりすぺとれぞらぶのMisskeyが対象です。`id=…` による従来の指定も使えます。

詳しいフィールドは [口座APIの仕様](../postman/specs/bank-accounts.openapi.yaml) と [複数口座ガイド](../MULTIPLE-ACCOUNTS.md) を参照してください。

通常の送金例：

```http
POST /transaction
Content-Type: application/json

{
  "senderId": "<自分の口座ID>",
  "recipientId": "<送金先の口座ID>",
  "amount": "100",
  "memo": "お礼"
}
```

成功時はHTTP 201で、取引IDを返します。`transactionId` は送金元・送金先の入出金履歴にある `id` と同じ整数です。外部サービスで送金の記録を管理するときに保存してください。

```json
{
  "message": "Transaction completed",
  "transactionId": 12345
}
```

`amount` は小数の精度を保つため文字列で指定できます。通常の送金は呼び出すたびに実行され、同じリクエストを再送した際の重複排除はありません。料金の支払いに使う場合は、次の支払いAPIを利用してください。

## APIキーと権限

### 口座ごとのAPIキー

口座管理画面の「APIキー」から発行・失効できます。発行したキーで使えるのは選択した1口座だけです。参照権限と送金権限は別々に選びます。有効期限を設定でき、失効したキーは再利用できません。キー全体は発行時だけ表示され、銀行はハッシュだけを保存します。

```http
GET /accounts
Authorization: Bearer zbk_<発行したキー>
```

`account:read` はこの口座の参照、`transfer:write` はこの口座からの通常送金に使います。APIキーによる参照は `GET /accounts` と `GET /accounts/{id}` に対応しています。キーの作成・失効、口座名義の変更、管理画面の操作には、本人のブラウザログインが必要です。既存のユーザー用APIキーも引き続き利用できます。

### 口座タイプと管理者の承認

- `USER`：残高から支払う通常口座。一定額を入金してBotを動かす用途にも使えます。
- `BOT`：残高を持たず🐘を発行する口座。受け取った🐘は焼却されます。通常口座から申請し、管理者の承認後に変更されます。変更時の残高も焼却し、取引履歴と管理履歴に残します。
- `ADMIN`：従来の管理用口座。利用者による作成や昇格はできません。

銀行管理画面は `/_admin` です。管理者はBOT申請の承認・却下、BOTを通常口座へ戻す操作、通常口座への指定額の入金ができます。入金には取引IDが付き、管理履歴にも記録されます。入金APIでは1回の操作にUUID v4の `requestId` を付け、再送時はID・金額・理由を変えません。

管理画面の利用者は、サーバーの `BANK_ADMIN_ACCOUNT_IDS`（メイン口座ID）または `BANK_ADMIN_AUTH_IDS`（KokoAuth ID）にカンマ区切りで指定します。表示名や申請内容から管理権限が付くことはありません。既存の口座タイプは自動では変更しません。

口座一覧の口座名を押すと `/_admin/accounts/{口座ID}` が開きます。管理者は口座情報と取引履歴を閲覧でき、入金・出金で絞り込めます。各取引の詳細には取引ID、相手口座、摘要、発行額・焼却額、付加データを表示します。

`GET /admin/accounts/{accountId}` は口座情報と履歴を返します。履歴は取引IDの降順で既定20件、`limit` で1〜100件を指定できます。`direction=all|incoming|outgoing` で絞り込み、続きは返された `nextCursor` を `cursor` に渡して取得します。`nextCursor` が `null` なら最後です。このAPIは管理者のブラウザログインが必要で、一般利用者やAPIキーからは呼び出せません。

新しいAPIの詳細は [口座キー・管理API仕様](../postman/specs/account-access.openapi.yaml) を参照してください。

取引先の表示名とアイコンはKokoAuthから取得します。銀行サーバーには `KOKOAUTH_PROFILE_KEY` を設定し、必要に応じて `KOKOAUTH_PROFILE_URL` で照会先を変更します。キーをブラウザには渡しません。`POST /accounts/{accountId}/profiles` は本人の口座と実際の取引先だけを照会でき、管理者は `POST /admin/profiles` で照会できます。どちらも `{"accountIds":["口座ID"]}` を送り、1回50口座まで指定できます。所有者の表示名・アイコンを返し、口座名義は変更しません。KokoAuthに未連携ならプロフィールは空になり、通信できないときも取引履歴は表示します。取得結果は銀行サーバーで30秒間キャッシュします。

BOTへの支払いも、支払った利用者とBOTの両方の取引履歴に残ります。返金では元の支払額を元の支払口座へ再発行し、返金の取引履歴を追加します。返金額や返金先は変更できず、同じ決済への返金は1回だけです。通常口座の残高制限は変わりません。

取引には `kind`（`TRANSFER`・`REFUND`・`BURN`）、発行額の `issuedAmount`、焼却額の `burnedAmount` が付きます。送受信した金額は従来の `amount` で確認できます。`BURN` はBOT移行時などの残高焼却を表し、受取口座はありません。過去の取引で発行・焼却を分類できないものは両額を0のまま残します。

### サービスの支払い連携

登録は銀行の運営者が行います。新しいアプリごとに専用BOT口座とAPIキーが作られます。

```sh
node scripts/create-game-application.mjs \
  '季節大会' \
  'https://example.com/payment-return' \
  '/private/seasonal-application.json' \
  --reference-param reference \
  --enable-bonus
```

キーは指定ファイルに保存し、標準出力には出しません。既存ファイルは上書きしません。新しいアプリの戻り先パラメーターは `reference` が既定値です。`--reference-param` では英字で始まる英数字・`_`・`-`の名前を32文字まで指定できます。

`--enable-bonus` を付けると追加報酬を許可します。旧オプション `--pair-bonus` も利用できます。参加額の既定上限は10,000、基本報酬の既定上限は100,000です。登録内容は `GET /payments/application` で確認できます。

既存アプリの戻り先はマイグレーション後も `challenge` を使います。既存の支払いURL・アプリキー・口座は変更しません。

## 支払いを作成する

```http
POST /payments
Authorization: Bearer <アプリ用APIキー>
Content-Type: application/json

{
  "reference": "cfec77cb-665b-4e64-bb53-a9cf225413ac",
  "payerAuthId": "<KokoAuth ID>",
  "title": "季節大会 エントリー",
  "description": "1回分の参加費です。報酬は大会終了後に精算します。",
  "stake": 100,
  "rewardLimit": 500,
  "bonusPercent": 0
}
```

| フィールド | 条件 |
| --- | --- |
| `reference` | サービスが発行するUUID v4。同じ利用の再送には同じ値を使います。 |
| `payerAuthId` | 支払う本人のKokoAuth ID。 |
| `title` | 任意。1〜120 Unicode文字、1行。省略した旧形式では登録済みアプリ名を表示します。 |
| `description` | 任意。最大2,000 Unicode文字。改行可能なプレーンテキスト。 |
| `stake` | 1以上の整数。アプリの参加額上限以下。 |
| `rewardLimit` | `stake` 以上、アプリの基本報酬上限以下の整数。 |
| `bonusPercent` | 0・1・5・25。省略時0。アプリが許可した上限を超える値は使えません。 |

名前と説明は前後の空白を除き、改行コードをLFへ統一します。空の説明は `null` として保存します。制御文字は拒否しますが、説明の改行とタブは使用できます。タイトルでは改行・タブも拒否します。HTML・Markdownとして実行しません。

`applicationId` と `reference` の組み合わせは一意です。再送では同じ支払いを返し、利用者・金額・報酬条件・タイトル・説明を変更すると409を返します。支払った後から説明だけ差し替えることもできません。

レスポンスの `id` が銀行の支払いIDです。サービスの `reference` とは別です。利用者には次の画面を開いてもらいます。

```text
https://zoubank.resonite.love/payment?id=<銀行の支払いID>
```

## 本人の承認と開始

支払い画面は `GET /payments/{id}` で条件を読み込みます。本人が口座を選んで支払うと、銀行が `POST /payments/{id}/approve` を呼びます。

```json
{ "accountId": "<支払いに使う所有口座ID>" }
```

承認には本人の銀行セッションと、銀行のOriginが必要です。この時点で参加費を引き落とします。アプリ用キーで本人の承認を代行することはできません。

利用者がサービスへ戻ると、登録済みの戻り先URLに `reference` が付きます。URLへのアクセスを支払い完了の証拠にせず、サービスのサーバーから `GET /payments/{id}` で `PAID` を確認し、`POST /payments/{id}/start` を呼んでください。

```text
PENDING → PAID → STARTED → SETTLED
   └→ CANCELLED     └→ REFUNDED
           PAID ─────→ REFUNDED
```

支払い依頼の有効期限は15分です。期限切れは承認できません。銀行は利用開始を自動処理せず、支払い完了Webhookも提供していません。

## 報酬の精算・取り消し・返金

```http
POST /payments/{id}/settle
Authorization: Bearer <アプリ用APIキー>
Content-Type: application/json

{ "amount": 200, "bonusCount": 0 }
```

`amount` は0以上、作成時の `rewardLimit` 以下の整数です。報酬の受取先は参加費を支払った口座に固定されています。受取先の指定や、別の口座への変更はできません。

追加報酬を使う場合、1単位の額は次のとおりです。

| `bonusPercent` | 1単位の額 |
| --- | --- |
| 0 | 追加報酬なし。`bonusCount` は0のみ。 |
| 1 / 5 | `floor(stake × bonusPercent / 100)` |
| 25 | `stake / 4`。旧方式との互換性のため小数0.25刻みを許可。 |

最終入金額は `amount + 1単位の額 × bonusCount` です。単位の意味や結果の検証は連携サービスが担当します。追加報酬は基本報酬の上限と別枠で、銀行は回数上限を設けません。`bonusCount` は0〜2,147,483,647の整数です。精算の再送では、同じ `amount` と `bonusCount` を送ってください。

- `POST /payments/{id}/cancel`：未払いの依頼を取り消します。既に支払い済みなら現在の状態を返します。
- `POST /payments/{id}/refund`：支払い済み・開始済みの依頼を返金します。BOTの残高を使わず、元の支払額だけを再発行して元の口座へ返します。

各処理は支払い行と口座行をロックし、送金と状態更新を同じDBトランザクションで行います。精算と返金は排他的です。通信が途切れたときは同じIDで状態を確認し、同じ内容で再送してください。

## エラー

| HTTP | 主な理由 |
| --- | --- |
| 400 | 値が不正、金額上限超過、口座残高不足。 |
| 401 | 未ログイン、無効なキー、停止されたアプリ。 |
| 403 | 承認要求のOriginが銀行と一致しない。 |
| 404 | 支払いが存在しない、またはその利用者・アプリのものではない。 |
| 409 | 同じ参照IDへの条件変更、期限切れ、状態遷移の競合。 |

## 互換性と検証

`/game-payments` は `/payments` と同じ処理です。`/game-payment?id=…` も共通の支払い画面を表示します。内部テーブル名 `GameApplication` / `GamePayment` は既存のままです。過去の取引履歴や精算額は書き換えません。

- [支払いAPI OpenAPI](../postman/specs/game-payments.openapi.yaml)
- [ログインAPI OpenAPI](../postman/specs/bank-login.openapi.yaml)
- [口座API OpenAPI](../postman/specs/bank-accounts.openapi.yaml)
- [再実行できるHTTPテスト](../postman/collections/game-payments-smoke)

テストは `bank_games_test_v6` と `bubble_test_v6` の専用DBで実行します。`test/game-payments.test.cjs` は所有権・競合・重複実行・旧条件の互換性を、`test/game-worker.test.cjs` は実際の銀行HTTPとMisskeyワーカーの再起動・復旧を検証します。

銀行フロントエンドの仕様ファイルは、フロントエンド側で `npm run docs:sync -- <このバックエンドのパス>` を実行すると `/docs` 用にコピーできます。元ファイルはこのリポジトリの `postman/specs/` です。

## 更新時の順序

1. DBをバックアップし、銀行側の追加マイグレーションを適用します。
2. 銀行バックエンドを更新します。旧APIと新APIの両方を受け付ける状態にします。
3. 銀行フロントエンドを更新します。新しい `/payment` と旧 `/game-payment` は同じ画面を使います。
4. 連携サービスを更新します。バブルチャレンジは、新規依頼にだけタイトルと説明を付け、既存の依頼には後から追加しません。

マイグレーションは既存アプリの戻り先パラメーターを `challenge` に保ち、新規アプリの既定値だけを `reference` にします。既存の支払い名・説明はNULLのまま残し、表示時にアプリ名を補います。過去の取引名・金額・承認状態は変更しません。
