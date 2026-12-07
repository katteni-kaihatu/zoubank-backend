# Local bank and KokoAuth

This environment uses real KokoAuth login and a separate, initially empty local bank database. No production database, balances or signing keys are copied.

1. In the Auth repository, set `BANK_ORIGIN=http://127.0.0.1:53450` in the ignored `.env.development.local` file and run `npm run dev`.
2. In this backend repository, run `npm ci` once, then `npm run dev:local`.
3. In the bank frontend repository, run `npm ci` once, then `npm run dev:local`.
4. Open http://127.0.0.1:53450/login and select KokoAuth.

| Service | Local address |
| --- | --- |
| KokoAuth | http://127.0.0.1:53440 |
| Bank UI and same-origin API proxy | http://127.0.0.1:53450 |
| Bank backend | http://127.0.0.1:53451 |
| PostgreSQL | 127.0.0.1:55435, database/user `zoubank_dev` |
| Redis | 127.0.0.1:56380 |

Docker Desktop and Node 24 are required. The backend runner starts only the dedicated PostgreSQL and Redis containers, applies migrations, generates the Prisma client, and watches the backend. All listeners bind to loopback. The session secret and local admin token are generated in memory; they are not production credentials. The local database password is `zoubank-dev-only`.

Ctrl+C stops each application. `npm run dev:stop-db` stops the bank containers while preserving volumes `zoubank-local-dev_zoubank_dev_data` and `zoubank-local-dev_zoubank_dev_redis`. Restart the bank backend whenever Auth is restarted, because the Auth development key changes at startup.

## Connection settings

- Auth `BANK_ORIGIN`: the bank's externally visible origin, used for JWT audience and `/api/auth/reconcile`. Locally this is the UI origin, not backend port 53451.
- Backend `AUTH_PUBLIC_KEY_URL`: KokoAuth `/api/publickey` endpoint. Defaults to production outside the local runner.
- Backend `APP_AUDIENCE`: must match `BANK_ORIGIN`.
- Backend `DATABASE_URL`, `REDIS_URL`, `SESSION_SECRET`, `ADMIN_API_TOKEN`, `HOST`, `PORT`: supplied with isolated local settings by the runner.
- Frontend `NEXT_PUBLIC_AUTH_ORIGIN`: Auth origin used by login and login settings.
- Frontend `BACKEND_ORIGIN`: private target for `/api/*` proxy requests; `NEXT_PUBLIC_API_URL` remains a legacy fallback.

An Auth application token is a short-lived credential for the bank. Bank reconciliation uses a separate signed token with `purpose=reconcile-accounts`; ordinary login tokens cannot merge wallets.

## Verification

On 2026-12-08, a real GridSpace OAuth login returned through local KokoAuth to the local bank, opening an empty development wallet. Auth's 50 tests and the bank's 7 identity tests passed against separate test databases. The local Postman collection passed 8 assertions across 6 requests; the report is saved locally at `build/local-api-check.txt`. Run it again with:

```sh
postman collection run postman/collections/local-setup -e postman/environments/local.environment.yaml --no-report-events
```

Postman runs and artifacts stay local; no cloud workspace is bound. The OpenAPI file documents the existing login/reconciliation contract. Frontend type checking and changed-file lint also passed. Production dependency audits report no findings. Some development-tool dependency findings remain; only compatible lockfile fixes were applied in this setup.
