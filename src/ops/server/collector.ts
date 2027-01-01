/** The background worker: keeps layers, history, news and alarms going while no browser is open. One per process. */
import { serverPlaces } from '@/lib/places-server';
import type { Run } from '@/lib/oi/runs';
import { currentProbability } from '@/lib/oi/state';
import type { Item, Track } from '../types';
import { distanceKm } from '../geo';
import { evaluate } from './alarms';
import { anomalyHit, inBox, REGIONS, unusual } from './analytics';
import { briefDue, writeBrief } from './brief';
import { addRecord, all, eventsBetween, kvGet, kvSet, prune, recentNews, records, rules, run, saveNews, saveSnapshot, settings, snapshotAt, type NewsRow } from './db';
import { allSources, due, loadLayer } from './layers';
import { blocks, decode, getText, self, tag } from './net';
import { send } from './notify';
import { checkDomain, cvesFor, type DomainRec } from './osint';
import { firesByHour } from './sources';

const MIN = 60_000;
interface Worker { timer: ReturnType<typeof setInterval>; busy: Set<string>; last: Record<string, number>; errors: Record<string, string>; aircraft: Track[]; ships: Track[]; startedAt: number }
const g = globalThis as unknown as { __opsWorker?: Worker; __opsForecast?: (r: Run) => void };
export const worker = () => g.__opsWorker;

export function toTracks(j: any): Track[] {
  return (['commercial_flights', 'private_flights', 'private_jets', 'military_flights'] as const).flatMap(k => (j[k] ?? []).filter((f: any) => f.icao24).map((f: any): Track => ({ id: f.icao24, label: f.callsign || f.icao24, kind: 'aircraft', lat: f.lat, lng: f.lng, alt: f.grounded ? 0 : f.alt ?? null, speed: f.speed_knots ?? null, heading: f.heading ?? null, category: k.split('_')[k === 'private_jets' ? 1 : 0], model: f.model === 'Unknown' ? '' : f.model ?? '', registration: f.registration === 'N/A' ? '' : f.registration ?? '', squawk: f.squawk ?? '' })));
}
export const shipTracks = (j: any): Track[] => (j.ships ?? []).map((s: any): Track => ({ id: `ship:${s.mmsi}`, label: s.name || String(s.mmsi), kind: 'ship', lat: s.lat, lng: s.lng, alt: null, speed: s.speed ?? null, heading: s.heading ?? null, category: s.type ?? 'cargo', model: s.destination ?? '', registration: String(s.mmsi), squawk: '' }));

/** Counts per region against the same time of day in the record. */
function measure(what: string, tracks: Track[], now: number) {
  return Object.entries(REGIONS).flatMap(([region, box]) => {
    const value = tracks.filter(t => inBox(t, box)).length; const name = `${what}:${region}`;
    const past = all<{ ts: number; value: number }>('SELECT ts, value FROM metrics WHERE name = ? AND ts < ?', name, now - 6 * 3_600_000).filter(r => { const d = Math.abs(((now - r.ts) % 86_400_000)) / 3_600_000; return d < 1.5 || d > 22.5; }).map(r => r.value);
    run('INSERT OR REPLACE INTO metrics(name, ts, value) VALUES(?,?,?)', name, now, value); const z = unusual(past, value); const hit = z === null ? null : anomalyHit(region, what, value, z); return hit ? [hit] : [];
  });
}
async function positions(w: Worker, kind: 'aircraft' | 'ships') {
  const now = Date.now(); const tracks = kind === 'aircraft' ? toTracks(await self('/api/flights')) : shipTracks(await self('/api/maritime')); if (!tracks.length) return;
  w[kind] = tracks; if (now - (w.last[`snap:${kind}`] ?? 0) > 9.5 * MIN) { saveSnapshot(kind, tracks, now); w.last[`snap:${kind}`] = now; }
  await evaluate({ tracks, anomalies: measure(kind === 'aircraft' ? 'uçak sayısı' : 'gemi sayısı', tracks, now) }, now);
}

export const TR_FEEDS: [string, string][] = [['TRT Haber', 'https://www.trthaber.com/manset_articles.rss'], ['Anadolu Ajansı', 'https://www.aa.com.tr/tr/rss/default?cat=guncel'], ['NTV', 'https://www.ntv.com.tr/son-dakika.rss'], ['BBC Türkçe', 'https://feeds.bbci.co.uk/turkce/rss.xml'], ['DW Türkçe', 'https://rss.dw.com/rdf/rss-tur-all']];
export function parseFeed(xml: string, source: string, now = Date.now()): NewsRow[] {
  return [...blocks(xml, 'item'), ...blocks(xml, 'entry')].flatMap(b => {
    const url = tag(b, 'link') || decode(b.match(/<link[^>]*href="([^"]+)"/i)?.[1] ?? ''); const title = tag(b, 'title'); if (!title || !/^https?:\/\//.test(url)) return [];
    const ts = Date.parse(tag(b, 'pubDate') || tag(b, 'dc:date') || tag(b, 'published') || tag(b, 'updated')); return [{ id: url, ts: Number.isFinite(ts) ? Math.min(ts, now) : now, title, body: (tag(b, 'description') || tag(b, 'summary')).slice(0, 600), source, url }];
  });
}
async function news() {
  const got = await Promise.allSettled([self('/api/news').then((j): NewsRow[] => (j.news ?? []).map((n: any) => ({ id: String(n.link || n.id), ts: Date.parse(n.published) || Date.now(), title: n.title, body: String(n.summary || n.description || '').slice(0, 600), source: n.source_name || n.source, url: n.link }))), ...TR_FEEDS.map(([name, url]) => getText(url).then(x => parseFeed(x, name)))]);
  const first = !kvGet('news:primed', false); const fresh = saveNews(got.flatMap(r => r.status === 'fulfilled' ? r.value : [])); kvSet('news:primed', true); kvSet('news:sources', got.map((r, i) => ({ name: i ? TR_FEEDS[i - 1][0] : 'OSIRIS haber akışı', ok: r.status === 'fulfilled' && r.value.length > 0, count: r.status === 'fulfilled' ? r.value.length : 0 })));
  if (!first) await evaluate({ news: fresh });
}
async function domains() {
  for (const d of records<DomainRec>('domain')) if (Date.now() - (d.body.state?.checkedAt ?? 0) > 6 * 3_600_000) { const hits = await checkDomain(d.id); if (hits.length) await evaluate({ domains: hits }); }
  for (const s of records<{ name: string; seen?: string[] }>('software')) { const list = await cvesFor(s.body.name); const fresh = s.body.seen ? list.filter(c => !s.body.seen!.includes(c.id)) : []; if (!s.body.seen || fresh.length) run('UPDATE records SET body = ? WHERE id = ?', JSON.stringify({ ...s.body, seen: [...new Set([...(s.body.seen ?? []), ...list.map(c => c.id)])].slice(-500) }), s.id); if (fresh.length) await evaluate({ domains: fresh.slice(0, 10).map(c => ({ key: `cve:${c.id}`, title: `${s.body.name}: ${c.id}${c.exploited ? ' (aktif sömürülüyor)' : ''}`, body: c.text.slice(0, 300), lat: null, lng: null, severity: c.exploited ? 4 : (c.score ?? 0) >= 9 ? 3 : 2 })) }); }
}

async function tick(w: Worker) {
  const job = (name: string, every: number, fn: () => Promise<unknown>) => {
    if (w.busy.has(name) || Date.now() - (w.last[name] ?? 0) < every) return; w.busy.add(name); w.last[name] = Date.now();
    void fn().then(() => { delete w.errors[name]; }, e => { w.errors[name] = e instanceof Error ? e.message : String(e); }).finally(() => w.busy.delete(name));
  };
  job('aircraft', 5 * MIN, () => positions(w, 'aircraft')); job('ships', 5 * MIN, () => positions(w, 'ships')); job('news', 5 * MIN, news); job('domains', 15 * MIN, domains); job('malware', 24 * 60 * MIN, () => self('/api/malware'));
  // The day's window cuts its oldest hour short, so an hour only ever grows.
  job('fires', 60 * MIN, async () => { for (const [ts, n] of await firesByHour()) run('INSERT INTO metrics(name, ts, value) VALUES(?,?,?) ON CONFLICT(name, ts) DO UPDATE SET value = max(value, excluded.value)', 'viirs', ts, n); });
  job('prune', 60 * MIN, async () => prune());
  job('brief', 5 * MIN, async () => { const s = settings(); if (!s.briefEnabled || Date.now() - w.startedAt < 10 * MIN || !briefDue(s.briefHour)) return; const b = await writeBrief(); await send(['telegram', 'email'], { title: 'Günlük brifing', body: b.text, lat: null, lng: null, severity: 0, ts: Date.now() }); });
  const ruled = new Set(rules().filter(r => r.enabled && r.kind === 'layer').map(r => r.params.layer));
  const ready = allSources().filter(s => (s.background || ruled.has(s.id)) && due(s) && !w.busy.has(`layer:${s.id}`)).slice(0, 3);
  for (const s of ready) job(`layer:${s.id}`, 20_000, async () => { const first = kvGet(`ok:${s.id}`, null) === null; const e = await loadLayer(s.id); if (!e || e.status.error) return; const items: Item[] = s.store ? e.fresh : e.items; if (!first && items.length) await evaluate({ items }); });
}

export function startCollector() {
  if (g.__opsWorker || process.env.OPS_COLLECTOR === 'off') return;
  const w: Worker = { timer: setInterval(() => void tick(w).catch(e => console.warn('[OPS] tick:', e)), 10_000), busy: new Set(), last: {}, errors: {}, aircraft: [], ships: [], startedAt: Date.now() }; w.timer.unref?.(); g.__opsWorker = w;
  g.__opsForecast = r => { try { const p = currentProbability(r.state); if (r.state.status === 'done' && p !== null) addRecord('forecast', { question: (r.state as unknown as { question?: string }).question ?? '', p: p > 1 ? p / 100 : p, outcome: null }); } catch (e) { console.warn('[OPS] forecast:', e); } };
  console.log('[OPS] collector started');
}

/** Country pressure from what was actually recorded in the last three days; no hand-set baseline. */
export function liveRisk(now = Date.now()) {
  const towns = serverPlaces().towns; const grid = new Map<string, typeof towns>(); for (const t of towns) { const k = `${Math.floor(t.lat / 2)},${Math.floor(t.lng / 2)}`; const c = grid.get(k); if (c) c.push(t); else grid.set(k, [t]); }
  const countryOf = (lat: number, lng: number) => { let best: { d: number; t: (typeof towns)[number] } | null = null; for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) for (const t of grid.get(`${Math.floor(lat / 2) + y},${Math.floor(lng / 2) + x}`) ?? []) { const d = distanceKm(lat, lng, t.lat, t.lng); if (!best || d < best.d) best = { d, t }; } return best && best.d < 200 ? best.t : null; };
  const out = new Map<string, { code: string; country: string; events: number; news: number; parts: Record<string, number> }>(); const at = (code: string, country: string) => { const v = out.get(code) ?? { code, country, events: 0, news: 0, parts: {} }; out.set(code, v); return v; };
  for (const e of eventsBetween(now - 72 * 3_600_000, now)) { if (e.severity < 2 || e.kind === 'kandilli') continue; const c = countryOf(e.lat, e.lng); if (!c) continue; const r = at(c.countryCode, c.country); const v = 4 ** (e.severity - 1) / 2; r.events += v; r.parts[e.kind] = (r.parts[e.kind] ?? 0) + 1; }
  const names = [...new Map(towns.map(t => [t.countryCode, t.country])).entries()].map(([c, n]) => [c, n, new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')] as const);
  const grim = /\b(attack|strike|killed|dead|war|missile|explosion|clash|coup|protest|flood|quake)/i; for (const n of recentNews(now - 72 * 3_600_000)) if (grim.test(n.title)) for (const [c, name, re] of names) if (re.test(n.title)) at(c, name).news++;
  return [...out.values()].map(r => ({ ...r, score: Math.round(100 * (1 - Math.exp(-(r.events + r.news * 3) / 40))) })).sort((a, b) => b.score - a.score).slice(0, 40);
}
export const shipsAgo = (min: number) => snapshotAt('ships', Date.now() - min * MIN, 12 * MIN)?.tracks ?? [];
