import { Injectable, Logger } from '@nestjs/common';
import { importSPKI, jwtVerify, KeyLike } from 'jose';
import * as process from 'node:process';

@Injectable()
export class JwtService {
  logger = new Logger(JwtService.name);
  publicKey: Promise<KeyLike>;

  constructor() {
    this.publicKey = this.getPublicKey().then((key) =>
      importSPKI(key, 'EdDSA'),
    );
  }

  // Fetch the public key from the auth server
  async getPublicKey() {
    const result = await fetch(
      process.env.AUTH_PUBLIC_KEY_URL ??
        'https://auth.resonite.love/api/publickey',
      { signal: AbortSignal.timeout(15000) },
    );
    if (!result.ok) throw new Error('Could not retrieve the Auth public key');
    const json = await result.json();
    return json.key;
  }

  // Verify the token
  async verify(token: string) {
    const APP_AUDIENCE = process.env.APP_AUDIENCE;
    if (!APP_AUDIENCE) throw new Error('APP_AUDIENCE is required');
    return jwtVerify(token, await this.publicKey, {
      algorithms: ['EdDSA'],
      audience: APP_AUDIENCE,
    });
  }
}
