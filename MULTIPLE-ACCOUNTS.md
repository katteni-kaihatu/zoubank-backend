# Multiple accounts

The existing `User` row is a wallet and remains the main account for its KokoAuth identity. Additional wallets have `ownerId` pointing to that main row; they do not reuse unique authentication identifiers. Transactions continue referencing the same wallet IDs. Existing APIs and KokoAuth's balance card continue to use the main account. Selecting an account in the bank changes only which owned wallet the bank UI operates on.

`accountName` is independent from the authentication display name. Migration copies the existing displayed value once, without enforcing new naming rules on old data. New or edited names allow Japanese/other letters, numbers, spaces and limited punctuation, up to 40 Unicode characters; emoji and controls are rejected. The server validates all writable fields and never accepts balance/role/ownership changes through account settings.

An account address is the trimmed NFC branch name and normalized seven-digit account number. A PostgreSQL unique index prevents duplicate addresses even under concurrent writes. Migration checks normalized existing addresses first and fails before changing data if duplicates exist. `scripts/audit-accounts.cjs` reports collisions for review; it does not reassign account numbers. Branch names and numbers are set at creation and cannot subsequently be supplied to either account-update API. Existing non-seven-digit internal/legacy numbers remain unchanged. Only account names can be edited. These rules need no new database migration.

Account linking still consolidates only the old duplicate main wallets under the existing rules. Intentional additional wallets are kept and reparented to the surviving owner; their balances, names and transaction IDs are untouched. Self-transfers between different owned wallets are allowed. A transfer locks both wallet rows in ID order and validates the current balance inside the same transaction.

## Recipient input

`GET /accounts/resolve?recipient=...` accepts a bank receive link, `branch / 1234567` (also two lines or a tab-separated pair), a wallet ID, a KokoAuth ID (`koko_<UUID>`), or an existing Resonite `U-` ID. Bare KokoAuth UUIDs remain accepted for compatibility. The response contains only the wallet ID, account name, branch, number, match type and main-account flag. KokoAuth IDs, including verified aliases, resolve to the main account. Lookup requires a bank session and never creates an account. Bare numbers and ambiguous selectors are rejected.

New receive links use `/send?account=<wallet-id>` and remain valid when the account name changes. Old `sendTo` and branch/number links remain readable. Link parsing permits only the configured bank origin and the production bank origin; it does not fetch the supplied URL. Editing the input cancels the old lookup and removes its preview. Transfers use the resolved wallet ID shown at confirmation. The account management and receive screens both display this wallet ID with a copy control. Management displays the branch, number and wallet ID in matching non-editable copy boxes.

The contract is `postman/specs/bank-accounts.openapi.yaml`. No production migration or deployment is part of local implementation. Before deployment, take a database backup and run the duplicate audit. After migration, rolling application code back is possible while retaining the additive columns/index. Do not drop `ownerId` after users create accounts: older applications cannot expose additional wallets, even though balances remain in the database. The public `koko_` prefix is presentation/input syntax; database and signed-token identity UUIDs remain unchanged and need no migration.

## Verification

Set `DATABASE_URL` to the isolated `bank_test` database, apply migrations and compile before running `npm run test:accounts`. Every test entry point refuses other database names. The migration test uses its own temporary schema, checks that a collision rolls back all DDL, then checks that valid legacy names, IDs and balances survive.

`test/accounts-http.cjs` starts the real Nest API on loopback port 3403 and a local signed-token fixture on 53435 against `bank_test`. Run `postman collection run postman/collections/accounts --no-report-events` against it. It checks authentication, creation, independent names, uniqueness, field validation, automatic recipient lookup, exact transfers and cross-owner denials. The collection captures the session cookie explicitly. The run is saved in `build/accounts-postman.txt`. No production services are involved. The generated `Bank account contract` collection is a separate contract reference.

Postman organization discovery was unavailable without a signed-in CLI. Known consumers were checked in the local bank, Auth and Misskey repositories. Legacy wallet IDs and the main-wallet balance endpoint remain compatible.
