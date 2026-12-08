// Create one dedicated BOT and a scoped game key. Never print the key to logs.
import { randomBytes, createHash, randomInt } from 'node:crypto';
import { open } from 'node:fs/promises';
import { PrismaClient } from '@prisma/client';

const [name, returnUrl, output, ...options] = process.argv.slice(2);
if (!name || !returnUrl || !output) throw new Error('Usage: node scripts/create-game-application.mjs <name> <return-url> <private-output.json> [--enable-bonus] [--reference-param name]');
let maxBonusPercent = 0;
let referenceParameter = 'reference';
for (let i = 0; i < options.length; i++) {
  if (options[i] === '--enable-bonus' || options[i] === '--pair-bonus') maxBonusPercent = 25;
  else if (options[i] === '--reference-param') referenceParameter = options[++i];
  else throw new Error('Unknown option');
}
if (typeof referenceParameter !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(referenceParameter)) throw new Error('Invalid reference parameter');
if (!name.trim() || name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) throw new Error('Invalid application name');
const url = new URL(returnUrl);
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) throw new Error('HTTPS is required outside localhost');
if (url.username || url.password || url.hash || url.search) throw new Error('Use a plain callback URL');
const db = new PrismaClient();
const outputFile = await open(output, 'wx', 0o600);
try {
  const key = randomBytes(48).toString('base64url');
  const created = await db.$transaction(async tx => {
    const wallet = await tx.user.create({ data: { role: 'BOT', accountName: name, branchName: '連携サービス', accountNumber: String(randomInt(1000000, 10000000)) } });
    const application = await tx.gameApplication.create({ data: { name, maxBonusPercent, referenceParameter, walletId: wallet.id, returnUrl: url.href, apiKeyHash: createHash('sha256').update(key).digest('hex') } });
    const result = { applicationId: application.id, walletId: wallet.id, apiKey: key, returnUrl: url.href, referenceParameter };
    await outputFile.writeFile(JSON.stringify(result));
    await outputFile.sync();
    return result;
  });
  console.log(JSON.stringify({ applicationId: created.applicationId, walletId: created.walletId, keyFile: output }));
} finally { await outputFile.close(); await db.$disconnect(); }
