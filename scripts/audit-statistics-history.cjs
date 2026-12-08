require('reflect-metadata');
const { PrismaClient, Prisma } = require('@prisma/client');
const { reconcileLedgerHistory } = require('../dist/statistics/ledger-history');

if (!process.env.DATABASE_URL) {
  console.error(
    'Set DATABASE_URL explicitly, then run this script after npm run build.',
  );
  process.exitCode = 1;
} else {
  const db = new PrismaClient();
  (async () => {
    try {
      const result = await db.$transaction(
        async (tx) => {
          await tx.$executeRaw`SET TRANSACTION READ ONLY`;
          return reconcileLedgerHistory(tx);
        },
        { isolationLevel: 'RepeatableRead', timeout: 20000 },
      );
      console.log(JSON.stringify(result, null, 2));
      if (
        result.mismatches ||
        result.unknown ||
        !new Prisma.Decimal(result.reconstructedSupply).equals(
          result.currentSupply,
        )
      ) {
        process.exitCode = 2;
      }
    } finally {
      await db.$disconnect();
    }
  })().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
