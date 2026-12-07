import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const env = {
  ...process.env,
  NODE_ENV: 'development',
  LOCAL_DEV_MODE: '1',
  HOST: '127.0.0.1',
  PORT: '53451',
  DATABASE_URL:
    'postgresql://zoubank_dev:zoubank-dev-only@127.0.0.1:55435/zoubank_dev',
  REDIS_URL: 'redis://127.0.0.1:56380',
  APP_AUDIENCE: 'http://127.0.0.1:53450',
  AUTH_PUBLIC_KEY_URL: 'http://127.0.0.1:53440/api/publickey',
  SESSION_SECRET: randomBytes(48).toString('hex'),
  ADMIN_API_TOKEN: randomBytes(48).toString('hex'),
};
const children = [];
let closing = false;
function close(code = 0) {
  if (closing) return;
  closing = true;
  for (const child of children) child.kill();
  process.exitCode = code;
}
process.on('SIGINT', () => close());
process.on('SIGTERM', () => close());
function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(command + ' exited ' + result.status);
}
function watch(args) {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  children.push(child);
  child.on('error', (error) => {
    console.error(error.message);
    close(1);
  });
  child.on('exit', (code) => {
    if (!closing) close(code ?? 1);
  });
}
try {
  const response = await fetch(env.AUTH_PUBLIC_KEY_URL, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok || typeof (await response.json()).key !== 'string')
    throw new Error('Start local KokoAuth on port 53440 first');
  run('docker', ['compose', '-f', 'compose.dev.yml', 'up', '-d', '--wait']);
  const prisma = path.join(root, 'node_modules/prisma/build/index.js');
  const compiler = path.join(root, 'node_modules/typescript/bin/tsc');
  run(process.execPath, [prisma, 'generate']);
  run(process.execPath, [prisma, 'migrate', 'deploy']);
  run(process.execPath, [compiler, '--project', 'tsconfig.build.json']);
  console.log('Local bank API: http://127.0.0.1:53451');
  console.log('Local bank frontend: http://127.0.0.1:53450');
  watch([
    compiler,
    '--project',
    'tsconfig.build.json',
    '--watch',
    '--preserveWatchOutput',
  ]);
  const watchPaths = ['win32', 'darwin'].includes(process.platform)
    ? ['--watch-path=./dist']
    : [];
  watch(['--watch', ...watchPaths, 'dist/main.js']);
} catch (error) {
  console.error(error.message);
  close(1);
}
