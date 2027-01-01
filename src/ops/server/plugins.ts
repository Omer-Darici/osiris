/**
 * Plugins: a JSON file in /plugins describes a feed, and it becomes a layer.
 * They are descriptions, never code, so a shared plugin can at worst read a
 * URL. See docs/OPS-CENTER.md for the format.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { safeFetch } from '@/lib/ssrf-guard';
import { validPoint } from '../geo';
import type { Item, Severity } from '../types';
import type { Source } from './sources';

export interface PluginSpec {
  id: string; label: string; url: string; color?: string; description?: string; attribution?: string; refreshMinutes?: number;
  /** Path to the list, e.g. "data.items". Empty for a bare array or GeoJSON. */
  list?: string;
  fields: { lat?: string; lng?: string; title: string; id?: string; time?: string; severity?: string; url?: string };
}
export const pick = (o: unknown, path?: string): unknown => path ? path.split('.').reduce<any>((v, k) => (v != null && Object.hasOwn(Object(v), k) ? v[k] : undefined), o) : o;

export function checkPlugin(p: any): PluginSpec {
  if (!/^[a-z0-9_-]{2,32}$/.test(p?.id ?? '')) throw new Error('id: 2-32 küçük harf, rakam, - veya _');
  if (!/^https?:\/\//.test(p.url ?? '')) throw new Error('url http(s) olmalı');
  if (typeof p.label !== 'string' || typeof p.fields?.title !== 'string') throw new Error('label ve fields.title gerekli');
  return p;
}
export function mapPlugin(p: PluginSpec, body: unknown): Item[] {
  const geo = (body as any)?.type === 'FeatureCollection'; const rows = geo ? (body as any).features : pick(body, p.list);
  if (!Array.isArray(rows)) throw new Error('liste bulunamadı');
  return rows.slice(0, 20_000).flatMap((r, n): Item[] => {
    const pt = geo && r.geometry?.type === 'Point' ? r.geometry.coordinates : null; const f = geo ? r.properties : r;
    const lat = Number(pt ? pt[1] : pick(f, p.fields.lat)); const lng = Number(pt ? pt[0] : pick(f, p.fields.lng)); if (!validPoint(lat, lng)) return [];
    const t = pick(f, p.fields.time); const ts = p.fields.time ? (typeof t === 'number' ? (t < 1e11 ? t * 1000 : t) : Date.parse(String(t))) : NaN;
    const url = String(pick(f, p.fields.url || undefined) ?? '');
    return [{ id: String((p.fields.id && pick(f, p.fields.id)) ?? n), kind: `plugin_${p.id}`, ts: Number.isFinite(ts) ? ts : Date.now(), lat, lng, title: String(pick(f, p.fields.title) ?? p.label).slice(0, 300), severity: Math.min(4, Math.max(0, Math.round(Number((p.fields.severity && pick(f, p.fields.severity)) || 0)) || 0)) as Severity, source: p.label, ...(p.fields.url && /^https?:\/\//.test(url) ? { url } : {}) }];
  });
}

let memo: { key: string; sources: Source[]; errors: { file: string; error: string }[] } = { key: '', sources: [], errors: [] };
function load() {
  const dir = process.env.OPS_PLUGIN_DIR || join(/*turbopackIgnore: true*/ process.cwd(), 'plugins');
  let files: string[] = []; try { files = readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch { /* no plugins */ }
  const key = files.map(f => `${f}:${statSync(join(/*turbopackIgnore: true*/ dir, f)).mtimeMs}`).join('|');
  if (key === memo.key) return memo;
  const sources: Source[] = []; const errors: { file: string; error: string }[] = [];
  for (const f of files) try {
    const p = checkPlugin(JSON.parse(readFileSync(join(/*turbopackIgnore: true*/ dir, f), 'utf8')));
    sources.push({ id: `plugin_${p.id}`, label: p.label, group: 'Eklenti', color: /^#[\da-f]{6}$/i.test(p.color ?? '') ? p.color! : '#ffffff', description: p.description ?? f, attribution: p.attribution ?? new URL(p.url).hostname, plugin: true, store: true, background: true, ttlMs: Math.max(1, p.refreshMinutes ?? 15) * 60_000,
      run: async () => { const r = await safeFetch(p.url, { signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return mapPlugin(p, await r.json()); } });
  } catch (e) { errors.push({ file: f, error: e instanceof Error ? e.message : String(e) }); }
  return (memo = { key, sources, errors });
}
export const pluginSources = () => load().sources;
export const pluginErrors = () => load().errors;
