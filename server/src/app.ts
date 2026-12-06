import { DB } from './db.js';
import { Vault } from './crypto.js';
import { Llm } from './llm.js';
import { Bus } from './bus.js';
import { Cases } from './cases.js';
import { Research } from './research.js';
import { Artifacts } from './artifacts.js';
import { Memory } from './memory.js';
import { Notifier } from './notify.js';
import { DelegationStore } from './delegation.js';
import { Proactive } from './proactive.js';
import { Runner } from './runner.js';
import { Longrun } from './longrun.js';
import { Tracker } from './tracker.js';
import { Reads } from './reads.js';
import { Actions } from './actions.js';
import { Templates } from './templates.js';
import { Derive } from './derive.js';
import { Estimate } from './estimate.js';
import { realFetcher, type Fetcher } from './fetcher.js';

export interface AppOptions { dbPath: string; masterKey: string; fetcher?: Fetcher }

/** すべての部品をつなぐ。部品どうしはここを通して呼び合う */
export class App {
  db: DB; vault: Vault; llm: Llm; bus = new Bus(); fetcher: Fetcher;
  cases: Cases; research: Research; artifacts: Artifacts; memory: Memory; notifier: Notifier; delegation: DelegationStore;
  proactive: Proactive; runner: Runner; longrun: Longrun; milestones: Longrun; tracker: Tracker; reads: Reads; actions: Actions;
  templates: Templates; derive: Derive; estimate: Estimate;
  estimateThreshold = Number(process.env.TSUZUKI_ESTIMATE_MIN ?? 4);
  private timer?: NodeJS.Timeout;

  constructor(o: AppOptions) {
    this.db = new DB(o.dbPath);
    this.vault = new Vault(o.masterKey);
    this.fetcher = o.fetcher ?? realFetcher;
    this.llm = new Llm(this.db, this.vault);
    this.cases = new Cases(this); this.research = new Research(this); this.artifacts = new Artifacts(this);
    this.memory = new Memory(this); this.notifier = new Notifier(this); this.delegation = new DelegationStore(this);
    this.proactive = new Proactive(this); this.runner = new Runner(this); this.longrun = new Longrun(this); this.milestones = this.longrun;
    this.tracker = new Tracker(this); this.reads = new Reads(this); this.actions = new Actions(this);
    this.templates = new Templates(this); this.derive = new Derive(this); this.estimate = new Estimate(this);
    this.recoverAfterRestart();
  }
  /** 再起動のあと、進行中だった案件は「止めています」にして理由を示す。勝手に再開しない */
  private recoverAfterRestart() {
    for (const c of this.db.all(`SELECT id FROM cases WHERE state IN ('running','preparing')`)) {
      if (this.runner.isRunning(c.id)) continue;
      if (c.id && this.db.get(`SELECT state FROM cases WHERE id=?`, c.id)!.state === 'running') {
        this.cases.setState(c.id, 'stopped', 'サーバーが再起動したため止まりました');
        this.db.run('UPDATE cases SET resume=? WHERE id=?', JSON.stringify(this.runner.resumeInfo(c.id)), c.id);
      }
    }
  }
  startScheduler(everyMs = 30_000) {
    this.timer = setInterval(() => { void this.longrun.tick().catch(() => { /* 次の周期で再試行 */ }); }, everyMs);
    this.timer.unref?.();
  }
  close() { if (this.timer) clearInterval(this.timer); this.db.close(); }
}
