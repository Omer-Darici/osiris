/** The rule engine: what just arrived, against what the reader asked to be told about. */
import type { Item, Rule, Severity, Track } from '../types';
import { distanceKm, inRing } from '../geo';
import { kvGet, kvSet, one, records, rules, run, settings, type NewsRow } from './db';
import { isQuiet, send } from './notify';

export interface Hit { key: string; title: string; body: string; lat: number | null; lng: number | null; severity: Severity }
export interface Input { items?: Item[]; tracks?: Track[]; news?: NewsRow[]; anomalies?: Hit[]; domains?: Hit[] }

export const SQUAWKS: Record<string, string> = { '7500': 'kaçırma', '7600': 'telsiz arızası', '7700': 'acil durum' };
const QUAKES = new Set(['quake', 'afad', 'kandilli']);
const fold = (s: string) => s.toLocaleLowerCase('tr').normalize('NFD').replace(/\p{M}/gu, '').replace(/ı/g, 'i');
const near = (r: Rule, lat: number, lng: number) => r.params.lat == null || r.params.lng == null || !r.params.radiusKm || distanceKm(r.params.lat, r.params.lng, lat, lng) <= r.params.radiusKm;
const fromItem = (i: Item): Hit => ({ key: `${i.kind}:${i.id}`, title: i.title, body: `${i.source} · ${new Date(i.ts).toLocaleString('tr-TR')}`, lat: i.lat, lng: i.lng, severity: i.severity });
const fromTrack = (t: Track, title: string, severity: Severity): Hit => ({ key: t.id, title, body: [t.model, t.registration, t.alt !== null ? `${Math.round(t.alt)} m` : '', t.speed !== null ? `${Math.round(t.speed)} kt` : ''].filter(Boolean).join(' · '), lat: t.lat, lng: t.lng, severity });
const wanted = (t: Track, target = 'any') => target === 'any' || (target === 'military' ? t.category === 'military' : t.kind === target);

/** What of `input` this rule is about. `inside` is who was in the zone last time; null on the first look, which only records. */
export function matchRule(r: Rule, input: Input, inside: Set<string> | null = null, watch: Set<string> = new Set()): { hits: Hit[]; inside?: Set<string> } {
  const { items = [], tracks = [], news = [] } = input;
  switch (r.kind) {
    case 'quake': return { hits: items.filter(i => QUAKES.has(i.kind) && (i.mag ?? 0) >= (r.params.minMag ?? 4) && near(r, i.lat, i.lng)).map(fromItem) };
    case 'layer': return { hits: items.filter(i => i.kind === r.params.layer && i.severity >= (r.params.minSeverity ?? 2) && near(r, i.lat, i.lng)).map(fromItem) };
    case 'squawk': return { hits: tracks.filter(t => SQUAWKS[t.squawk] && near(r, t.lat, t.lng)).map(t => fromTrack(t, `${t.label}: ${t.squawk} ${SQUAWKS[t.squawk]}`, 4)) };
    case 'watch': return { hits: tracks.filter(t => watch.has(t.id.toLowerCase())).map(t => fromTrack(t, `Takip: ${t.label} yayında`, 2)) };
    case 'zone': {
      if (!tracks.length) return { hits: [] };
      const ring = r.params.polygon;
      const now = tracks.filter(t => wanted(t, r.params.target) && (ring?.length ? inRing(t.lng, t.lat, ring) : r.params.radiusKm ? near(r, t.lat, t.lng) : false));
      const next = new Set(now.map(t => t.id));
      // Aircraft and ships arrive in separate batches; one must not empty the other's membership.
      const kinds = new Set(tracks.map(t => t.kind)); for (const id of inside ?? []) if (!kinds.has(id.startsWith('ship:') ? 'ship' : 'aircraft')) next.add(id);
      return { inside: next, hits: inside ? now.filter(t => !inside.has(t.id)).map(t => fromTrack(t, `${t.label} "${r.name}" bölgesine girdi`, 2)) : [] };
    }
    case 'keyword': { const words = (r.params.words ?? []).map(fold).filter(Boolean); return { hits: news.flatMap(n => { const t = fold(`${n.title} ${n.body}`); const w = words.find(x => t.includes(x)); return w ? [{ key: n.id, title: n.title, body: `${n.source} · ${n.url}`, lat: null, lng: null, severity: 2 as Severity }] : []; }) }; }
    case 'anomaly': return { hits: input.anomalies ?? [] };
    case 'domain': return { hits: input.domains ?? [] };
  }
}

const MAX_PER_PASS = 8;
export async function evaluate(input: Input, now = Date.now()): Promise<number> {
  const set = settings(); let raised = 0; const watch = new Set(records<{ id: string }>('watch').map(w => w.body.id.toLowerCase()));
  for (const r of rules().filter(x => x.enabled)) {
    const zoneKey = `zone:${r.id}`; const before = r.kind === 'zone' ? kvGet<string[] | null>(zoneKey, null) : null;
    const { hits, inside } = matchRule(r, input, before && new Set(before), watch);
    if (inside) kvSet(zoneKey, [...inside]);
    const due = hits.filter(h => !one('SELECT 1 FROM alarms WHERE key = ? AND ts > ?', `${r.id}:${h.key}`, now - r.cooldownMin * 60_000)).sort((a, b) => b.severity - a.severity);
    for (const [n, h] of due.entries()) {
      run('INSERT INTO alarms(rule_id, key, ts, title, body, lat, lng, severity) VALUES(?,?,?,?,?,?,?,?)', r.id, `${r.id}:${h.key}`, now, h.title, h.body, h.lat, h.lng, h.severity); raised++;
      if (!r.channels.length || n >= MAX_PER_PASS || (isQuiet(set, new Date(now)) && h.severity < set.quietBypass)) continue;
      const more = n === MAX_PER_PASS - 1 && due.length > MAX_PER_PASS ? `\n+${due.length - MAX_PER_PASS} alarm daha panelde` : '';
      void send(r.channels, { ...h, body: h.body + more, ts: now }).then(res => { const bad = res.filter(x => !x.ok); if (bad.length) kvSet('notify:error', { ts: now, bad }); });
    }
  }
  return raised;
}
