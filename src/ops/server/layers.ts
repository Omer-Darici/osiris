/** Runs the sources: cache, one request at a time each, fallback, and an honest status for every one. */
import type { Item, LayerInfo, LayerState, LayerStatus } from '../types';
import { kvGet, kvSet, saveEvents } from './db';
import { pluginSources } from './plugins';
import { SOURCES, type Source } from './sources';

interface Entry { items: Item[]; at: number; status: LayerStatus; inflight?: Promise<Entry>; fresh: Item[] }
const g = globalThis as unknown as { __opsLayers?: Map<string, Entry> };
const cache = (g.__opsLayers ??= new Map());

export const allSources = (): Source[] => [...SOURCES, ...pluginSources()];
export const findSource = (id: string) => allSources().find(s => s.id === id);

const blank = (id: string): LayerStatus => ({ id, state: 'empty', count: 0, lastOk: null, lastTry: null, latencyMs: null, error: null, fallback: null });

/** Which state a finished attempt leaves a layer in. Old data behind a failure is stale, not fine. */
export function stateOf(count: number, error: string | null, hadData: boolean): LayerState {
  if (error) return hadData ? 'stale' : 'error';
  return count ? 'ok' : 'empty';
}

async function refresh(s: Source, prev: Entry | undefined): Promise<Entry> {
  const t0 = Date.now(); let items: Item[] = []; let error: string | null = null; let fallback: string | null = null;
  try { items = await s.run(); } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    if (s.fallback) try { items = await s.fallback.run(); fallback = s.fallback.name; error = null; } catch (e2) { error += ` · ${s.fallback.name}: ${e2 instanceof Error ? e2.message : e2}`; }
  }
  const now = Date.now(); const kept = error ? prev?.items ?? [] : items;
  const status: LayerStatus = {
    id: s.id, state: stateOf(items.length, error, kept.length > 0), count: kept.length, error, fallback, latencyMs: now - t0, lastTry: now,
    lastOk: error ? prev?.status.lastOk ?? kvGet<number | null>(`ok:${s.id}`, null) : now,
    ...(!error && !items.length ? { hint: s.emptyHint ?? 'Kaynak yanıt verdi, şu an kayıt yok' } : {}),
  };
  let fresh: Item[] = [];
  if (!error) { kvSet(`ok:${s.id}`, now); if (s.store) fresh = saveEvents(items, now); }
  // A failure is retried within a minute instead of holding for the whole TTL.
  const entry: Entry = { items: kept, at: error ? now - Math.max(0, s.ttlMs - 60_000) : now, status, fresh };
  cache.set(s.id, entry);
  return entry;
}

export async function loadLayer(id: string, force = false): Promise<Entry | null> {
  const s = findSource(id); if (!s) return null;
  const prev = cache.get(id);
  if (prev?.inflight) return prev.inflight;
  if (prev && !force && Date.now() - prev.at < s.ttlMs) return prev;
  const inflight = refresh(s, prev).finally(() => { const e = cache.get(id); if (e) delete e.inflight; });
  cache.set(id, { ...(prev ?? { items: [], at: 0, status: blank(id), fresh: [] }), inflight });
  return inflight;
}
export const due = (s: Source) => { const e = cache.get(s.id); return !e || (!e.inflight && Date.now() - e.at >= s.ttlMs); };
export const cached = (id: string) => cache.get(id)?.items ?? [];

export function catalog(): LayerInfo[] {
  return allSources().map(({ id, label, group, color, description, attribution, plugin }) => ({ id, label, group, color, description, attribution, plugin, status: cache.get(id)?.status ?? blank(id) }));
}

export function toGeoJson(items: Item[]) {
  return { type: 'FeatureCollection', features: items.map(i => ({
    type: 'Feature', geometry: i.geometry ?? { type: 'Point', coordinates: [i.lng, i.lat] },
    properties: { id: i.id, kind: i.kind, title: i.title, ts: i.ts, severity: i.severity, mag: i.mag ?? null, source: i.source, url: i.url ?? '', lat: i.lat, lng: i.lng, data: JSON.stringify(i.data ?? {}) },
  })) };
}
