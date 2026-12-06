import { App } from './app.js';
import { buildServer, pairingCode } from './server.js';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const dbPath = process.env.TSUZUKI_DB ?? './data/tsuzuki.sqlite';
const masterKey = process.env.TSUZUKI_MASTER_KEY ?? '';
if (masterKey.length < 16) {
  console.error('TSUZUKI_MASTER_KEY（16文字以上）を設定してください。APIキーの暗号化に使います。');
  process.exit(1);
}
mkdirSync(dirname(dbPath), { recursive: true });
const app = new App({ dbPath, masterKey });
const srv = buildServer(app);
app.startScheduler();

const port = Number(process.env.PORT ?? 8787);
await srv.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
console.log(`つづきサーバーを起動しました（ポート ${port}）`);
const devices = app.db.get('SELECT COUNT(*) AS n FROM devices WHERE revoked=0')!.n as number;
if (devices === 0 || process.argv.includes('--pair')) {
  console.log(`ペアリングコード（15分有効）：${pairingCode(app)}`);
  console.log('iPhoneのアプリで、このサーバーのURLとコードを入力してください。');
}
const bye = () => { app.close(); void srv.close().then(() => process.exit(0)); };
process.on('SIGTERM', bye); process.on('SIGINT', bye);
