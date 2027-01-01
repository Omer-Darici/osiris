'use client';
/** Draws the Ops Center's layers on OSIRIS's map: one source each, with its own fill, line and point styles, and one shared popup. */
import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource, Map as GlMap } from 'maplibre-gl';
import type { FC } from '../files';
import { emit, when } from './client';

export interface Overlay { id: string; color: string; data: FC; small?: boolean; labels?: boolean }
const P = 'ops-';
const parts = (id: string) => [`${P}${id}-fill`, `${P}${id}-line`, `${P}${id}-point`, `${P}${id}-label`];
const SEV = ['#8fa3ad', '#40c4ff', '#ffd740', '#ff9100', '#ff1744'];

function put(map: GlMap, o: Overlay) {
  const src = P + o.id; const old = map.getSource(src) as GeoJSONSource | undefined; if (old) { old.setData(o.data as never); return; }
  map.addSource(src, { type: 'geojson', data: o.data as never }); const [fill, line, point, label] = parts(o.id); const sev = ['coalesce', ['get', 'severity'], 0];
  map.addLayer({ id: fill, type: 'fill', source: src, filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': o.color, 'fill-opacity': 0.16 } });
  map.addLayer({ id: line, type: 'line', source: src, filter: ['!=', ['geometry-type'], 'Point'], paint: { 'line-color': o.color, 'line-width': 1.6, 'line-opacity': 0.85 } });
  map.addLayer({ id: point, type: 'circle', source: src, filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-color': o.color, 'circle-opacity': 0.8, 'circle-radius': (o.small ? ['interpolate', ['linear'], ['zoom'], 3, 1.4, 10, 3.5, 15, 6] : ['interpolate', ['linear'], ['zoom'], 2, ['+', 2.5, ['*', 1.3, sev]], 10, ['+', 5, ['*', 2.2, sev]]]) as never, 'circle-stroke-color': ['match', sev, 3, SEV[3], 4, SEV[4], 'rgba(0,0,0,0.6)'] as never, 'circle-stroke-width': ['case', ['>=', sev, 3], 2, 0.7] as never } });
  if (o.labels !== false && !o.small) map.addLayer({ id: label, type: 'symbol', source: src, minzoom: 6, filter: ['==', ['geometry-type'], 'Point'], layout: { 'text-field': ['get', 'title'], 'text-size': 11, 'text-font': ['Noto Sans Regular'], 'text-offset': [0, 1.3], 'text-max-width': 14, 'text-optional': true }, paint: { 'text-color': '#F5F0E0', 'text-halo-color': '#000', 'text-halo-width': 1.4 } });
}
function drop(map: GlMap, id: string) { for (const l of parts(id)) if (map.getLayer(l)) map.removeLayer(l); if (map.getSource(P + id)) map.removeSource(P + id); }

const el = (tag: string, cls: string, text = '') => { const e = document.createElement(tag); e.className = cls; e.textContent = text; return e; };
/** Built from text nodes only: feed text is never parsed as HTML. */
function card(p: Record<string, any>, at: [number, number]): HTMLElement {
  const box = el('div', 'ops-card'); box.append(el('div', 'ops-card-title', String(p.title ?? p.name ?? 'Kayıt'))); const meta = [p.source, p.ts > 0 ? when(p.ts) : ''].filter(Boolean).join(' · '); if (meta) box.append(el('div', 'ops-card-meta', meta));
  let facts: Record<string, unknown> = {}; try { facts = p.data ? JSON.parse(p.data) : Object.fromEntries(Object.entries(p).filter(([k]) => !['title', 'name'].includes(k)).slice(0, 12)); } catch { /* shown without them */ }
  const dl = el('dl', 'ops-card-facts'); for (const [k, v] of Object.entries(facts)) if (v !== null && v !== '') dl.append(el('dt', '', k), el('dd', '', String(v))); box.append(dl); const bar = el('div', 'ops-card-bar'); const button = (t: string, fn: () => void) => { const b = el('button', 'ops-btn', t) as HTMLButtonElement; b.onclick = fn; bar.append(b); };
  const place = { title: p.title, lat: at[1], lng: at[0], url: p.url }; button('Dosyaya ekle', () => emit('collect', place)); if (['quake', 'afad', 'kandilli'].includes(p.kind)) button('Etkilenen nüfus', () => emit('impact', { ...place, mag: p.mag, depth: parseFloat(String(facts.Derinlik ?? 10)) })); button('Uydu: önce/sonra', () => emit('satellite', place)); if (/^(?:[a-f\d]{6}|ship:\d+)$/.test(p.id ?? '') && p.track) button('Rota', () => emit('track', p.id));
  if (/^https?:\/\//.test(p.url ?? '')) { const a = el('a', 'ops-btn', 'Kaynak') as HTMLAnchorElement; a.href = p.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; bar.append(a); } box.append(bar); return box;
}

export function useOverlays(map: GlMap | null, overlays: Overlay[]) {
  const shown = useRef(new Map<string, FC>()); const owner = useRef<GlMap | null>(null);
  useEffect(() => {
    if (!map) return; if (owner.current !== map) { shown.current.clear(); owner.current = map; }
    try { const want = new Set(overlays.map(o => o.id)); for (const id of [...shown.current.keys()]) if (!want.has(id)) { drop(map, id); shown.current.delete(id); } for (const o of overlays) if (shown.current.get(o.id) !== o.data) { put(map, o); shown.current.set(o.id, o.data); } } catch (e) { console.warn('[OPS] overlay:', e); }
  }, [map, overlays]);
  useEffect(() => {
    if (!map) return; const ids = () => [...shown.current.keys()].flatMap(id => parts(id)).filter(l => !l.endsWith('-line') && map.getLayer(l)); let popup: maplibregl.Popup | null = null;
    const click = (e: maplibregl.MapMouseEvent) => { const layers = ids(); if (!layers.length) return; const hits = map.queryRenderedFeatures([[e.point.x - 4, e.point.y - 4], [e.point.x + 4, e.point.y + 4]], { layers }); const f = hits.find(h => h.geometry.type === 'Point') ?? hits[0]; if (!f) return; const at = (f.geometry.type === 'Point' ? f.geometry.coordinates : [e.lngLat.lng, e.lngLat.lat]) as [number, number]; popup?.remove(); popup = new maplibregl.Popup({ className: 'ops-popup', maxWidth: '320px', offset: 8 }).setLngLat(at).setDOMContent(card(f.properties, at)).addTo(map); };
    const move = (e: maplibregl.MapMouseEvent) => { const layers = ids(); if (layers.length && map.queryRenderedFeatures(e.point, { layers }).length) map.getCanvas().style.cursor = 'pointer'; };
    map.on('click', click); map.on('mousemove', move); return () => { map.off('click', click); map.off('mousemove', move); popup?.remove(); };
  }, [map]);
}
/** The map as a picture. Its buffer is only readable inside a render, so one is asked for. */
export const snapshot = (map: GlMap | null) => new Promise<string>(res => { if (!map) return res(''); const t = setTimeout(() => res(''), 3000); map.once('render', () => { clearTimeout(t); try { res(map.getCanvas().toDataURL('image/jpeg', 0.85)); } catch { res(''); } }); map.triggerRepaint(); });
