/** What the numbers say when put side by side. Each of these is a heuristic, and its text says what it rests on. */
import type { Item, Severity, Track } from '../types';
import { bearing, distanceKm } from '../geo';
import type { Hit } from './alarms';
import type { NewsRow } from './db';

export interface Fix { ts: number; track: Track }

/** Turned through a full circle and a half while staying in a small area. */
export function isLoitering(path: Fix[]): boolean {
  const p = path.filter((f, i) => !i || distanceKm(f.track.lat, f.track.lng, path[i - 1].track.lat, path[i - 1].track.lng) > 0.5);
  if (p.length < 7) return false;
  let turn = 0; let length = 0;
  for (let i = 1; i < p.length; i++) {
    length += distanceKm(p[i - 1].track.lat, p[i - 1].track.lng, p[i].track.lat, p[i].track.lng);
    if (i < 2) continue;
    const a = bearing(p[i - 2].track.lat, p[i - 2].track.lng, p[i - 1].track.lat, p[i - 1].track.lng); const b = bearing(p[i - 1].track.lat, p[i - 1].track.lng, p[i].track.lat, p[i].track.lng);
    turn += ((b - a + 540) % 360) - 180;
  }
  const lats = p.map(f => f.track.lat); const lngs = p.map(f => f.track.lng); const span = distanceKm(Math.min(...lats), Math.min(...lngs), Math.max(...lats), Math.max(...lngs));
  return Math.abs(turn) >= 540 && span < 120 && length > span * 2;
}
/** Under way well offshore of its last report's neighbours, then silent while others near it still report. */
export function darkShips(before: Track[], now: Track[]): Track[] {
  const still = new Set(now.map(t => t.id));
  return before.filter(t => !still.has(t.id) && (t.speed ?? 0) > 3 && now.filter(o => distanceKm(t.lat, t.lng, o.lat, o.lng) < 40).length >= 3);
}
/** Two slow ships side by side, away from ports, both times we looked. */
export function rendezvous(before: Track[], now: Track[], ports: { lat: number; lng: number }[]): [Track, Track][] {
  const slow = now.filter(t => (t.speed ?? 99) < 2 && ports.every(p => distanceKm(p.lat, p.lng, t.lat, t.lng) > 25)); const old = new Map(before.map(t => [t.id, t]));
  const cells = new Map<string, Track[]>(); const key = (a: number, b: number) => `${a},${b}`;
  for (const t of slow) { const k = key(Math.floor(t.lat * 50), Math.floor(t.lng * 50)); cells.set(k, [...(cells.get(k) ?? []), t]); }
  const out: [Track, Track][] = [];
  for (const a of slow) for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) for (const b of cells.get(key(Math.floor(a.lat * 50) + y, Math.floor(a.lng * 50) + x)) ?? []) {
    if (a.id >= b.id || distanceKm(a.lat, a.lng, b.lat, b.lng) > 0.5) continue;
    const pa = old.get(a.id); const pb = old.get(b.id); if (pa && pb && distanceKm(pa.lat, pa.lng, pb.lat, pb.lng) < 0.7) out.push([a, b]);
  }
  return out;
}

/** Different kinds of event, close in place and time, chained into one situation. */
export interface Situation { lat: number; lng: number; severity: Severity; kinds: string[]; items: Item[]; score: number }
export function correlate(items: Item[], km = 150, hours = 24): Situation[] {
  // Everyday readings, such as a frost forecast beside an M1 quake, are not a situation.
  const left = items.filter(i => i.severity >= 2).sort((a, b) => b.severity - a.severity || b.ts - a.ts).slice(0, 2500); const out: Situation[] = []; const used = new Set<Item>();
  for (const seed of left) {
    if (used.has(seed)) continue;
    const group = left.filter(i => !used.has(i) && Math.abs(i.ts - seed.ts) < hours * 3_600_000 && Math.abs(i.lat - seed.lat) < 3 && distanceKm(i.lat, i.lng, seed.lat, seed.lng) < km);
    // The quake feeds overlap: three reports of one quake are not three kinds of event.
    const kinds = [...new Set(group.map(i => (['afad', 'kandilli', 'quake'].includes(i.kind) ? 'quake' : i.kind)))]; if (kinds.length < 2) continue;
    group.forEach(i => used.add(i)); const severity = Math.max(...group.map(i => i.severity)) as Severity;
    out.push({ lat: seed.lat, lng: seed.lng, severity, kinds, items: group.slice(0, 12), score: kinds.length * 10 + severity * 5 + Math.min(10, group.length) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 40);
}

/** How far the newest value sits from its own history, in robust deviations. Needs a day of it first. */
export function unusual(history: number[], value: number, min = 24): number | null {
  if (history.length < min) return null;
  const s = [...history].sort((a, b) => a - b); const mid = s[s.length >> 1]; const mad = [...history.map(v => Math.abs(v - mid))].sort((a, b) => a - b)[history.length >> 1] * 1.4826;
  return (value - mid) / Math.max(mad, Math.sqrt(Math.max(mid, 1)), 1);
}
export const REGIONS: Record<string, [number, number, number, number]> = {
  'Karadeniz': [27, 40.8, 42, 47], 'Doğu Akdeniz': [26, 31, 37, 37], 'Ege': [22, 35, 28, 41], 'Türkiye': [26, 35.8, 45, 42.2], 'Kızıldeniz': [32, 12, 44, 30], 'Basra Körfezi': [47, 23, 58, 31], 'Baltık': [9, 53, 31, 66], 'Ukrayna': [22, 44, 41, 53], 'Tayvan Boğazı': [116, 21, 124, 28], 'Kore': [123, 33, 132, 43],
};
export const inBox = (t: { lat: number; lng: number }, [w, s, e, n]: [number, number, number, number]) => t.lng >= w && t.lng <= e && t.lat >= s && t.lat <= n;
export function anomalyHit(region: string, what: string, value: number, z: number): Hit | null {
  if (Math.abs(z) < 4) return null; const [w, s, e, n] = REGIONS[region];
  return { key: `anomaly:${region}:${what}`, title: `${region}: ${what} olağandışı ${z > 0 ? 'yüksek' : 'düşük'} (${Math.round(value)})`, body: `Kendi geçmişinden ${Math.abs(z).toFixed(1)} sapma`, lat: (s + n) / 2, lng: (w + e) / 2, severity: Math.abs(z) > 7 ? 3 : 2 };
}

// ── news ──
const STOP = new Set('the a an of in on to for and or is are was were as at by with from after over into that this it its has have had be been will say says said new more than who what how why amid not but his her their bir ve ile için da de bu şu o en çok daha olarak olan oldu dedi son dakika haber haberi göre kadar sonra önce gibi ne mi mı ise'.split(' '));
export const wordsOf = (s: string) => new Set((s.toLocaleLowerCase('tr').match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(w => !STOP.has(w)).map(w => w.slice(0, 6)));
export interface Story { title: string; ts: number; url: string; sources: string[]; items: NewsRow[]; trust: number; why: string }
/** A starting point per outlet, not a verdict: agencies and public broadcasters high, unverified channels low. */
const TRUST: [RegExp, number, string][] = [[/reuters|associated press|\bap\b|afp|anadolu|\baa\b/i, 80, 'haber ajansı'], [/bbc|dw|nhk|france ?24|npr|trt|pbs|guardian/i, 72, 'kurumsal yayıncı'], [/usgs|noaa|nasa|gdacs|who|afad/i, 90, 'resmî kurum'], [/telegram|war_monitor|nexta|insiderpaper|osintdefender|\bt\.me\b/i, 35, 'doğrulanmamış kanal']];
export const trustOf = (source: string): [number, string] => { const t = TRUST.find(([re]) => re.test(source)); return t ? [t[1], t[2]] : [55, 'genel yayın']; };
export function clusterNews(rows: NewsRow[]): Story[] {
  const groups: { words: Set<string>; items: NewsRow[] }[] = [];
  for (const r of rows) {
    const w = wordsOf(r.title); if (!w.size) continue;
    const hit = groups.find(g => { let same = 0; for (const x of w) if (g.words.has(x)) same++; return same >= 3 && same / Math.min(w.size, g.words.size) >= 0.5 && Math.abs(g.items[0].ts - r.ts) < 36 * 3_600_000; });
    if (hit) hit.items.push(r); else groups.push({ words: w, items: [r] });
  }
  return groups.map(({ items }) => {
    const sources = [...new Set(items.map(i => i.source))]; const [base, kind] = sources.map(trustOf).sort((a, b) => b[0] - a[0])[0]; const extra = Math.min(20, (sources.length - 1) * 7);
    return { title: items[0].title, ts: Math.max(...items.map(i => i.ts)), url: items[0].url, sources, items, trust: Math.min(98, base + extra), why: `${kind}${sources.length > 1 ? `, ${sources.length} ayrı kaynak` : ', tek kaynak'}` };
  }).sort((a, b) => b.sources.length - a.sources.length || b.ts - a.ts);
}

/** Mean squared gap between what was said and what happened: 0 is perfect, 0.25 is a coin toss. */
export const brier = (rows: { p: number; outcome: boolean }[]) => rows.length ? rows.reduce((s, r) => s + (r.p - (r.outcome ? 1 : 0)) ** 2, 0) / rows.length : null;
