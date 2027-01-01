/** /api/ops/* — one small table of handlers behind one access check. */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getAllAirports } from '@/lib/airports';
import { CHANNELS, type Channel, type Rule, type RuleKind, type Settings, type Severity, type Track } from '../types';
import { bearing, distanceKm, validPoint } from '../geo';
import { denied } from './access';
import { aiProvider, translate } from './ai';
import { brier, clusterNews, correlate, darkShips, isLoitering, rendezvous } from './analytics';
import { evaluate } from './alarms';
import { writeBrief } from './brief';
import { liveRisk, shipsAgo, startCollector, worker } from './collector';
import { addRecord, alarms, all, db, eventsBetween, kvGet, kvSet, one, openDb, recentNews, record, records, removeRecord, rules, run, saveRule, searchNews, settings, snapshotAt, trackHistory, transaction, updateRecord } from './db';
import { population, satelliteScene } from './impact';
import { catalog, loadLayer, toGeoJson } from './layers';
import { channelReady, send } from './notify';
import { checkDomain, cvesFor, isDomain, kev, lookAll, relations, sanctions } from './osint';
import { pluginErrors } from './plugins';

class Bad extends Error { constructor(message: string, readonly status = 400) { super(message); } }
const need = (ok: unknown, message: string, status = 400) => { if (!ok) throw new Bad(message, status); };
const str = (v: unknown, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const n = (v: unknown, lo: number, hi: number, fallback: number) => { const x = Number(v); return v !== null && v !== '' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : fallback; };
const HOUR = 3_600_000;

interface Call { q: URLSearchParams; id: string; body: any }
type Handler = (c: Call) => unknown | Promise<unknown>;

const KINDS: RuleKind[] = ['quake', 'zone', 'squawk', 'keyword', 'watch', 'layer', 'domain', 'anomaly'];
export function cleanRule(b: any): Omit<Rule, 'id'> & { id?: number } {
  need(KINDS.includes(b?.kind), 'Bilinmeyen kural türü'); const p = b.params ?? {}; const params: Rule['params'] = {};
  if (p.lat != null && p.lng != null && p.lat !== '' && p.lng !== '') { need(validPoint(Number(p.lat), Number(p.lng)), 'Geçersiz konum'); params.lat = Number(p.lat); params.lng = Number(p.lng); params.radiusKm = n(p.radiusKm, 1, 20_000, 100); }
  if (b.kind === 'quake') params.minMag = n(p.minMag, 0, 10, 4);
  if (b.kind === 'layer') { params.layer = str(p.layer, 60); need(params.layer, 'Katman seçin'); params.minSeverity = n(p.minSeverity, 0, 4, 2); }
  if (b.kind === 'keyword') { params.words = (Array.isArray(p.words) ? p.words : []).map((w: unknown) => str(w, 60)).filter(Boolean).slice(0, 30); need(params.words!.length, 'En az bir kelime gerekli'); }
  if (b.kind === 'zone') { params.target = ['aircraft', 'military', 'ship', 'any'].includes(p.target) ? p.target : 'any'; if (Array.isArray(p.polygon)) { const ring = p.polygon.slice(0, 500).map((c: any) => [Number(c?.[0]), Number(c?.[1])] as [number, number]); need(ring.length >= 3 && ring.every(([x, y]: [number, number]) => validPoint(y, x)), 'Geçersiz bölge'); params.polygon = ring; } need(params.polygon || params.radiusKm, 'Bölge için bir alan çizin veya konum ve yarıçap verin'); }
  return { ...(Number(b.id) > 0 ? { id: Number(b.id) } : {}), name: str(b.name, 80) || b.kind, kind: b.kind, enabled: b.enabled !== false, cooldownMin: n(b.cooldownMin, 1, 10_080, 60), channels: (Array.isArray(b.channels) ? b.channels : []).filter((c: Channel) => CHANNELS.includes(c)), params };
}
const KEEP = ['case', 'watch', 'view', 'domain', 'software', 'forecast', 'entry'] as const;
const clean: Record<string, (b: any) => unknown> = {
  case: b => ({ name: str(b.name, 120) || 'Yeni dosya', note: str(b.note, 20_000) }),
  entry: b => ({ kind: ['note', 'place', 'link', 'event'].includes(b.kind) ? b.kind : 'note', text: str(b.text, 20_000), ...(validPoint(Number(b.lat), Number(b.lng)) && b.lat != null ? { lat: Number(b.lat), lng: Number(b.lng) } : {}), ...(/^https?:\/\//.test(b.url ?? '') ? { url: str(b.url, 2000) } : {}) }),
  watch: b => { const id = str(b.id, 40).toLowerCase(); need(/^(?:[a-f\d]{6}|ship:\d{6,9})$/.test(id), 'Uçak için 6 haneli ICAO kodu, gemi için ship:MMSI'); need(!records<{ id: string }>('watch').some(w => w.body.id === id), 'Zaten listede'); return { id, label: str(b.label, 60) || id, note: str(b.note, 300) }; },
  view: b => { need(validPoint(Number(b.lat), Number(b.lng)), 'Geçersiz konum'); const list = (v: unknown) => (Array.isArray(v) ? v.map(x => str(x, 60)).filter(Boolean).slice(0, 80) : []); return { name: str(b.name, 80) || 'Görünüm', lat: Number(b.lat), lng: Number(b.lng), zoom: n(b.zoom, 0, 22, 5), layers: list(b.layers), ops: list(b.ops) }; },
  domain: b => { const name = str(b.name, 253).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''); need(isDomain(name), 'Geçersiz alan adı'); return { name }; },
  software: b => { const name = str(b.name, 60); need(name.length >= 3, 'En az 3 harf'); return { name }; },
  forecast: b => { need(str(b.question), 'Soru gerekli'); return { question: str(b.question, 400), p: n(b.p, 0, 1, 0.5), outcome: null }; },
};

function found(kind: 'aircraft' | 'ships', id: string): Track | undefined { return worker()?.[kind].find(t => t.id === id); }
/** Everything known about one position in the record, as a path. */
function path(id: string, hours: number) { const kind = id.startsWith('ship:') ? 'ships' : 'aircraft'; const to = Date.now(); return trackHistory(kind, id, to - hours * HOUR, to); }

const GET: Record<string, Handler> = {
  status: () => { const w = worker(); const size = one<{ n: number }>('SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()')?.n ?? 0; return { layers: catalog(), channels: channelReady(), ai: aiProvider(), notifyError: kvGet('notify:error', null), newsSources: kvGet('news:sources', []), plugins: { errors: pluginErrors() }, collector: w ? { startedAt: w.startedAt, aircraft: w.aircraft.length, ships: w.ships.length, errors: w.errors } : null, keys: { ais: !!process.env.AIS_API_KEY, cloudflare: !!process.env.CLOUDFLARE_API_TOKEN, scanner: !!(process.env.SCANNER_URL && process.env.SCANNER_KEY), opensky: !!process.env.OPENSKY_CLIENT_ID }, db: { bytes: size, events: one<{ n: number }>('SELECT COUNT(*) n FROM events')!.n, snapshots: one<{ n: number }>('SELECT COUNT(*) n FROM snapshots')!.n, news: one<{ n: number }>('SELECT COUNT(*) n FROM news')!.n, from: one<{ t: number | null }>('SELECT MIN(ts) t FROM snapshots')!.t } }; },
  layers: () => catalog(),
  layer: async ({ id, q }) => { const e = await loadLayer(id, q.get('force') === '1'); need(e, 'Katman yok', 404); return { ...toGeoJson(e!.items), status: e!.status }; },
  settings: () => settings(),
  rules: () => rules(),
  alarms: ({ q }) => ({ alarms: alarms(n(q.get('after'), 0, 1e12, 0)), unread: one<{ n: number }>('SELECT COUNT(*) n FROM alarms WHERE read = 0')!.n }),
  records: ({ id, q }) => { need((KEEP as readonly string[]).includes(id) || id === 'brief', 'Bilinmeyen tür', 404); const list = records(id, q.get('parent') ? Number(q.get('parent')) : undefined); return id === 'brief' ? list.slice(0, 30) : list; },

  history: ({ q }) => { const ts = n(q.get('ts'), 0, Date.now(), Date.now()); const pos = (k: string) => { const s = snapshotAt(k, ts); return s && { ts: s.ts, tracks: s.tracks.map(t => [t.id, t.label, t.lat, t.lng, t.heading ?? 0, t.category]) }; }; return { ts, aircraft: pos('aircraft'), ships: pos('ships'), events: toGeoJson(eventsBetween(ts - 24 * HOUR, ts, undefined, 1500)) }; },
  times: () => all<{ ts: number }>("SELECT ts FROM snapshots WHERE kind = 'aircraft' ORDER BY ts").map(r => r.ts),
  compare: ({ q }) => { const a = Number(q.get('a')); const b = Number(q.get('b')); need(a > 0 && b > 0, 'İki tarih gerekli'); const at = (ts: number) => { const count = (k: string) => snapshotAt(k, ts)?.tracks.length ?? null; const kinds: Record<string, number> = {}; for (const r of all<{ kind: string; n: number }>('SELECT kind, COUNT(*) n FROM events WHERE ts BETWEEN ? AND ? GROUP BY kind', ts - 24 * HOUR, ts)) kinds[r.kind] = r.n; const mil = snapshotAt('aircraft', ts)?.tracks.filter(t => t.category === 'military').length ?? null; return { ts, aircraft: count('aircraft'), military: mil, ships: count('ships'), ...kinds }; }; return { a: at(a), b: at(b) }; },
  track: ({ q }) => { const id = str(q.get('id'), 40); const p = path(id, n(q.get('hours'), 1, 24 * 30, 24)); return { id, points: p.map(f => ({ ts: f.ts, lat: f.track.lat, lng: f.track.lng, alt: f.track.alt, speed: f.track.speed })), loitering: isLoitering(p), samples: p.length }; },
  trend: ({ q }) => { const kind = str(q.get('kind'), 40) || 'quake'; const days = n(q.get('days'), 1, 60, 7); if (kind === 'viirs') return all("SELECT ts, value AS count, NULL AS max FROM metrics WHERE name = 'viirs' AND ts > ? ORDER BY ts", Date.now() - days * 24 * HOUR); return all('SELECT CAST(ts / 3600000 AS INTEGER) * 3600000 AS ts, COUNT(*) AS count, MAX(mag) AS max FROM events WHERE kind = ? AND ts > ? GROUP BY 1 ORDER BY 1', kind, Date.now() - days * 24 * HOUR); },

  aircraft: ({ q }) => { const type = str(q.get('type')).toUpperCase(); const airline = str(q.get('airline')).toUpperCase(); const reg = str(q.get('reg')).toUpperCase(); const cat = str(q.get('category')); const lo = n(q.get('minAlt'), 0, 30_000, 0); const hi = n(q.get('maxAlt'), 0, 30_000, 30_000); const list = (worker()?.aircraft ?? []).filter(t => (!type || t.model.toUpperCase().startsWith(type)) && (!airline || t.label.toUpperCase().startsWith(airline)) && (!reg || t.registration.toUpperCase().startsWith(reg)) && (!cat || t.category === cat) && (t.alt ?? 0) >= lo && (t.alt ?? 0) <= hi); return { total: list.length, rows: list.slice(0, 400) }; },
  find: ({ q }) => { const s = str(q.get('q')).toLowerCase(); if (s.length < 2) return []; const w = worker(); return [...(w?.aircraft ?? []), ...(w?.ships ?? [])].filter(t => t.label.toLowerCase().includes(s) || t.registration.toLowerCase().includes(s) || t.id === s).slice(0, 25); },
  watchlist: () => records<{ id: string; label: string; note: string }>('watch').map(w => { const live = found(w.body.id.startsWith('ship:') ? 'ships' : 'aircraft', w.body.id); return { rec: w.id, ...w.body, live: live ?? null }; }),
  board: ({ q }) => {
    const code = str(q.get('airport'), 4).toUpperCase(); const a = getAllAirports().find(x => x.icao === code || x.iata === code); need(a, 'Havalimanı bulunamadı', 404); const old = new Map((snapshotAt('aircraft', Date.now() - 10 * 60_000)?.tracks ?? []).map(t => [t.id, t])); const rows: { way: 'geliş' | 'gidiş' | 'yerde'; label: string; model: string; km: number; alt: number; eta: number | null; id: string; lat: number; lng: number }[] = [];
    for (const t of worker()?.aircraft ?? []) { const km = distanceKm(a!.lat, a!.lng, t.lat, t.lng); if (km > 120) continue; const alt = t.alt ?? 0; const p = old.get(t.id); const base = { label: t.label, model: t.model, km: Math.round(km), alt: Math.round(alt), id: t.id, lat: t.lat, lng: t.lng }; if (alt < 50 && km < 6) { rows.push({ way: 'yerde', eta: null, ...base }); continue; } if (alt > 6000) continue; const turn = Math.abs(((bearing(t.lat, t.lng, a!.lat, a!.lng) - (t.heading ?? 0) + 540) % 360) - 180); const closer = p ? distanceKm(a!.lat, a!.lng, p.lat, p.lng) > km : turn < 90; const lower = p ? (p.alt ?? alt) > alt + 100 : closer; if (closer && lower) rows.push({ way: 'geliş', eta: t.speed ? Math.round((km / (t.speed * 1.852)) * 60) : null, ...base }); else if (!closer && !lower) rows.push({ way: 'gidiş', eta: null, ...base }); }
    return { airport: a, rows: rows.sort((x, y) => x.km - y.km), note: 'Konum ve irtifa değişiminden çıkarım; resmî uçuş tarifesi değil' };
  },
  sea: () => {
    const now = worker()?.ships ?? []; const before = shipsAgo(30); const ports = [{ name: 'İstanbul Boğazı', lat: 41.12, lng: 29.07 }, { name: 'Çanakkale Boğazı', lat: 40.2, lng: 26.4 }, { name: 'Ambarlı', lat: 40.96, lng: 28.68 }, { name: 'Mersin', lat: 36.79, lng: 34.64 }, { name: 'İzmir', lat: 38.44, lng: 27.15 }, { name: 'Süveyş', lat: 29.95, lng: 32.55 }, { name: 'Hürmüz', lat: 26.57, lng: 56.25 }, { name: 'Singapur', lat: 1.25, lng: 103.8 }, { name: 'Rotterdam', lat: 51.95, lng: 4.05 }, { name: 'Helsinki', lat: 60.15, lng: 24.95 }, { name: 'Tallinn', lat: 59.47, lng: 24.7 }, { name: 'St. Petersburg', lat: 59.9, lng: 29.9 }, { name: 'Gdańsk', lat: 54.45, lng: 18.75 }, { name: 'Stockholm', lat: 59.3, lng: 18.6 }];
    const density = ports.map(p => { const near = now.filter(t => distanceKm(p.lat, p.lng, t.lat, t.lng) < 30); return { ...p, ships: near.length, waiting: near.filter(t => (t.speed ?? 9) < 0.5).length }; }); return { total: now.length, density, dark: before.length ? darkShips(before, now).slice(0, 50) : [], rendezvous: before.length ? rendezvous(before, now, ports).slice(0, 50) : [], ready: before.length > 0, note: 'AIS kapsaması boşlukludur: sinyalin kesilmesi tek başına gizlenme anlamına gelmez.' };
  },
  loitering: () => { const to = Date.now(); const steps = all<{ ts: number }>("SELECT ts FROM snapshots WHERE kind = 'aircraft' AND ts > ? ORDER BY ts", to - 4 * HOUR); const paths = new Map<string, { ts: number; track: Track }[]>(); for (const { ts } of steps) for (const t of snapshotAt('aircraft', ts, 0)?.tracks ?? []) if ((t.alt ?? 0) > 150) { const p = paths.get(t.id); if (p) p.push({ ts, track: t }); else paths.set(t.id, [{ ts, track: t }]); } return { samples: steps.length, rows: [...paths.values()].filter(isLoitering).map(p => p.at(-1)!.track).slice(0, 60) }; },

  situations: ({ q }) => correlate(eventsBetween(Date.now() - n(q.get('hours'), 1, 168, 24) * HOUR, Date.now() + 24 * HOUR)),
  stories: ({ q }) => clusterNews(recentNews(Date.now() - n(q.get('hours'), 1, 168, 24) * HOUR)).slice(0, 80),
  news: ({ q }) => searchNews(str(q.get('q'), 120)),
  risk: () => liveRisk(),
  forecasts: () => { const list = records<{ question: string; p: number; outcome: boolean | null }>('forecast'); const done = list.filter(f => f.body.outcome !== null).map(f => ({ p: f.body.p, outcome: !!f.body.outcome })); return { list, brier: brier(done), resolved: done.length }; },
  population: ({ q }) => { const lat = Number(q.get('lat')); const lng = Number(q.get('lng')); need(validPoint(lat, lng), 'Geçersiz konum'); return population(lat, lng, n(q.get('mag'), 1, 10, 6), n(q.get('depth'), 0, 700, 10)); },
  satellite: async ({ q }) => { const lat = Number(q.get('lat')); const lng = Number(q.get('lng')); need(validPoint(lat, lng), 'Geçersiz konum'); const [before, after] = await Promise.all([satelliteScene(lat, lng, str(q.get('before'), 10)), satelliteScene(lat, lng, str(q.get('after'), 10))]); return { before, after, attribution: 'Copernicus Sentinel-2 · Microsoft Planetary Computer' }; },
  counts: ({ q }) => { const cam = str(q.get('camera'), 200); return cam ? all('SELECT ts, body FROM records WHERE type = ? AND json_extract(body, ?) = ? ORDER BY ts DESC LIMIT 500', 'count', '$.camera', cam).map((r: any) => ({ ts: r.ts, ...JSON.parse(r.body) })) : all("SELECT json_extract(body, '$.camera') AS camera, COUNT(*) AS looks, MAX(ts) AS last FROM records WHERE type = 'count' GROUP BY 1 ORDER BY 3 DESC LIMIT 100"); },

  kev: async ({ q }) => { const s = str(q.get('q')).toLowerCase(); return (await kev()).filter(c => !s || `${c.id} ${c.title}`.toLowerCase().includes(s)).slice(0, 100); },
  cves: ({ q }) => { const s = str(q.get('name'), 60); need(s.length >= 3, 'En az 3 harf'); return cvesFor(s); },
  sanctions: ({ q }) => sanctions(str(q.get('q'), 120)).catch(e => { throw new Bad(e.message); }),
  relations: ({ q }) => { const s = str(q.get('q'), 253); need(s.length >= 3, 'Sorgu gerekli'); return relations(s); },
  backup: () => { const file = join(tmpdir(), `osiris-ops-${randomUUID()}.db`); try { db().prepare('VACUUM INTO ?').run(file); return new NextResponse(new Uint8Array(readFileSync(file)), { headers: { 'Content-Type': 'application/vnd.sqlite3', 'Content-Disposition': `attachment; filename="osiris-ops-${new Date().toISOString().slice(0, 10)}.db"`, 'Cache-Control': 'no-store' } }); } finally { rmSync(file, { force: true }); } },
};

const TABLES = ['events', 'snapshots', 'metrics', 'rules', 'alarms', 'kv', 'records', 'news'];
/** Copies a backup's rows in, by named tables and the columns this version knows, so nothing else in the file is ever run. */
function restore(bytes: Uint8Array) {
  need(Buffer.from(bytes.slice(0, 15)).toString() === 'SQLite format 3', 'Bu bir yedek dosyası değil'); const file = join(tmpdir(), `osiris-restore-${randomUUID()}.db`); writeFileSync(file, bytes);
  try {
    const src = openDb(file); let rows = 0;
    try { transaction(() => { for (const t of TABLES) { const cols = (db().prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map(c => c.name); const list = src.prepare(`SELECT ${cols.join(',')} FROM ${t}`).all() as Record<string, any>[]; run(`DELETE FROM ${t}`); const put = db().prepare(`INSERT INTO ${t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`); for (const r of list) { put.run(...cols.map(c => r[c])); rows++; } } }); } finally { src.close(); }
    return { ok: true, rows };
  } catch (e) { throw e instanceof Bad ? e : new Bad('Yedek okunamadı; mevcut veriler değişmedi'); } finally { for (const s of ['', '-wal', '-shm']) rmSync(file + s, { force: true }); }
}

const POST: Record<string, Handler> = {
  settings: ({ body }) => { const s: Settings = settings(); const time = (v: unknown, old: string) => (v === '' || /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : old); kvSet('settings', { quietFrom: time(body.quietFrom ?? s.quietFrom, s.quietFrom), quietTo: time(body.quietTo ?? s.quietTo, s.quietTo), quietBypass: n(body.quietBypass, 0, 4, s.quietBypass), retentionDays: n(body.retentionDays, 1, 90, s.retentionDays), briefHour: n(body.briefHour, 0, 23, s.briefHour), briefEnabled: body.briefEnabled ?? s.briefEnabled }); return settings(); },
  rules: ({ body }) => ({ id: saveRule(cleanRule(body)) }),
  read: () => { run('UPDATE alarms SET read = 1 WHERE read = 0'); return { ok: true }; },
  test: async ({ body }) => { const c = (Array.isArray(body.channels) ? body.channels : []).filter((x: Channel) => CHANNELS.includes(x)); return send(c, { title: 'Deneme bildirimi', body: 'OSIRIS Operasyon Merkezi bu kanala ulaşabiliyor.', lat: null, lng: null, severity: 1 as Severity, ts: Date.now() }); },
  records: ({ id, body }) => { need(clean[id], 'Bilinmeyen tür', 404); const parent = id === 'entry' ? Number(body.parent) : null; if (parent !== null) need(record(parent)?.type === 'case', 'Dosya bulunamadı', 404); const existing = Number(body.rec) > 0 ? record(Number(body.rec)) : undefined; if (existing) { need(existing.type === id && (id === 'case' || id === 'entry' || id === 'view'), 'Değiştirilemez'); updateRecord(existing.id, clean[id](body)); return { id: existing.id }; } const rec = addRecord(id, clean[id](body), parent); if (id === 'domain') void checkDomain(rec).catch(() => {}); return { id: rec }; },
  resolve: ({ body }) => { const f = record<{ question: string; p: number }>(Number(body.id)); need(f?.type === 'forecast', 'Tahmin bulunamadı', 404); updateRecord(f!.id, { ...f!.body, outcome: body.outcome === null ? null : !!body.outcome }); return { ok: true }; },
  check: async ({ body }) => { const hits = await checkDomain(Number(body.id)); if (hits.length) await evaluate({ domains: hits }); return { hits }; },
  brief: () => writeBrief(),
  translate: async ({ body }) => { const lines = (Array.isArray(body.lines) ? body.lines : []).map((l: unknown) => str(l, 400)).slice(0, 40); need(aiProvider(), 'Çeviri için OLLAMA_MODEL veya GEMINI_API_KEY_1 gerekli', 503); return { lines: lines.length ? await translate(lines) : [] }; },
  iocs: ({ body }) => lookAll(str(body.text, 20_000)),
  counts: ({ body }) => { const c: Record<string, number> = {}; for (const [k, v] of Object.entries(body.counts ?? {}).slice(0, 20)) c[str(k, 20)] = n(v, 0, 10_000, 0); need(str(body.camera, 200), 'Kamera gerekli'); return { id: addRecord('count', { camera: str(body.camera, 200), counts: c }) }; },
};
const DELETE: Record<string, Handler> = {
  rules: ({ id }) => { run('DELETE FROM rules WHERE id = ?', Number(id)); run('DELETE FROM kv WHERE key = ?', `zone:${Number(id)}`); return { ok: true }; },
  records: ({ id }) => { const r = record(Number(id)); need(r && [...KEEP, 'brief'].includes(r.type as never), 'Kayıt yok', 404); removeRecord(r!.id); return { ok: true }; },
};

export async function handle(req: Request, path: string[]): Promise<Response> {
  const no = denied(req); if (no) return NextResponse.json({ error: no.error }, { status: no.status });
  try {
    startCollector(); const [name, id = ''] = path; const q = new URL(req.url).searchParams;
    if (req.method === 'POST' && name === 'restore') { need(Number(req.headers.get('content-length')) < 2e9, 'Dosya çok büyük', 413); return NextResponse.json(restore(new Uint8Array(await req.arrayBuffer()))); }
    const table = req.method === 'POST' ? POST : req.method === 'DELETE' ? DELETE : GET; need(Object.hasOwn(table, name), 'Bulunamadı', 404);
    let body: any = {}; if (req.method === 'POST') { const text = await req.text(); need(text.length < 1_000_000, 'İstek çok büyük', 413); try { body = JSON.parse(text || '{}') ?? {}; } catch { throw new Bad('Geçersiz JSON'); } }
    const out = await table[name]({ q, id: decodeURIComponent(id), body });
    return out instanceof Response ? out : NextResponse.json(out, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    if (e instanceof Bad) return NextResponse.json({ error: e.message }, { status: e.status });
    console.warn('[OPS]', path.join('/'), e); return NextResponse.json({ error: e instanceof Error ? e.message : 'Hata' }, { status: 502 });
  }
}
