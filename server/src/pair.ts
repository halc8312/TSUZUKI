// 端末を増やすとき・つなぎ直すときのコードを出す。サーバーを止めずに使える：
//   docker compose exec tsuzuki node dist/pair.js
import { App } from './app.js';
import { pairingCode } from './server.js';

const app = new App({ dbPath: process.env.TSUZUKI_DB ?? './data/tsuzuki.sqlite', masterKey: process.env.TSUZUKI_MASTER_KEY ?? 'x'.repeat(16) });
console.log(`ペアリングコード（15分有効）：${pairingCode(app)}`);
app.close();
