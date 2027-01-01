/** Reading the reader's own map files, and writing what is on the map back out. Pure: text in, text out. */
import { validPoint } from './geo';

export interface Feature { type: 'Feature'; geometry: { type: string; coordinates: any }; properties: Record<string, any> }
export interface FC { type: 'FeatureCollection'; features: Feature[] }
const fc = (features: Feature[]): FC => ({ type: 'FeatureCollection', features });
const LIMIT = 50_000;

export function parseCsv(text: string): FC {
  const clean = text.replace(/^\uFEFF/, ''); const first = clean.slice(0, clean.indexOf('\n') + 1 || undefined); const sep = [';', '\t', ','].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows: string[][] = [[]]; let f = ''; let q = false;
  for (let i = 0; i < clean.length; i++) { const c = clean[i]; if (q) { if (c !== '"') f += c; else if (clean[i + 1] === '"') { f += c; i++; } else q = false; } else if (c === '"' && !f) q = true; else if (c === sep) { rows.at(-1)!.push(f); f = ''; } else if (c === '\n') { rows.at(-1)!.push(f.replace(/\r$/, '')); f = ''; rows.push([]); } else f += c; }
  rows.at(-1)!.push(f); const [head, ...body] = rows.filter(r => r.some(Boolean)); if (!head) throw new Error('Dosya boş');
  const h = head.map(x => x.trim()); const at = (re: RegExp) => h.findIndex(x => re.test(x)); const la = at(/^(lat|latitude|enlem|y)$/i); const ln = at(/^(lng|lon|long|longitude|boylam|x)$/i); if (la < 0 || ln < 0) throw new Error('CSV içinde lat/lng (veya enlem/boylam) sütunu yok');
  const num = (s = '') => Number(sep === ',' ? s : s.replace(',', '.'));
  return fc(body.slice(0, LIMIT).flatMap(r => { const lat = num(r[la]); const lng = num(r[ln]); return r[la]?.trim() && r[ln]?.trim() && validPoint(lat, lng) ? [{ type: 'Feature' as const, geometry: { type: 'Point', coordinates: [lng, lat] }, properties: Object.fromEntries(h.map((k, i) => [k, r[i] ?? ''])) }] : []; }));
}
const text = (e: Element, name: string) => e.getElementsByTagName(name)[0]?.textContent?.trim() ?? '';
export function parseXml(kind: 'kml' | 'gpx', source: string): FC {
  const doc = new DOMParser().parseFromString(source, 'text/xml'); if (doc.getElementsByTagName('parsererror').length) throw new Error('Dosya okunamadı'); const out: Feature[] = []; const add = (type: string, coordinates: unknown, e: Element) => out.push({ type: 'Feature', geometry: { type, coordinates }, properties: { title: text(e, 'name') || 'Adsız', açıklama: text(e, 'description').replace(/<[^>]*>/g, ' ').slice(0, 500) || text(e, 'desc') } });
  if (kind === 'gpx') { const pt = (e: Element) => [Number(e.getAttribute('lon')), Number(e.getAttribute('lat'))]; for (const w of doc.getElementsByTagName('wpt')) add('Point', pt(w), w); for (const [o, i] of [['trkseg', 'trkpt'], ['rte', 'rtept']]) for (const s of doc.getElementsByTagName(o)) { const line = [...s.getElementsByTagName(i)].map(pt); if (line.length > 1) add('LineString', line, s.parentElement ?? s); } return fc(out.slice(0, LIMIT)); }
  const coords = (e: Element) => text(e, 'coordinates').split(/\s+/).map(c => c.split(',').slice(0, 2).map(Number)).filter(c => validPoint(c[1], c[0]));
  for (const p of doc.getElementsByTagName('Placemark')) { for (const e of p.getElementsByTagName('Point')) { const c = coords(e)[0]; if (c) add('Point', c, p); } for (const e of p.getElementsByTagName('LineString')) { const c = coords(e); if (c.length > 1) add('LineString', c, p); } for (const e of p.getElementsByTagName('Polygon')) { const ring = [...e.getElementsByTagName('LinearRing')].map(coords).filter(c => c.length > 3); if (ring.length) add('Polygon', ring, p); } }
  return fc(out.slice(0, LIMIT));
}
export function parseFile(name: string, body: string): FC {
  const ext = name.toLowerCase().split('.').pop(); if (ext === 'csv' || ext === 'tsv' || ext === 'txt') return parseCsv(body); if (ext === 'kml' || ext === 'gpx') return parseXml(ext, body);
  const j = JSON.parse(body); if (j.type === 'FeatureCollection' && Array.isArray(j.features)) return fc(j.features.filter((f: any) => f?.geometry?.coordinates).slice(0, LIMIT).map((f: any) => ({ type: 'Feature', geometry: f.geometry, properties: f.properties ?? {} }))); if (j.type === 'Feature') return fc([j]); throw new Error('Desteklenen türler: GeoJSON, CSV, KML, GPX');
}

const flat = (p: Record<string, any>) => { const { data, ...rest } = p; let more = {}; try { more = typeof data === 'string' ? JSON.parse(data) : data ?? {}; } catch { /* not ours */ } return { ...rest, ...more } as Record<string, any>; };
const firstPoint = (c: any): [number, number] => (typeof c?.[0] === 'number' ? c : firstPoint(c[0]));
/** A leading =, +, - or @ would run as a formula when the file is opened in a spreadsheet. */
export const cell = (v: unknown) => { let s = v === null || v === undefined ? '' : String(v); if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export function toCsv(c: FC): string { const rows = c.features.map(f => { const [lng, lat] = firstPoint(f.geometry.coordinates); return { ...flat(f.properties), lat, lng } as Record<string, unknown>; }); const head = [...new Set(rows.flatMap(r => Object.keys(r)))]; return `\uFEFF${[head.map(cell).join(','), ...rows.map(r => head.map(h => cell(r[h])).join(','))].join('\r\n')}`; }
export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
export function toKml(c: FC): string {
  const list = (pts: number[][]) => pts.map(p => `${p[0]},${p[1]},0`).join(' '); const shape = (g: Feature['geometry']): string => { switch (g.type) { case 'Point': return `<Point><coordinates>${list([g.coordinates])}</coordinates></Point>`; case 'LineString': return `<LineString><coordinates>${list(g.coordinates)}</coordinates></LineString>`; case 'Polygon': return `<Polygon>${g.coordinates.map((r: number[][], i: number) => `<${i ? 'inner' : 'outer'}BoundaryIs><LinearRing><coordinates>${list(r)}</coordinates></LinearRing></${i ? 'inner' : 'outer'}BoundaryIs>`).join('')}</Polygon>`; case 'MultiPolygon': case 'MultiLineString': case 'MultiPoint': return `<MultiGeometry>${g.coordinates.map((x: unknown) => shape({ type: g.type.slice(5), coordinates: x })).join('')}</MultiGeometry>`; default: return ''; } };
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>${c.features.map(f => `<Placemark><name>${esc(f.properties.title ?? f.properties.name ?? '')}</name><description>${esc(Object.entries(flat(f.properties)).map(([k, v]) => `${k}: ${v}`).join('\n'))}</description>${shape(f.geometry)}</Placemark>`).join('')}</Document></kml>`;
}
