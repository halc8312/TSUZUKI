import { DatabaseSync } from 'node:sqlite';
import { parse } from './util.js';

export type Row = Record<string, any>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, token_hash TEXT UNIQUE, name TEXT, apns_token TEXT, created INTEGER, revoked INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS pairing(code TEXT PRIMARY KEY, expires INTEGER, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY, kind TEXT, name TEXT, base_url TEXT, key_enc TEXT, key_tail TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS models(id TEXT PRIMARY KEY, provider_id TEXT, model_name TEXT, label TEXT, caps TEXT, price_in REAL, price_out REAL, verified_at INTEGER, note TEXT);
CREATE TABLE IF NOT EXISTS role_assign(role TEXT PRIMARY KEY, model_id TEXT);
CREATE TABLE IF NOT EXISTS prefs(k TEXT PRIMARY KEY, v TEXT);

CREATE TABLE IF NOT EXISTS cases(
  id TEXT PRIMARY KEY, title TEXT, state TEXT, size TEXT, goal TEXT, settings TEXT,
  state_reason TEXT, resume TEXT, wake TEXT, prev_state TEXT, scope TEXT,
  created INTEGER, updated INTEGER, last_opened INTEGER, nudged INTEGER DEFAULT 0, tracking TEXT, template_id TEXT, panel_id TEXT);
CREATE TABLE IF NOT EXISTS goal_history(id TEXT PRIMARY KEY, case_id TEXT, at INTEGER, by TEXT, summary TEXT, before TEXT, after TEXT);
CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY, case_id TEXT, at INTEGER, type TEXT, body TEXT);
CREATE INDEX IF NOT EXISTS events_case ON events(case_id, at);
CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, case_id TEXT, state TEXT, plan TEXT, steps TEXT, created INTEGER, updated INTEGER, kind TEXT);
CREATE TABLE IF NOT EXISTS subjects(id TEXT PRIMARY KEY, case_id TEXT, name TEXT, status TEXT, note TEXT, excluded INTEGER DEFAULT 0, ord INTEGER);
CREATE TABLE IF NOT EXISTS aspects(id TEXT PRIMARY KEY, case_id TEXT, name TEXT, excluded INTEGER DEFAULT 0, ord INTEGER);
CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY, case_id TEXT, kind TEXT, title TEXT, parent_id TEXT, source_version INTEGER, current INTEGER, created INTEGER, draft TEXT);
CREATE TABLE IF NOT EXISTS art_versions(id TEXT PRIMARY KEY, artifact_id TEXT, n INTEGER, content TEXT, at INTEGER, by TEXT, note TEXT);
CREATE TABLE IF NOT EXISTS held_changes(id TEXT PRIMARY KEY, artifact_id TEXT, block_id TEXT, proposed TEXT, at INTEGER, state TEXT, by TEXT);
CREATE TABLE IF NOT EXISTS materials(id TEXT PRIMARY KEY, case_id TEXT, kind TEXT, title TEXT, url TEXT, text TEXT, source TEXT, excluded INTEGER DEFAULT 0, status TEXT, error TEXT, fetched_at INTEGER);
CREATE TABLE IF NOT EXISTS evidences(id TEXT PRIMARY KEY, case_id TEXT, subject_id TEXT, aspect_id TEXT, material_id TEXT, quote TEXT, value TEXT, confirmed_at INTEGER, verified INTEGER, claimed TEXT);
CREATE TABLE IF NOT EXISTS cells(id TEXT PRIMARY KEY, case_id TEXT, subject_id TEXT, aspect_id TEXT, value TEXT, mark TEXT, chosen TEXT, user_set INTEGER DEFAULT 0, stale INTEGER DEFAULT 0, note TEXT);
CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY, case_id TEXT, kind TEXT, title TEXT, why TEXT, effect TEXT, cond_id TEXT, payload TEXT, state TEXT, created INTEGER, prepared INTEGER DEFAULT 0, sideline INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS proposal_stats(kind TEXT, case_id TEXT, declined_streak INTEGER DEFAULT 0, PRIMARY KEY(kind, case_id));
CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, scope TEXT, text TEXT, source TEXT, created INTEGER, updated INTEGER, last_used TEXT, paused INTEGER DEFAULT 0, deleted INTEGER DEFAULT 0, kind TEXT);
CREATE TABLE IF NOT EXISTS edit_log(id TEXT PRIMARY KEY, case_id TEXT, kind TEXT, at INTEGER, summary TEXT);
CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY, at INTEGER, case_id TEXT, model_id TEXT, role TEXT, in_tokens INTEGER, out_tokens INTEGER, cost REAL, cost_known INTEGER);
CREATE TABLE IF NOT EXISTS notifications(id TEXT PRIMARY KEY, at INTEGER, case_id TEXT, kind TEXT, title TEXT, body TEXT, status TEXT, group_key TEXT, deliver_at INTEGER);
CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, kind TEXT, case_id TEXT, run_at INTEGER, payload TEXT, state TEXT);
CREATE TABLE IF NOT EXISTS templates(id TEXT PRIMARY KEY, name TEXT, from_case TEXT, spec TEXT, uses INTEGER DEFAULT 0, created INTEGER, panel INTEGER DEFAULT 0, panel_spec TEXT, panel_offered INTEGER DEFAULT 0, archived INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS actions(id TEXT PRIMARY KEY, case_id TEXT, kind TEXT, target TEXT, summary TEXT, body TEXT, state TEXT, created INTEGER, updated INTEGER, result TEXT, undo TEXT, approx_key TEXT);
CREATE TABLE IF NOT EXISTS grants(id TEXT PRIMARY KEY, kind TEXT, target TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS exemplars(id TEXT PRIMARY KEY, name TEXT, text TEXT, from_case TEXT, from_artifact TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, title TEXT, due INTEGER, case_id TEXT, done INTEGER DEFAULT 0, created INTEGER);
CREATE TABLE IF NOT EXISTS reads(id TEXT PRIMARY KEY, case_id TEXT, kind TEXT, what TEXT, at INTEGER);
`;

export class DB {
  h: DatabaseSync;
  constructor(path: string) {
    this.h = new DatabaseSync(path);
    this.h.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=5000;');
    this.h.exec(SCHEMA);
  }
  run(sql: string, ...p: any[]) { return this.h.prepare(sql).run(...p); }
  get(sql: string, ...p: any[]): Row | undefined { return this.h.prepare(sql).get(...p) as Row | undefined; }
  all(sql: string, ...p: any[]): Row[] { return this.h.prepare(sql).all(...p) as Row[]; }
  tx<T>(fn: () => T): T {
    this.h.exec('BEGIN');
    try { const r = fn(); this.h.exec('COMMIT'); return r; } catch (e) { this.h.exec('ROLLBACK'); throw e; }
  }
  pref<T>(k: string, d: T): T { return parse(this.get('SELECT v FROM prefs WHERE k=?', k)?.v, d); }
  setPref(k: string, v: unknown) { this.run('INSERT INTO prefs(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, JSON.stringify(v)); }
  meta(k: string): string | undefined { return this.get('SELECT v FROM meta WHERE k=?', k)?.v; }
  setMeta(k: string, v: string) { this.run('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, v); }
  close() { this.h.close(); }
}
