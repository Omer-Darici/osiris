/**
 * The Ops Center's memory: one SQLite file, through Node's own driver, so
 * there is no native module to build. Positions are kept as one compressed
 * blob per snapshot — nine thousand aircraft every ten minutes would be over a
 * million rows a day, and is about 25 MB this way.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Alarm, Item, Rule, Settings, Severity, Track } from '../types';
import { DEFAULT_SETTINGS } from '../types';

const g = globalThis as unknown as { __opsDb?: DatabaseSync };

export const dataDir = () => process.env.OPS_DATA_DIR || join(/*turbopackIgnore: true*/ process.cwd(), '.data');

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 4000;
  CREATE TABLE IF NOT EXISTS events(
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, ts INTEGER NOT NULL, seen INTEGER NOT NULL,
    lat REAL, lng REAL, title TEXT NOT NULL, severity INTEGER NOT NULL, mag REAL, source TEXT, url TEXT, data TEXT);
  CREATE INDEX IF NOT EXISTS events_kind_ts ON events(kind, ts);
  CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
  CREATE TABLE IF NOT EXISTS snapshots(kind TEXT NOT NULL, ts INTEGER NOT NULL, count INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY(kind, ts));
  CREATE TABLE IF NOT EXISTS metrics(name TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL, PRIMARY KEY(name, ts));
  CREATE TABLE IF NOT EXISTS rules(id INTEGER PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL, cooldown INTEGER NOT NULL, channels TEXT NOT NULL, params TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS alarms(id INTEGER PRIMARY KEY, rule_id INTEGER, key TEXT NOT NULL, ts INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, lat REAL, lng REAL, severity INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX IF NOT EXISTS alarms_key ON alarms(key, ts);
  CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS records(id INTEGER PRIMARY KEY, type TEXT NOT NULL, ts INTEGER NOT NULL, parent INTEGER, body TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS records_type ON records(type, parent);
  CREATE VIRTUAL TABLE IF NOT EXISTS news USING fts5(id UNINDEXED, ts UNINDEXED, title, body, source, url UNINDEXED, tokenize='unicode61 remove_diacritics 2');
`;

export function openDb(path: string): DatabaseSync {
  const d = new DatabaseSync(path);
  d.exec(SCHEMA);
  return d;
}

export function db(): DatabaseSync {
  if (!g.__opsDb) {
    mkdirSync(dataDir(), { recursive: true });
    g.__opsDb = openDb(join(dataDir(), 'ops.db'));
  }
  return g.__opsDb;
}
/** For tests and for restoring a backup. */
export function useDb(d: DatabaseSync | undefined) { g.__opsDb = d; }

type Row = Record<string, SQLInputValue>;
export const all = <T = Row>(sql: string, ...p: SQLInputValue[]) => db().prepare(sql).all(...p) as T[];
export const one = <T = Row>(sql: string, ...p: SQLInputValue[]) => db().prepare(sql).get(...p) as T | undefined;
export const run = (sql: string, ...p: SQLInputValue[]) => db().prepare(sql).run(...p);

export function transaction<T>(fn: () => T): T {
  db().exec('BEGIN');
  try { const r = fn(); db().exec('COMMIT'); return r; } catch (e) { db().exec('ROLLBACK'); throw e; }
}

// ── key/value ──
export function kvGet<T>(key: string, fallback: T): T {
  const r = one<{ value: string }>('SELECT value FROM kv WHERE key = ?', key);
  if (!r) return fallback;
  try { return JSON.parse(r.value) as T; } catch { return fallback; }
}
export const kvSet = (key: string, value: unknown) =>
  void run('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
export const settings = (): Settings => ({ ...DEFAULT_SETTINGS, ...kvGet<Partial<Settings>>('settings', {}) });

// ── events ──
/** Stores items and returns the ones never seen before. */
export function saveEvents(items: Item[], now = Date.now()): Item[] {
  if (!items.length) return [];
  const has = db().prepare('SELECT 1 FROM events WHERE id = ?');
  const put = db().prepare(`INSERT INTO events(id, kind, ts, seen, lat, lng, title, severity, mag, source, url, data) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, severity = excluded.severity, mag = excluded.mag, lat = excluded.lat, lng = excluded.lng, data = excluded.data`);
  const fresh: Item[] = [];
  transaction(() => {
    for (const i of items) {
      const id = `${i.kind}:${i.id}`;
      if (!has.get(id)) fresh.push(i);
      put.run(id, i.kind, Math.round(i.ts), now, i.lat, i.lng, i.title, i.severity, i.mag ?? null, i.source, i.url ?? null, i.data ? JSON.stringify(i.data) : null);
    }
  });
  return fresh;
}

interface EventRow { id: string; kind: string; ts: number; lat: number; lng: number; title: string; severity: number; mag: number | null; source: string; url: string | null; data: string | null }
const toItem = (r: EventRow): Item => ({
  id: r.id, kind: r.kind, ts: r.ts, lat: r.lat, lng: r.lng, title: r.title, severity: r.severity as Severity, source: r.source,
  ...(r.url ? { url: r.url } : {}), ...(r.mag === null ? {} : { mag: r.mag }), ...(r.data ? { data: JSON.parse(r.data) } : {}),
});
export function eventsBetween(from: number, to: number, kinds?: string[], limit = 5000): Item[] {
  const k = kinds?.length ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : '';
  return all<EventRow>(`SELECT * FROM events WHERE ts BETWEEN ? AND ?${k} ORDER BY ts DESC LIMIT ?`, from, to, ...(kinds ?? []), limit).map(toItem);
}

// ── position snapshots ──
export function saveSnapshot(kind: string, tracks: Track[], ts = Date.now()) {
  if (!tracks.length) return;
  const rows = tracks.map(t => [t.id, t.label, +t.lat.toFixed(4), +t.lng.toFixed(4), t.alt, t.speed, t.heading, t.category, t.model, t.registration, t.squawk]);
  run('INSERT OR REPLACE INTO snapshots(kind, ts, count, body) VALUES(?,?,?,?)', kind, ts, rows.length, gzipSync(JSON.stringify(rows)));
}
function unpack(kind: string, body: Uint8Array): Track[] {
  const rows = JSON.parse(gunzipSync(body).toString()) as [string, string, number, number, number | null, number | null, number | null, string, string, string, string][];
  return rows.map(r => ({ id: r[0], label: r[1], lat: r[2], lng: r[3], alt: r[4], speed: r[5], heading: r[6], category: r[7], model: r[8], registration: r[9], squawk: r[10], kind: kind === 'ships' ? 'ship' : 'aircraft' }));
}
/** The snapshot nearest `ts`, if one was taken within `slackMs` of it. */
export function snapshotAt(kind: string, ts: number, slackMs = 20 * 60_000): { ts: number; tracks: Track[] } | null {
  const r = one<{ ts: number; body: Uint8Array }>('SELECT ts, body FROM snapshots WHERE kind = ? AND ts BETWEEN ? AND ? ORDER BY ABS(ts - ?) LIMIT 1', kind, ts - slackMs, ts + slackMs, ts);
  return r ? { ts: r.ts, tracks: unpack(kind, r.body) } : null;
}
export function trackHistory(kind: string, id: string, from: number, to: number): { ts: number; track: Track }[] {
  return all<{ ts: number; body: Uint8Array }>('SELECT ts, body FROM snapshots WHERE kind = ? AND ts BETWEEN ? AND ? ORDER BY ts', kind, from, to)
    .flatMap(r => { const t = unpack(kind, r.body).find(x => x.id === id); return t ? [{ ts: r.ts, track: t }] : []; });
}

// ── rules and alarms ──
interface RuleRow { id: number; name: string; kind: string; enabled: number; cooldown: number; channels: string; params: string }
export const rules = (): Rule[] => all<RuleRow>('SELECT * FROM rules ORDER BY id').map(r => ({
  id: r.id, name: r.name, kind: r.kind as Rule['kind'], enabled: !!r.enabled, cooldownMin: r.cooldown, channels: JSON.parse(r.channels), params: JSON.parse(r.params),
}));
export function saveRule(r: Omit<Rule, 'id'> & { id?: number }): number {
  const v: SQLInputValue[] = [r.name, r.kind, r.enabled ? 1 : 0, r.cooldownMin, JSON.stringify(r.channels), JSON.stringify(r.params)];
  if (r.id) { run('UPDATE rules SET name=?, kind=?, enabled=?, cooldown=?, channels=?, params=? WHERE id=?', ...v, r.id); return r.id; }
  return Number(run('INSERT INTO rules(name, kind, enabled, cooldown, channels, params) VALUES(?,?,?,?,?,?)', ...v).lastInsertRowid);
}
interface AlarmRow { id: number; rule_id: number | null; ts: number; title: string; body: string; lat: number | null; lng: number | null; severity: number; read: number }
export const alarms = (after = 0, limit = 200): Alarm[] =>
  all<AlarmRow>('SELECT * FROM alarms WHERE id > ? ORDER BY id DESC LIMIT ?', after, limit)
    .map(a => ({ id: a.id, ruleId: a.rule_id, ts: a.ts, title: a.title, body: a.body, lat: a.lat, lng: a.lng, severity: a.severity as Severity, read: !!a.read }));

// ── free-form records: cases, watchlist, views, domains, forecasts ──
export interface Rec<T = Record<string, unknown>> { id: number; type: string; ts: number; parent: number | null; body: T }
interface RecRow { id: number; type: string; ts: number; parent: number | null; body: string }
const toRec = <T>(r: RecRow): Rec<T> => ({ ...r, body: JSON.parse(r.body) as T });
export const records = <T = Record<string, unknown>>(type: string, parent?: number): Rec<T>[] =>
  (parent === undefined ? all<RecRow>('SELECT * FROM records WHERE type = ? ORDER BY id DESC', type)
    : all<RecRow>('SELECT * FROM records WHERE type = ? AND parent = ? ORDER BY id', type, parent)).map(r => toRec<T>(r));
export const record = <T = Record<string, unknown>>(id: number): Rec<T> | undefined => { const r = one<RecRow>('SELECT * FROM records WHERE id = ?', id); return r && toRec<T>(r); };
export const addRecord = (type: string, body: unknown, parent: number | null = null): number =>
  Number(run('INSERT INTO records(type, ts, parent, body) VALUES(?,?,?,?)', type, Date.now(), parent, JSON.stringify(body)).lastInsertRowid);
export const updateRecord = (id: number, body: unknown) => void run('UPDATE records SET body = ? WHERE id = ?', JSON.stringify(body), id);
export const removeRecord = (id: number) => void run('DELETE FROM records WHERE id = ? OR parent = ?', id, id);

// ── news archive ──
export interface NewsRow { id: string; ts: number; title: string; body: string; source: string; url: string }
export function saveNews(rows: NewsRow[]): NewsRow[] {
  const has = db().prepare('SELECT 1 FROM kv WHERE key = ?');
  const mark = db().prepare("INSERT OR IGNORE INTO kv(key, value) VALUES(?, ?)");
  const put = db().prepare('INSERT INTO news(id, ts, title, body, source, url) VALUES(?,?,?,?,?,?)');
  const fresh: NewsRow[] = [];
  transaction(() => {
    for (const r of rows) {
      const key = `news:${r.id}`;
      if (has.get(key)) continue;
      mark.run(key, String(r.ts));
      put.run(r.id, r.ts, r.title, r.body, r.source, r.url);
      fresh.push(r);
    }
  });
  return fresh;
}
/** Every word is quoted, so nothing typed is read as FTS syntax. */
export const ftsQuery = (q: string) => (q.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 10).map(w => `"${w}"*`).join(' ');
export function searchNews(q: string, limit = 60): NewsRow[] {
  const match = ftsQuery(q);
  if (!match) return all<NewsRow>('SELECT * FROM news ORDER BY ts DESC LIMIT ?', limit);
  return all<NewsRow>('SELECT * FROM news WHERE news MATCH ? ORDER BY ts DESC LIMIT ?', match, limit);
}
export const recentNews = (since: number, limit = 800) => all<NewsRow>('SELECT * FROM news WHERE ts >= ? ORDER BY ts DESC LIMIT ?', since, limit);

export function prune(now = Date.now()) {
  const days = settings().retentionDays;
  const before = now - days * 86_400_000;
  run('DELETE FROM snapshots WHERE ts < ?', before);
  // Events and news are small and worth keeping longer than positions.
  const long = now - Math.max(days, 1) * 4 * 86_400_000;
  run('DELETE FROM events WHERE seen < ?', long);
  run('DELETE FROM metrics WHERE ts < ?', long);
  run('DELETE FROM alarms WHERE ts < ?', long);
  run('DELETE FROM news WHERE ts < ?', long);
  run("DELETE FROM kv WHERE key LIKE 'news:%' AND CAST(value AS INTEGER) < ?", long);
}
