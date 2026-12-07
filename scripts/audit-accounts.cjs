const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
(async () => {
  const duplicates = await prisma.$queryRaw`
    SELECT btrim(normalize("branchName", NFC)) AS "branchName",
      normalize("accountNumber", NFKC) AS "accountNumber", array_agg(id ORDER BY id) AS ids
    FROM "User" GROUP BY 1, 2 HAVING count(*) > 1`;
  console.log(JSON.stringify({ duplicateAddresses: duplicates }, null, 2));
  if (duplicates.length) process.exitCode = 1;
})().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
