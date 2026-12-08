# Account activity regression

`postman/specs/account-activity.openapi.yaml` is the contract. The generated
collection is configured for the isolated fixture server in
`test/account-activity.test.cjs`. Its `X-Test-Actor` header is understood only by
that test server; it is not an authentication method in the bank application.

After applying migrations to a local `bank_activity_test` database, run:

```powershell
$env:DATABASE_URL = '<local PostgreSQL URL ending in /bank_activity_test>'
$env:RUN_POSTMAN = '1'
npm run build
node --test test/account-activity.test.cjs
```

The test refuses to run against other database names. It replaces data in that
isolated database. It verifies decimal precision, Japan date boundaries,
daily/weekly/monthly buckets, blank intervals, BOT supply effects, cursor
continuation after inserts, ownership, API-key scope, and backwards-compatible
account reads. Postman adds seven saved requests and ten response assertions;
its local report is written to `.tmp/account-activity-postman.txt`.

The browser requests `GET /accounts/:id?includeHistory=false`, and independently
loads activity or a transaction page. Default account responses for existing
clients retain history. The migration adds indexes only; it changes no balances
or ledger entries. Deploy the backend and its migration before the new frontend.
