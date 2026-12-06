import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

/** APIキーの暗号化。マスター鍵は環境変数 TSUZUKI_MASTER_KEY から作る */
export class Vault {
  private key: Buffer;
  constructor(secret: string) {
    if (!secret || secret.length < 16) throw new Error('TSUZUKI_MASTER_KEY は16文字以上にしてください');
    this.key = scryptSync(secret, 'tsuzuki-vault-v1', 32);
  }
  seal(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
  }
  open(sealed: string): string {
    const [iv, tag, enc] = sealed.split('.').map(s => Buffer.from(s, 'base64'));
    const d = createDecipheriv('aes-256-gcm', this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  }
}
