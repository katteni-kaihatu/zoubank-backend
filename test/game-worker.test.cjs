// Run against isolated bank_games_test and bubble_test databases only.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { mkdir, writeFile } = require('node:fs/promises');
const { randomBytes, createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const path = require('node:path');
const { PrismaService } = require('../dist/prisma/prisma.service');
const { UserService } = require('../dist/user/user.service');
const { GamePaymentService } = require('../dist/game/game-payment.service');

test('real bank HTTP and worker recover one paid game without duplicate money', { timeout: 90000 }, async () => {
  assert.match(process.env.DATABASE_URL ?? '', /\/bank_games_test(?:_v6)?(?:\?|$)/);
  const root = process.env.BUBBLE_TEST_MISSKEY_ROOT;
  assert.ok(root, 'Set BUBBLE_TEST_MISSKEY_ROOT to the Misskey checkout');
  const requireMisskey = createRequire(path.join(root, 'packages/backend/package.json'));
  const { Pool } = requireMisskey('pg');
  const sql = new Pool({ host: '127.0.0.1', port: 55436, database: process.env.BUBBLE_TEST_DATABASE ?? 'bubble_test', user: 'postgres', password: 'bubble-local-only' });
  const db = new PrismaService();
  const users = new UserService(db);
  const service = new GamePaymentService(db, users);
  const key = randomBytes(48).toString('base64url');
  const secret = randomBytes(48).toString('base64url');
  const owner = await users.upsertUserByAuthIdentity('worker-fixture', null, '連携テスト');
  const bot = await db.user.create({ data: { role: 'BOT', accountName: 'worker test', branchName: '試験', accountNumber: String(Date.now()).slice(-7) } });
  const app = await db.gameApplication.create({ data: { name: 'worker test', walletId: bot.id, returnUrl: 'http://localhost:3200/bubble-challenge', referenceParameter: 'challenge', maxBonusPercent: 25, apiKeyHash: createHash('sha256').update(key).digest('hex') } });
  await db.user.update({ where: { id: owner.id }, data: { balance: 3000 } });
  await sql.query('DELETE FROM bubble_game_session');
  await sql.query(`INSERT INTO meta (id) VALUES ('bubble-test') ON CONFLICT DO NOTHING`);
  await sql.query(`UPDATE meta SET "bubbleGameSettings"=$1, "bubbleGameApiKey"=$2`, [JSON.stringify({ enabled: true, bankApiUrl: 'http://127.0.0.1:53503', bankPageUrl: 'http://localhost:53500', authUrl: 'https://auth.resonite.love', stakes: [100, 200, 500], rewardMultiplier: 5, fragmentPercent: 10, fragmentEvery: 8, bonusChancePercent: 100, idleSeconds: 30 }), key]);
  let bank;
  let worker;
  const output = [];
  const launch = (exe, args, options) => {
    const child = spawn(exe, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', data => output.push(String(data)));
    child.stderr.on('data', data => output.push(String(data)));
    return child;
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const ready = async url => {
    for (let i = 0; i < 80; i++) {
      try { await fetch(url); return; } catch {}
      await wait(250);
    }
    throw new Error(`Server failed to start: ${output.join('').slice(-3000)}`);
  };
  const stop = async child => {
    if (!child || child.exitCode !== null) return;
    const ended = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGKILL'); await ended;
  };
  const startWorker = async () => {
    worker = launch(process.execPath, ['built/bubble-worker.js'], {
      cwd: path.join(root, 'packages/backend'), env: { ...process.env, MISSKEY_CONFIG_YML: process.env.BUBBLE_TEST_CONFIG ?? 'bubble-test.yml', BUBBLE_WORKER_SECRET: secret, BUBBLE_WORKER_PORT: '54834' },
    });
    await ready('http://127.0.0.1:54834');
  };
  const command = async body => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const response = await fetch('http://127.0.0.1:54834/command', { method: 'POST', headers: { 'content-type': 'application/json', 'x-bubble-secret': secret }, body: JSON.stringify({ userId: 'workerfixture', ...body }) });
      const result = await response.json();
      if (response.status === 400 && result.error === '試合情報を同期しています。' && attempt < 39) { await wait(50); continue; }
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.ok(!JSON.stringify(result).includes(key));
      return result.session;
    }
  };
  try {
    bank = launch(process.execPath, ['dist/main.js'], { cwd: path.resolve(__dirname, '..'), env: { ...process.env, PORT: '53503', HOST: '127.0.0.1', SESSION_SECRET: secret, REDIS_URL: 'redis://127.0.0.1:56380/13', APP_AUDIENCE: 'http://localhost:53500', BANK_PUBLIC_ORIGIN: 'http://localhost:53500' } });
    await ready('http://127.0.0.1:53503');
    if (process.env.RUN_POSTMAN === '1') {
      await mkdir('.tmp', { recursive: true });
      await writeFile('.tmp/game.environment.json', JSON.stringify({ name: 'Isolated game test', values: [
        { key: 'baseUrl', value: 'http://127.0.0.1:53503', enabled: true },
        { key: 'bearerToken', value: key, enabled: true },
        { key: 'payerAuthId', value: 'worker-fixture', enabled: true },
      ] }));
      const result = spawnSync('postman', ['collection', 'run', 'postman/collections/game-payments-smoke', '-e', '.tmp/game.environment.json', '--no-report-events'], { shell: true, encoding: 'utf8' });
      console.log(result.stdout);
      await writeFile('.tmp/game-postman-result.txt', result.stdout + result.stderr);
      assert.equal(result.status, 0, result.stderr);
    }
    await startWorker();
    const pending = await command({ action: 'create', authId: 'worker-fixture', stake: 100 });
    assert.equal(pending.phase, 'pending');
    const payment = await db.gamePayment.findFirstOrThrow({ where: { applicationId: app.id, reference: pending.id } });
    assert.equal(payment.title, 'バブルチャレンジ (NORMAL)');
    assert.match(payment.description, /最初に触れたバブル/);
    assert.equal(new URL(pending.paymentUrl).pathname, '/payment');
    await Promise.all([service.approve(payment.id, owner.id, {}), service.approve(payment.id, owner.id, {})]);
    const playing = await command({ action: 'resume', id: pending.id });
    assert.equal(playing.phase, 'playing');
    assert.ok(playing.replay.seed);
    const inputs = [{ frame: 30, sequence: 1, operation: 'drop', x: 225 }];
    const synced = await command({ action: 'sync', id: pending.id, frame: 60, inputs });
    assert.equal(synced.frame, 60);
    await wait(300);
    assert.equal((await command({ action: 'sync', id: pending.id, frame: 60, inputs })).sequence, 1);
    await wait(1100);
    await stop(worker);
    // Pre-mode records must still resume as NORMAL.
    await sql.query(`UPDATE bubble_game_session SET data=data-'gameMode' WHERE id=$1`, [pending.id]);
    await startWorker();
    const restored = await command({ action: 'resume', id: pending.id });
    assert.equal(restored.phase, 'playing');
    assert.equal(restored.gameMode, 'normal');
    assert.equal(restored.sequence, 1);
    assert.equal(restored.frame, 60);
    assert.equal(restored.replay.seed, playing.replay.seed);
    assert.deepEqual(restored.replay.inputs, inputs);
    await stop(bank);
    const deferred = await command({ action: 'finish', id: pending.id, frame: 60, inputs: [...inputs, { frame: 60, sequence: 2, operation: 'surrender', x: 225 }] });
    assert.equal(deferred.phase, 'settling');
    await stop(worker);
    bank = launch(process.execPath, ['dist/main.js'], { cwd: path.resolve(__dirname, '..'), env: { ...process.env, PORT: '53503', HOST: '127.0.0.1', SESSION_SECRET: secret, REDIS_URL: 'redis://127.0.0.1:56380/13', APP_AUDIENCE: 'http://localhost:53500' } });
    await ready('http://127.0.0.1:53503'); await startWorker();
    let settled;
    for (let i = 0; i < 60; i++) {
      settled = await command({ action: 'poll', id: pending.id });
      if (settled.phase === 'settled') break;
      await wait(250);
    }
    assert.equal(settled.phase, 'settled');
    await command({ action: 'finish', id: pending.id });
    assert.equal(Number((await db.user.findUniqueOrThrow({ where: { id: owner.id } })).balance), 2900);
    assert.equal(await db.transaction.count({ where: { senderUserId: owner.id, recipientUserId: bot.id } }), 1);
    const saved = (await sql.query('SELECT active,data FROM bubble_game_session WHERE id=$1', [pending.id])).rows[0];
    assert.equal(saved.active, false);
    assert.equal(saved.data.apiKey, '');
    assert.equal(saved.data.paymentTitle, payment.title);
    // Recover an old worker's ambiguous create without adding new immutable metadata.
    const legacy = await command({ action: 'create', authId: 'worker-fixture', stake: 100 });
    const legacyPayment = await db.gamePayment.findFirstOrThrow({ where: { reference: legacy.id } });
    await stop(worker);
    await db.gamePayment.update({ where: { id: legacyPayment.id }, data: { title: null, description: null } });
    await sql.query(`UPDATE bubble_game_session SET data=jsonb_set(data-'paymentTitle'-'paymentDescription','{paymentId}','null'::jsonb) WHERE id=$1`, [legacy.id]);
    await startWorker();
    const legacyRecovered = await command({ action: 'resume', id: legacy.id });
    assert.equal(new URL(legacyRecovered.paymentUrl).pathname, '/game-payment');
    assert.equal(await db.gamePayment.count({ where: { reference: legacy.id } }), 1);
    await service.transition(legacyPayment.id, app, 'cancel');
    assert.equal((await command({ action: 'poll', id: legacy.id })).phase, 'expired');
    // A paid entry abandoned before returning to the game is refunded after recovery.
    const abandoned = await command({ action: 'create', authId: 'worker-fixture', stake: 200 });
    const abandonedPayment = await db.gamePayment.findFirstOrThrow({ where: { reference: abandoned.id } });
    await service.approve(abandonedPayment.id, owner.id, {});
    await stop(worker);
    await sql.query(`UPDATE bubble_game_session SET data=jsonb_set(data,'{paidSeenAt}',$2::jsonb) WHERE id=$1`, [abandoned.id, String(Date.now() - 301000)]);
    await startWorker(); await wait(1500);
    const refunded = await command({ action: 'poll', id: abandoned.id });
    assert.equal(refunded.phase, 'refunded');
    assert.equal(Number((await db.user.findUniqueOrThrow({ where: { id: owner.id } })).balance), 2900);
    for (const gameMode of ['square', 'yen', 'sweets']) {
      const entry = await command({ action: 'create', authId: 'worker-fixture', stake: 100, gameMode });
      assert.equal(entry.gameMode, gameMode);
      const entryPayment = await db.gamePayment.findFirstOrThrow({ where: { reference: entry.id } });
      await service.approve(entryPayment.id, owner.id, {});
      const begun = await command({ action: 'resume', id: entry.id });
      assert.equal(begun.gameMode, gameMode);
      await wait(300);
      await command({ action: 'sync', id: entry.id, frame: 60, inputs });
      await stop(worker); await startWorker();
      const replayed = await command({ action: 'resume', id: entry.id });
      assert.equal(replayed.gameMode, gameMode);
      assert.equal(replayed.frame, 60);
      assert.equal(replayed.replay.seed, begun.replay.seed);
      const finished = await command({ action: 'finish', id: entry.id, frame: 60, inputs: [...inputs, { frame: 60, sequence: 2, operation: 'surrender', x: 225 }] });
      assert.equal(finished.phase, 'settled');
    }
    assert.equal(Number((await db.user.findUniqueOrThrow({ where: { id: owner.id } })).balance), 2600);
    await sql.query(`UPDATE meta SET \"bubbleGameSettings\"=jsonb_set(\"bubbleGameSettings\",'{bonusChancePercent}','50')`);
    const bonusEntry = await command({ action: 'create', authId: 'worker-fixture', stake: 100 });
    const bonusPayment = await db.gamePayment.findFirstOrThrow({ where: { reference: bonusEntry.id } });
    assert.equal(bonusPayment.bonusPercent, 1);
    const { pathToFileURL } = require('node:url');
    const { DropAndFusionGame } = await import(pathToFileURL(path.join(root, 'packages/misskey-bubble-game/built/index.js')).href);
    let seed;
    for (let i = 0; i < 1000; i++) {
      const probe = new DropAndFusionGame({ seed: `bank-clear-${i}`, gameMode: 'normal', bonusChancePercent: 50 });
      let stock;
      probe.on('changeStock', value => { stock = value; }); probe.start();
      const selected = stock[0].mono.level === 2 && stock[1].mono.isBonus;
      probe.dispose();
      if (selected) { seed = `bank-clear-${i}`; break; }
    }
    assert.ok(seed);
    await stop(worker);
    await sql.query(`UPDATE bubble_game_session SET data=jsonb_set(data,'{seed}',$2::jsonb) WHERE id=$1`, [bonusEntry.id, JSON.stringify(seed)]);
    await startWorker();
    await service.approve(bonusPayment.id, owner.id, {});
    await command({ action: 'resume', id: bonusEntry.id });
    await wait(300);
    const bonusInputs = [{ frame: 30, sequence: 1, operation: 'drop', x: 225 }, { frame: 90, sequence: 2, operation: 'drop', x: 225 }];
    const earned = await command({ action: 'sync', id: bonusEntry.id, frame: 210, inputs: bonusInputs });
    assert.equal(earned.bonusClears, 1);
    assert.equal(earned.bonusUnits, 2);
    assert.equal(earned.earned, 2);
    const bonusFinal = await command({ action: 'finish', id: bonusEntry.id, frame: 210, inputs: [...bonusInputs, { frame: 210, sequence: 3, operation: 'surrender', x: 225 }] });
    assert.equal(bonusFinal.phase, 'settled');
    assert.equal(Number((await db.user.findUniqueOrThrow({ where: { id: owner.id } })).balance), 2502);
    // A score claim alone never earns a flight reward.
    await sql.query(`UPDATE meta SET "bubbleGameSettings"=jsonb_set("bubbleGameSettings",'{flightEnabled}','true')`);
    const forged = await command({ game: 'flight', action: 'create', authId: 'worker-fixture', stake: 100 });
    const forgedPayment = await db.gamePayment.findFirstOrThrow({ where: { reference: forged.id } });
    await service.approve(forgedPayment.id, owner.id, {});
    await command({ game: 'flight', action: 'poll', id: forged.id });
    const rejectedScore = await command({ game: 'flight', action: 'finish', id: forged.id, score: 100000 });
    assert.equal(rejectedScore.score, 0);
    assert.equal(rejectedScore.earned, 0);
    // The server reproduces real input, and keeps the verified reward across a restart and retry.
    const flight = await command({ game: 'flight', action: 'create', authId: 'worker-fixture', stake: 100 });
    const flightPayment = await db.gamePayment.findFirstOrThrow({ where: { reference: flight.id } });
    await service.approve(flightPayment.id, owner.id, {});
    const begunFlight = await command({ game: 'flight', action: 'poll', id: flight.id });
    const { FlightSimulation } = await import(pathToFileURL(path.join(root, 'packages/misskey-bubble-game/built/flight.js')).href);
    class Pilot extends FlightSimulation {
      fly() {
        const gate = this.gates.find(g => g.x + 58 >= 77);
        if (this.state === 'ready' || (this.y > gate.gapY + 8 && this.vy >= 0)) this.flap();
        this.step();
      }
    }
    const pilot = new Pilot(begunFlight.seed);
    while (pilot.state !== 'crashed' && pilot.frame < 1000 && pilot.score < 1) pilot.fly();
    await wait(Math.ceil(pilot.frame * 1000 / 60));
    const proof = { frame: pilot.frame, flaps: pilot.flaps };
    const verified = await command({ game: 'flight', action: 'progress', id: flight.id, score: 100000, ...proof });
    assert.equal(verified.score, pilot.score);
    await stop(worker); await startWorker();
    const restoredFlight = await command({ game: 'flight', action: 'poll', id: flight.id });
    assert.equal(restoredFlight.score, pilot.score);
    const settledFlight = await command({ game: 'flight', action: 'finish', id: flight.id, ...proof });
    assert.equal(settledFlight.earned, Math.min(pilot.score * begunFlight.unit, begunFlight.rewardLimit));
    await command({ game: 'flight', action: 'finish', id: flight.id, score: 100000 });
    assert.equal(await db.transaction.count({ where: { externalData: { path: ['customData', 'gamePaymentId'], equals: flightPayment.id } } }), 1 + (pilot.score > 0 ? 1 : 0));
  } finally {
    await stop(worker); await stop(bank); await sql.end(); await db.$disconnect();
  }
});
