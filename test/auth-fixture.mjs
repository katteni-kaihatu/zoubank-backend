import http from 'node:http';
import {generateKeyPair, exportSPKI, SignJWT} from 'jose';

const {publicKey, privateKey} = await generateKeyPair('EdDSA');
const key = await exportSPKI(publicKey);
http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/publickey') return res.end(JSON.stringify({key}));
  if (req.url.startsWith('/token')) {
    const kind = new URL(req.url, 'http://localhost').searchParams.get('kind');
    const payload = kind === 'old' ? {id: 'http-shared-old', resoniteUserId: 'U-http-shared', displayName: 'Original'} :
      kind === 'grid' ? {id: 'http-shared-grid', resoniteUserId: null, displayName: 'Duplicate'} :
      kind === 'reconcile' ? {id: 'http-shared-old', resoniteUserId: 'U-http-shared', authUserIds: ['http-shared-grid'], displayName: 'Shared', purpose: 'reconcile-accounts'} :
      {id: 'auth-postman-grid', resoniteUserId: null, displayName: 'Grid Test'};
    const token = await new SignJWT(payload)
      .setProtectedHeader({alg: 'EdDSA'}).setAudience('http://localhost:3403').setExpirationTime('5m').sign(privateKey);
    return res.end(JSON.stringify({token}));
  }
  res.statusCode = 404;
  res.end('{}');
}).listen(53435, '127.0.0.1', () => console.log('Isolated Auth fixture ready on 53435'));
