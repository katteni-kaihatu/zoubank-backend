const test = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const path = require('node:path');

test('migration refuses duplicate addresses atomically and preserves valid legacy data', () => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_test(?:\?|$)/);
  const schema = `account_migration_${process.pid}`;
  const run = sql => spawnSync('docker', ['exec','-i','zoubank-local-dev-db-1','psql','-X','-q','-t','-A','-v','ON_ERROR_STOP=1','-U','zoubank_dev','-d','bank_test'], {input:`SET search_path TO ${schema};\n${sql}`,encoding:'utf8'});
  const ok = sql => { const result=run(sql); assert.equal(result.status,0,result.stderr); return result.stdout.trim(); };
  const migration=readFileSync(path.join(__dirname,'../prisma/migrations/20261208031000_multiple_accounts/migration.sql'),'utf8');
  try {
    ok(`CREATE SCHEMA ${schema}; CREATE TABLE "User" (id TEXT PRIMARY KEY, "displayName" TEXT, "resoniteUserId" TEXT, "authUserId" TEXT, "branchName" TEXT NOT NULL, "accountNumber" TEXT NOT NULL, balance NUMERIC); INSERT INTO "User" VALUES ('a','以前の名義',NULL,'auth-a','本店','1234567',123.45),('b','別名義',NULL,'auth-b','本店','1234567',20);`);
    const rejected=run(migration);
    assert.notEqual(rejected.status,0);
    assert.match(rejected.stderr,/Duplicate bank addresses/);
    assert.equal(ok(`SELECT count(*) FROM information_schema.columns WHERE table_schema='${schema}' AND table_name='User' AND column_name='accountName';`),'0');
    assert.equal(ok('SELECT sum(balance) FROM "User";'),'143.45');
    ok(`UPDATE "User" SET "accountNumber"='7654321' WHERE id='b';`);
    ok(migration);
    assert.equal(ok(`SELECT "accountName" || ':' || balance::text FROM "User" WHERE id='a';`),'以前の名義:123.45');
    assert.equal(ok('SELECT count(*) FROM "User";'),'2');
    assert.notEqual(run(`INSERT INTO "User"(id,"branchName","accountNumber") VALUES('c','本店','1234567');`).status,0);
  } finally { ok(`DROP SCHEMA IF EXISTS ${schema} CASCADE;`); }
});
