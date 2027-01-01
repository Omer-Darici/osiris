/**
 * Every feed the Ops Center adds to the map, as a small adapter: fetch, parse,
 * return items. Running them, caching, fallbacks and health live in layers.ts.
 * All of them are public and keyless, and each names who it belongs to.
 */
import { serverPlaces } from '@/lib/places-server';
import type { Item, LayerInfo, Severity } from '../types';
import { destination, distanceKm, validPoint } from '../geo';
import { blocks, get, getJson, getText, self, tag } from './net';
import { TURKEY_PROVINCES } from './turkey-provinces';

export interface Source extends Omit<LayerInfo, 'status'> {
  /** How long an answer stays fresh. */
  ttlMs: number;
  /** Polled in the background, so its history and alarms exist while nobody is looking. */
  background?: boolean;
  /** Stored as events. Model fields and static geography are not. */
  store?: boolean;
  run: () => Promise<Item[]>;
  fallback?: { name: string; run: () => Promise<Item[]> };
  /** An empty answer is good news for a warning feed, and says so. */
  emptyHint?: string;
}

const MIN = 60_000;
const num = (v: unknown) => (v === null || v === undefined || v === '' ? NaN : Number(v));
const quakeSeverity = (m: number): Severity => (m >= 7 ? 4 : m >= 6 ? 3 : m >= 4.5 ? 2 : m >= 3 ? 1 : 0);
const keep = (items: Item[]) => items.filter(i => validPoint(i.lat, i.lng));
const utc = (s: string) => Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);

// ── earthquakes ──
export function parseAfad(rows: any[]): Item[] {
  return keep(rows.map(r => ({
    id: String(r.eventID), kind: 'afad', ts: utc(r.date), lat: num(r.latitude), lng: num(r.longitude), mag: num(r.magnitude),
    title: `M${num(r.magnitude).toFixed(1)} ${r.location}`, severity: quakeSeverity(num(r.magnitude)), source: 'AFAD', url: 'https://deprem.afad.gov.tr/last-earthquakes.html',
    data: { Derinlik: `${num(r.depth).toFixed(1)} km`, Tip: r.type ?? '' },
  })));
}
async function afad() {
  const day = (t: number) => new Date(t).toISOString().slice(0, 19);
  return parseAfad(await getJson(`https://deprem.afad.gov.tr/apiv2/event/filter?start=${day(Date.now() - 48 * 3_600_000)}&end=${day(Date.now() + 3_600_000)}&minmag=1&limit=500&orderby=timedesc`));
}
export function parseKandilli(text: string): Item[] {
  const re = /^(\d{4})\.(\d\d)\.(\d\d) (\d\d:\d\d:\d\d)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+?)\s{2,}/gm;
  return keep([...text.matchAll(re)].map(m => {
    const mag = Math.max(...[m[8], m[9], m[10]].map(Number).filter(Number.isFinite));
    // Kandilli prints local time, UTC+3 all year.
    const ts = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}+03:00`);
    return { id: `${ts}-${m[5]}-${m[6]}`, kind: 'kandilli', ts, lat: +m[5], lng: +m[6], mag, title: `M${mag.toFixed(1)} ${m[11].trim()}`, severity: quakeSeverity(mag), source: 'Kandilli', url: 'http://www.koeri.boun.edu.tr/scripts/lst0.asp', data: { Derinlik: `${m[7]} km` } };
  })).filter(i => Number.isFinite(i.mag));
}
async function kandilli() {
  const res = await get('http://www.koeri.boun.edu.tr/scripts/lst0.asp');
  return parseKandilli(new TextDecoder('windows-1254').decode(await res.arrayBuffer()));
}
const fdsn = (kind: string, name: string) => (j: any): Item[] => keep((j.features ?? []).map((f: any) => {
  const p = f.properties; const mag = num(p.mag);
  return { id: String(f.id), kind, ts: typeof p.time === 'number' ? p.time : utc(p.time), lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0], mag, title: `M${mag.toFixed(1)} ${p.place ?? p.flynn_region ?? ''}`, severity: quakeSeverity(mag), source: name, ...(p.url ? { url: p.url } : {}), data: { Derinlik: `${Math.abs(num(f.geometry.coordinates[2] ?? p.depth)).toFixed(0)} km` } };
}));
const usgs = async () => fdsn('quake', 'USGS')(await getJson('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson'));
const emsc = async () => fdsn('quake', 'EMSC')(await getJson('https://www.seismicportal.eu/fdsnws/event/1/query?limit=300&format=json&minmag=2.5'));

// ── faults ──
async function faults(): Promise<Item[]> {
  const j = await getJson('https://raw.githubusercontent.com/GEMScienceTools/gem-global-active-faults/master/geojson/gem_active_faults_harmonized.geojson', { timeoutMs: 40_000 });
  return j.features.flatMap((f: any, n: number): Item[] => {
    const line = (f.geometry?.type === 'MultiLineString' ? f.geometry.coordinates[0] : f.geometry?.coordinates) as [number, number][] | undefined;
    const hit = line?.find(([x, y]) => x > 24 && x < 46 && y > 34 && y < 43);
    return hit ? [{ id: String(f.properties.catalog_id ?? n), kind: 'faults', ts: 0, lat: hit[1], lng: hit[0], title: f.properties.name || 'Diri fay', severity: 0, source: 'GEM', geometry: f.geometry, data: { Tür: f.properties.slip_type ?? '—', Katalog: f.properties.catalog_name ?? '' } }] : [];
  });
}

// ── weather and air, sampled at places (Open-Meteo) ──
interface Spot { name: string; lat: number; lng: number }
async function openMeteo(base: string, spots: Spot[], query: string): Promise<{ spot: Spot; r: any }[]> {
  const out: { spot: Spot; r: any }[] = [];
  for (let i = 0; i < spots.length; i += 100) {
    const part = spots.slice(i, i + 100);
    const j = await getJson(`${base}?latitude=${part.map(s => s.lat.toFixed(3)).join(',')}&longitude=${part.map(s => s.lng.toFixed(3)).join(',')}&${query}`);
    (Array.isArray(j) ? j : [j]).forEach((r, k) => out.push({ spot: part[k], r }));
  }
  return out;
}
let cities: Spot[] | null = null;
/** The largest towns, kept apart so a few dense regions do not take every place. */
function bigCities(limit: number): Spot[] {
  if (!cities) {
    const picked: Spot[] = [];
    for (const p of serverPlaces().towns) {
      if (picked.length >= 300) break;
      if (picked.every(q => distanceKm(p.lat, p.lng, q.lat, q.lng) > 150)) picked.push({ name: p.name, lat: p.lat, lng: p.lng });
    }
    cities = picked;
  }
  return cities.slice(0, limit);
}
export const aqiSeverity = (aqi: number): Severity => (aqi > 100 ? 4 : aqi > 80 ? 3 : aqi > 60 ? 2 : aqi > 40 ? 1 : 0);
async function air(): Promise<Item[]> {
  const spots = [...TURKEY_PROVINCES, ...bigCities(200)];
  const rows = await openMeteo('https://air-quality-api.open-meteo.com/v1/air-quality', spots, 'current=pm2_5,pm10,ozone,nitrogen_dioxide,european_aqi');
  return rows.flatMap(({ spot, r }) => {
    const c = r.current; if (c?.european_aqi == null) return [];
    return [{ id: spot.name + spot.lat, kind: 'air', ts: utc(c.time), lat: spot.lat, lng: spot.lng, mag: c.european_aqi, title: `${spot.name}: AQI ${Math.round(c.european_aqi)}`, severity: aqiSeverity(c.european_aqi), source: 'CAMS / Open-Meteo', data: { 'PM2.5': `${c.pm2_5} µg/m³`, PM10: `${c.pm10} µg/m³`, 'NO₂': `${c.nitrogen_dioxide} µg/m³`, 'O₃': `${c.ozone} µg/m³`, Not: 'Model değeri, istasyon ölçümü değil' } }];
  });
}
export function weatherRisk(d: { gust: number; rain: number; snow: number; max: number; min: number }): { severity: Severity; why: string[] } {
  const steps: [string, number, [number, number, number], string][] = [
    ['Rüzgâr hamlesi', d.gust, [60, 80, 100], 'km/sa'], ['Yağış', d.rain, [30, 60, 100], 'mm'],
    ['Kar', d.snow, [10, 25, 50], 'cm'], ['Sıcaklık', d.max, [37, 41, 45], '°C'], ['Don', -d.min, [12, 20, 28], '°C altı'],
  ];
  let severity = 0; const why: string[] = [];
  for (const [name, v, limits, unit] of steps) {
    const level = limits.filter(l => v >= l).length;
    if (level) { why.push(`${name} ${Math.round(v)} ${unit}`); severity = Math.max(severity, level + 1); }
  }
  return { severity: severity as Severity, why };
}
async function trWeather(): Promise<Item[]> {
  const rows = await openMeteo('https://api.open-meteo.com/v1/forecast', TURKEY_PROVINCES, 'daily=wind_gusts_10m_max,precipitation_sum,snowfall_sum,temperature_2m_max,temperature_2m_min&forecast_days=2&timezone=Europe%2FIstanbul');
  return rows.flatMap(({ spot, r }) => [0, 1].flatMap((d): Item[] => {
    const day = r.daily; const { severity, why } = weatherRisk({ gust: day.wind_gusts_10m_max[d], rain: day.precipitation_sum[d], snow: day.snowfall_sum[d], max: day.temperature_2m_max[d], min: day.temperature_2m_min[d] });
    return why.length ? [{ id: `${spot.name}-${day.time[d]}`, kind: 'tr_weather', ts: Date.parse(`${day.time[d]}T00:00:00+03:00`), lat: spot.lat, lng: spot.lng, title: `${spot.name} ${d ? 'yarın' : 'bugün'}: ${why.join(', ')}`, severity, source: 'Open-Meteo', data: { Not: 'Tahmine dayalı eşik uyarısı, resmî MGM uyarısı değil' } }] : [];
  }));
}
const RIVERS: Spot[] = [
  ['Meriç (Edirne)', 41.66, 26.55], ['Sakarya (Adapazarı)', 40.75, 30.38], ['Kızılırmak (Bafra)', 41.57, 35.9], ['Yeşilırmak (Çarşamba)', 41.2, 36.73], ['Seyhan (Adana)', 37.0, 35.33], ['Ceyhan (Ceyhan)', 37.03, 35.82], ['Fırat (Birecik)', 37.03, 37.98], ['Dicle (Diyarbakır)', 37.9, 40.24], ['Gediz (Manisa)', 38.63, 27.44], ['Büyük Menderes (Aydın)', 37.83, 27.84], ['Çoruh (Artvin)', 41.18, 41.82],
  ['Danube (Budapest)', 47.5, 19.05], ['Rhine (Cologne)', 50.94, 6.97], ['Po (Piacenza)', 45.06, 9.7], ['Seine (Paris)', 48.85, 2.35], ['Elbe (Dresden)', 51.05, 13.74], ['Vistula (Warsaw)', 52.24, 21.03], ['Dnipro (Kyiv)', 50.45, 30.57], ['Nile (Khartoum)', 15.62, 32.53], ['Niger (Niamey)', 13.5, 2.1], ['Ganges (Patna)', 25.63, 85.15], ['Brahmaputra (Guwahati)', 26.19, 91.74], ['Indus (Sukkur)', 27.69, 68.87], ['Mekong (Phnom Penh)', 11.57, 104.94], ['Yangtze (Wuhan)', 30.58, 114.29], ['Mississippi (St. Louis)', 38.63, -90.18], ['Amazon (Óbidos)', -1.92, -55.52], ['Paraná (Rosario)', -32.94, -60.63],
].map(([name, lat, lng]) => ({ name, lat, lng }) as Spot);
async function rivers(): Promise<Item[]> {
  const rows = await openMeteo('https://flood-api.open-meteo.com/v1/flood', RIVERS, 'daily=river_discharge,river_discharge_mean,river_discharge_max&forecast_days=7');
  return rows.flatMap(({ spot, r }) => {
    const d = r.daily; const peak = Math.max(...d.river_discharge.map(num).filter(Number.isFinite)); const mean = num(d.river_discharge_mean[0]);
    if (!Number.isFinite(peak) || !(mean > 0)) return [];
    const ratio = peak / mean; const severity: Severity = ratio > 5 ? 4 : ratio > 3 ? 3 : ratio > 2 ? 2 : ratio > 1.4 ? 1 : 0;
    return [{ id: spot.name, kind: 'rivers', ts: Date.now(), lat: spot.lat, lng: spot.lng, mag: +ratio.toFixed(2), title: `${spot.name}: olağanın ${ratio.toFixed(1)} katı`, severity, source: 'GloFAS / Open-Meteo', data: { 'Bugünkü debi': `${Math.round(num(d.river_discharge[0]))} m³/s`, '7 günlük tepe': `${Math.round(peak)} m³/s`, Ortalama: `${Math.round(mean)} m³/s`, Not: 'Model tahmini' } }];
  });
}

// ── fires ──
export function parseFirms(csv: string, limit = 12_000): Item[] {
  const [head, ...lines] = csv.trim().split('\n'); const col = Object.fromEntries(head.trim().split(',').map((h, i) => [h, i]));
  const rows = lines.map(l => l.split(',')).filter(c => c[col.confidence] !== 'low' && c[col.confidence] !== 'l').sort((a, b) => +b[col.frp] - +a[col.frp]).slice(0, limit);
  return keep(rows.map(c => {
    const time = c[col.acq_time].padStart(4, '0'); const frp = +c[col.frp];
    return { id: `${c[col.latitude]},${c[col.longitude]},${c[col.acq_date]}${time}`, kind: 'viirs', ts: Date.parse(`${c[col.acq_date]}T${time.slice(0, 2)}:${time.slice(2)}:00Z`), lat: +c[col.latitude], lng: +c[col.longitude], mag: frp, title: `Isı noktası ${frp} MW`, severity: (frp > 200 ? 3 : frp > 50 ? 2 : frp > 10 ? 1 : 0) as Severity, source: 'NASA FIRMS VIIRS' };
  }));
}
const firmsCsv = () => getText('https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/csv/J1_VIIRS_C2_Global_24h.csv', { timeoutMs: 40_000 });
const viirs = async () => parseFirms(await firmsCsv());
/** Hot spots per hour of the last day, every one counted, for the trend chart. */
export async function firesByHour(): Promise<Map<number, number>> { const out = new Map<number, number>(); for (const i of parseFirms(await firmsCsv(), Infinity)) { const h = Math.floor(i.ts / 3_600_000) * 3_600_000; out.set(h, (out.get(h) ?? 0) + 1); } return out; }
/** Where the wind would push the strongest fires in six hours: a rule of thumb, drawn as a cone. */
async function fireSpread(): Promise<Item[]> {
  const picked: Item[] = [];
  for (const f of await viirs()) { if (picked.length >= 60) break; if (picked.every(p => distanceKm(p.lat, p.lng, f.lat, f.lng) > 40)) picked.push(f); }
  const rows = await openMeteo('https://api.open-meteo.com/v1/forecast', picked.map(p => ({ name: p.id, lat: p.lat, lng: p.lng })), 'current=wind_speed_10m,wind_direction_10m,relative_humidity_2m');
  return rows.map(({ r }, i) => {
    const f = picked[i]; const wind = num(r.current.wind_speed_10m); const rh = num(r.current.relative_humidity_2m); const to = (num(r.current.wind_direction_10m) + 180) % 360;
    // About 3% of wind speed on flat grass and shrub, slowed by humid air.
    const km = Math.max(0.3, wind * 0.03 * 6 * Math.max(0.2, 1 - rh / 120)); const half = Math.max(12, 45 - wind * 0.6);
    const arc = Array.from({ length: 9 }, (_, k) => destination(f.lat, f.lng, to - half + (half * 2 * k) / 8, km));
    return { ...f, kind: 'fire_spread', title: `Olası yayılma: ${km.toFixed(1)} km / 6 sa`, source: 'FIRMS + Open-Meteo', data: { Rüzgâr: `${wind} km/sa → ${Math.round(to)}°`, Nem: `%${rh}`, Güç: `${f.mag} MW`, Not: 'Kaba tahmin: arazi, yakıt ve söndürme hesaba katılmaz' }, geometry: { type: 'Polygon', coordinates: [[[f.lng, f.lat], ...arc, [f.lng, f.lat]]] } };
  });
}

// ── official warnings ──
export function parseTsunami(xml: string): Item[] {
  return keep(blocks(xml, 'entry').map(e => {
    const body = tag(e, 'summary'); const category = body.match(/Category:\s*(\w+)/i)?.[1].toLowerCase() ?? '';
    const level = category === 'warning' ? 4 : category === 'watch' || category === 'advisory' ? 3 : 1;
    return { id: tag(e, 'id') || tag(e, 'title') + tag(e, 'updated'), kind: 'tsunami', ts: utc(tag(e, 'updated')), lat: num(tag(e, 'geo:lat')), lng: num(tag(e, 'geo:long')), title: `Tsunami bülteni: ${tag(e, 'title')}`, severity: level as Severity, source: 'NOAA tsunami.gov', url: 'https://www.tsunami.gov/', data: { Özet: body.slice(0, 280) } };
  }));
}
const tsunami = async () => (await Promise.all(['PAAQ', 'PHEB'].map(c => getText(`https://www.tsunami.gov/events/xml/${c}Atom.xml`)))).flatMap(parseTsunami);
async function cyclones(): Promise<Item[]> {
  const j = await getJson('https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=TC&alertlevel=Green;Orange;Red');
  const live = (j.features ?? []).filter((f: any) => utc(f.properties.todate) > Date.now() - 36 * 3_600_000).slice(0, 12);
  return (await Promise.all(live.map(async (f: any): Promise<Item[]> => {
    const p = f.properties; const base = { ts: utc(p.todate), source: 'GDACS', severity: (p.alertlevel === 'Red' ? 4 : p.alertlevel === 'Orange' ? 3 : 2) as Severity, kind: 'cyclones', url: p.url?.report };
    const [lng, lat] = f.geometry.coordinates; const at = { lat, lng };
    const eye: Item = { ...base, ...at, id: String(p.eventid), title: p.name, data: { Şiddet: p.severitydata?.severitytext ?? '—' } };
    const shape = await getJson(`https://www.gdacs.org/gdacsapi/api/polygons/getgeometry?eventtype=TC&eventid=${Number(p.eventid)}&episodeid=${Number(p.episodeid)}`).catch(() => null);
    return [eye, ...(shape?.features ?? []).flatMap((s: any, n: number) => s.geometry?.type === 'LineString' || /^Poly_(Green|Orange|Red)$/.test(s.properties.Class) && /km\/h/.test(s.properties.polygonlabel) ? [{ ...base, ...at, id: `${p.eventid}-${n}`, title: `${p.name} ${s.properties.polygonlabel ?? ''}`, geometry: s.geometry }] : [])];
  }))).flat();
}
export function parseSigmet(rows: any[], ash: boolean): Item[] {
  return keep(rows.filter(r => (r.hazard === 'VA') === ash && r.coords?.length > 2 && !Array.isArray(r.coords[0])).map(r => ({
    id: `${r.icaoId}-${r.seriesId}-${r.validTimeFrom}-${r.hazard}`, kind: ash ? 'ash' : 'sigmet', ts: r.validTimeFrom * 1000, lat: num(r.coords[0].lat), lng: num(r.coords[0].lon),
    title: ash ? `Volkan külü: ${r.qualifier || r.firName}` : `SIGMET ${r.hazard} ${r.qualifier ?? ''}: ${r.firName}`, severity: (ash ? 3 : 2) as Severity, source: 'NOAA Aviation Weather',
    data: { Tavan: r.top ? `${r.top} ft` : '—', Metin: String(r.rawSigmet ?? '').slice(0, 400) },
    geometry: { type: 'Polygon', coordinates: [r.coords.map((c: any) => [num(c.lon), num(c.lat)])] },
  })));
}
const sigmets = (ash: boolean) => async () => parseSigmet(await getJson('https://aviationweather.gov/api/data/isigmet?format=json'), ash);
async function tfr(): Promise<Item[]> {
  const j = await getJson('https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=TFR:V_TFR_LOC&maxFeatures=300&outputFormat=application/json&srsname=EPSG:4326');
  return keep(j.features.map((f: any) => {
    const ring = f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates[0][0] : f.geometry.coordinates[0];
    return { id: f.properties.NOTAM_KEY, kind: 'tfr', ts: Date.now(), lat: ring[0][1], lng: ring[0][0], title: f.properties.TITLE, severity: 1, source: 'FAA', url: 'https://tfr.faa.gov/', data: { NOTAM: f.properties.NOTAM_KEY, Gerekçe: f.properties.LEGAL }, geometry: f.geometry };
  }));
}
async function radiation(): Promise<Item[]> {
  const j = await getJson('https://www.imis.bfs.de/ogc/opendata/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=opendata:odlinfo_odl_1h_latest&outputFormat=application/json', { timeoutMs: 30_000 });
  return keep(j.features.filter((f: any) => f.properties.value != null).map((f: any) => {
    const v = f.properties.value; return { id: f.properties.id, kind: 'radiation', ts: utc(f.properties.end_measure), lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0], mag: v, title: `${f.properties.name}: ${v} µSv/sa`, severity: (v > 1 ? 4 : v > 0.3 ? 2 : 0) as Severity, source: 'BfS (Almanya)' };
  }));
}

// ── Istanbul and Izmir ──
export function parseIett(xml: string, now = Date.now()): Item[] {
  const body = xml.match(/<GetFiloAracKonum_jsonResult>([\s\S]*?)<\/GetFiloAracKonum_jsonResult>/)?.[1]; if (!body) throw new Error('İETT yanıtı değişmiş');
  const local = new Date(now + 3 * 3_600_000).toISOString().slice(0, 10);
  return keep((JSON.parse(body) as any[]).flatMap(b => {
    let ts = Date.parse(`${local}T${b.Saat}+03:00`); if (ts > now + 600_000) ts -= 86_400_000;
    // A bus that last reported long ago is parked with its unit off.
    return now - ts < 15 * MIN ? [{ id: b.KapiNo, kind: 'iett', ts, lat: num(b.Enlem), lng: num(b.Boylam), title: `Otobüs ${b.KapiNo}`, severity: 0 as Severity, source: 'İBB / İETT', data: { İşletmeci: b.Operator, Hız: `${b.Hiz} km/sa`, Saat: b.Saat } }] : [];
  }));
}
async function iett() {
  const ns = 'http://tempuri.org/';
  return parseIett(await getText('https://api.ibb.gov.tr/iett/FiloDurum/SeferGerceklesme.asmx', { method: 'POST', timeoutMs: 25_000, headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"${ns}GetFiloAracKonum_json"` }, body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><GetFiloAracKonum_json xmlns="${ns}"/></soap:Body></soap:Envelope>` }));
}
async function traffic(): Promise<Item[]> {
  const t = await getJson('https://api.ibb.gov.tr/tkmservices/api/TrafficData/v1/TrafficIndex_Sc1_Cont'); const at = (id: string, name: string, v: number, lat: number, lng: number): Item => ({ id, kind: 'ist_traffic', ts: Date.now(), lat, lng, mag: v, title: `${name} trafik: %${v}`, severity: (v > 75 ? 3 : v > 55 ? 2 : v > 35 ? 1 : 0) as Severity, source: 'İBB Trafik' });
  return [at('ist', 'İstanbul', t.TI, 41.02, 28.995), at('anadolu', 'Anadolu Yakası', t.TI_An, 40.985, 29.1), at('avrupa', 'Avrupa Yakası', t.TI_Av, 41.04, 28.88)].filter(i => Number.isFinite(i.mag));
}
const DAMS: Record<string, [number, number]> = { tahtalı: [38.11, 27.04], balçova: [38.37, 27.04], ürkmez: [38.1, 26.95], güzelhisar: [38.77, 27.08], gördes: [38.84, 28.2], 'alaçatı': [38.26, 26.39] };
async function dams(): Promise<Item[]> {
  const j = await getJson('https://acikveriwapi.izmir.bel.tr/AcikVeriIzsuApi/DamWaterStatus');
  return j.data.flatMap((d: any): Item[] => {
    const name: string = d.damWellFacility.name; const at = Object.entries(DAMS).find(([k]) => name.toLocaleLowerCase('tr').includes(k))?.[1]; const v = num(d.occupancyRate);
    return at ? [{ id: name, kind: 'dams', ts: Date.parse(d.date), lat: at[0], lng: at[1], mag: v, title: `${name}: %${v}`, severity: v < 10 ? 3 : v < 25 ? 2 : v < 40 ? 1 : 0, source: 'İZSU', data: { 'Su hacmi': `${(d.waterStatus / 1e6).toFixed(1)} milyon m³`, Kot: `${d.waterLevel} m` } }] : [];
  });
}

// ── METAR ──
const STATIONS = 'LTFM,LTFJ,LTBA,LTAC,LTAI,LTBJ,LTBS,LTFE,LTCG,LTAF,LTAJ,LTCC,LTAN,LTAU,EGLL,LFPG,EDDF,EHAM,LEMD,LIRF,LGAV,LOWW,EPWA,UUEE,UKBB,LLBG,OJAI,OLBA,OIIE,OTHH,OMDB,OEJN,HECA,KJFK,KLAX,KORD,KATL,RJTT,ZBAA,VHHH,WSSS,VIDP,YSSY,SBGR,FAOR,RKSI';
async function metar(): Promise<Item[]> {
  const rows = await getJson(`https://aviationweather.gov/api/data/metar?ids=${STATIONS}&format=json&taf=true`, { timeoutMs: 30_000 });
  const level: Record<string, Severity> = { VFR: 0, MVFR: 1, IFR: 2, LIFR: 3 };
  return keep(rows.map((m: any) => ({ id: m.icaoId, kind: 'metar', ts: m.obsTime * 1000, lat: m.lat, lng: m.lon, title: `${m.icaoId} ${m.fltCat ?? ''} ${m.temp ?? '—'}°C ${m.wspd ?? 0} kt`, severity: level[m.fltCat] ?? 0, source: 'NOAA Aviation Weather', data: { Meydan: m.name, METAR: m.rawOb, TAF: m.rawTaf ?? '—' } })));
}

/** Aircraft reporting poor position accuracy where interference is common, gathered into one-degree cells. */
export function jammingCells(aircraft: { lat?: number; lon?: number; nac_p?: number; alt_baro?: number | string; hex: string }[]): Item[] {
  const cells = new Map<string, { bad: Set<string>; all: Set<string>; lat: number; lng: number }>();
  for (const a of aircraft) {
    if (typeof a.lat !== 'number' || typeof a.lon !== 'number' || typeof a.nac_p !== 'number' || !(Number(a.alt_baro) > 5000)) continue;
    const lat = Math.floor(a.lat) + 0.5; const lng = Math.floor(a.lon) + 0.5; const key = `${lat},${lng}`;
    const c = cells.get(key) ?? { bad: new Set(), all: new Set(), lat, lng }; cells.set(key, c);
    c.all.add(a.hex); if (a.nac_p < 7) c.bad.add(a.hex);
  }
  return [...cells].flatMap(([key, c]): Item[] => {
    const share = c.bad.size / c.all.size; if (c.bad.size < 2 || share < 0.1) return [];
    const { lat, lng } = c; const h = 0.5;
    return [{ id: key, kind: 'jamming', ts: Date.now(), lat, lng, mag: Math.round(share * 100), title: `Olası GPS karıştırma: uçakların %${Math.round(share * 100)}'i`, severity: share > 0.5 ? 3 : 2, source: 'adsb.lol', data: { Etkilenen: `${c.bad.size} / ${c.all.size} uçak`, Not: 'Düşük konum doğruluğundan çıkarım' }, geometry: { type: 'Polygon', coordinates: [[[lng - h, lat - h], [lng + h, lat - h], [lng + h, lat + h], [lng - h, lat + h], [lng - h, lat - h]]] } }];
  });
}
const JAM_SPOTS = [[35, 34], [33, 44], [42, 35], [44.5, 31], [55.5, 21], [59.5, 27], [53, 18], [26, 53], [50, 40], [40, 29]];
async function jamming(): Promise<Item[]> {
  const found = new Map<string, any>(); let ok = 0;
  for (const [lat, lng] of JAM_SPOTS) {
    try { for (const a of (await getJson(`https://api.adsb.lol/v2/point/${lat}/${lng}/250`)).ac ?? []) found.set(a.hex, a); ok++; } catch { /* the other spots still count */ }
    await new Promise(r => setTimeout(r, 400));
  }
  if (!ok) throw new Error('adsb.lol yanıt vermedi');
  return jammingCells([...found.values()]);
}

// ── what OSIRIS already reads, kept for history and alarms ──
async function incidents(): Promise<Item[]> {
  const j = await self('/api/gdelt');
  return keep((j.events ?? []).map((e: any) => ({ id: String(e.url || e.name), kind: 'incident', ts: Date.parse(e.from) || Date.now(), lat: num(e.lat), lng: num(e.lng), title: String(e.name ?? 'Olay').slice(0, 240), severity: (e.alert === 'Red' ? 4 : e.alert === 'Orange' ? 3 : 1) as Severity, source: 'GDACS', url: e.url, data: { Tür: e.type ?? '', Ülke: e.country ?? '', Şiddet: e.severity ?? '' } })));
}
const LEVELS: Record<string, Severity> = { low: 1, moderate: 1, medium: 2, high: 2, severe: 3, critical: 4, extreme: 4 };
async function severe(): Promise<Item[]> {
  const j = await self('/api/weather');
  return keep((j.events ?? []).map((e: any) => ({ id: String(e.id), kind: 'severe', ts: Date.parse(e.date) || Date.now(), lat: num(e.lat), lng: num(e.lng), title: String(e.title), severity: LEVELS[String(e.severity).toLowerCase()] ?? 1, source: String(e.provider ?? 'EONET'), ...(/^https?:/.test(e.source ?? '') ? { url: e.source } : {}) })));
}
/** Where each Turkish headline points, by the province it names. */
export function locateProvince(text: string): Spot | null {
  const t = ` ${text.toLocaleLowerCase('tr')} `;
  return TURKEY_PROVINCES.find(p => new RegExp(`[^\\p{L}]${p.name.toLocaleLowerCase('tr')}(?:['’]\\p{L}+)?[^\\p{L}]`, 'u').test(t)) ?? null;
}

const S = (s: Source) => s;
export const SOURCES: Source[] = [
  S({ id: 'quake', label: 'Depremler (USGS, yedek EMSC)', group: 'Afet', color: '#ff5252', description: 'M2.5+ · son 24 saat', attribution: 'USGS · EMSC', ttlMs: 2 * MIN, background: true, store: true, run: usgs, fallback: { name: 'EMSC', run: emsc } }),
  S({ id: 'tsunami', label: 'Tsunami uyarıları', group: 'Afet', color: '#40c4ff', description: 'NOAA uyarı merkezleri', attribution: 'NOAA', ttlMs: 5 * MIN, background: true, store: true, run: tsunami, emptyHint: 'Yürürlükte bülten yok' }),
  S({ id: 'cyclones', label: 'Kasırga rotaları', group: 'Afet', color: '#b388ff', description: 'Merkez, rota ve rüzgâr alanları', attribution: 'GDACS', ttlMs: 30 * MIN, background: true, store: true, run: cyclones, emptyHint: 'Şu an aktif tropik siklon yok' }),
  S({ id: 'viirs', label: 'Yangınlar (VIIRS 375 m)', group: 'Afet', color: '#ff9100', description: 'NOAA-20 · son 24 saat', attribution: 'NASA FIRMS', ttlMs: 30 * MIN, run: viirs }),
  S({ id: 'fire_spread', label: 'Yangın yayılma tahmini', group: 'Afet', color: '#ff6d00', description: 'En güçlü 60 yangın · rüzgâra göre 6 saat', attribution: 'NASA FIRMS · Open-Meteo', ttlMs: 60 * MIN, run: fireSpread }),
  S({ id: 'rivers', label: 'Nehir debisi ve sel riski', group: 'Afet', color: '#2979ff', description: 'GloFAS · 7 gün', attribution: 'Copernicus GloFAS · Open-Meteo', ttlMs: 180 * MIN, background: true, run: rivers }),
  S({ id: 'ash', label: 'Volkan külü', group: 'Afet', color: '#bcaaa4', description: 'Uluslararası SIGMET', attribution: 'NOAA AWC', ttlMs: 15 * MIN, background: true, store: true, run: sigmets(true), emptyHint: 'Yürürlükte kül uyarısı yok' }),
  S({ id: 'air', label: 'Hava kalitesi', group: 'Çevre', color: '#69f0ae', description: '81 il ve 200 büyük şehir', attribution: 'CAMS · Open-Meteo', ttlMs: 60 * MIN, background: true, run: air }),
  S({ id: 'radiation', label: 'Radyasyon (Almanya ağı)', group: 'Çevre', color: '#eeff41', description: 'Saatlik gama ölçümü', attribution: 'BfS', ttlMs: 60 * MIN, run: radiation }),
  S({ id: 'afad', label: 'AFAD depremleri', group: 'Türkiye', color: '#ff1744', description: 'M1+ · son 48 saat', attribution: 'AFAD', ttlMs: 2 * MIN, background: true, store: true, run: afad }),
  S({ id: 'kandilli', label: 'Kandilli depremleri', group: 'Türkiye', color: '#f50057', description: 'Son 500 deprem', attribution: 'KRDAE', ttlMs: 2 * MIN, background: true, store: true, run: kandilli }),
  S({ id: 'faults', label: 'Diri faylar', group: 'Türkiye', color: '#ffab40', description: 'Türkiye ve çevresi', attribution: 'GEM Global Active Faults, CC BY-SA 4.0', ttlMs: 7 * 24 * 60 * MIN, run: faults }),
  S({ id: 'tr_weather', label: 'İl bazında hava riski', group: 'Türkiye', color: '#ffd740', description: 'Tahmin eşikleri · resmî uyarı değil', attribution: 'Open-Meteo', ttlMs: 60 * MIN, background: true, store: true, run: trWeather, emptyHint: 'Hiçbir il eşiği aşmıyor' }),
  S({ id: 'ist_traffic', label: 'İstanbul trafik yoğunluğu', group: 'Türkiye', color: '#ffea00', description: 'Şehir ve yaka endeksi', attribution: 'İBB', ttlMs: 5 * MIN, background: true, run: traffic }),
  S({ id: 'iett', label: 'İstanbul otobüsleri', group: 'Türkiye', color: '#00e5ff', description: 'İETT filosu · canlı konum', attribution: 'İBB Açık Veri', ttlMs: MIN, run: iett }),
  S({ id: 'dams', label: 'İzmir baraj dolulukları', group: 'Türkiye', color: '#448aff', description: 'Günlük', attribution: 'İZSU Açık Veri', ttlMs: 360 * MIN, background: true, run: dams }),
  S({ id: 'metar', label: 'METAR / TAF', group: 'Havacılık', color: '#80d8ff', description: '46 havalimanı', attribution: 'NOAA AWC', ttlMs: 20 * MIN, run: metar }),
  S({ id: 'sigmet', label: 'SIGMET (tehlikeli hava)', group: 'Havacılık', color: '#ff80ab', description: 'Dünya geneli', attribution: 'NOAA AWC', ttlMs: 15 * MIN, run: sigmets(false) }),
  S({ id: 'tfr', label: 'Hava sahası kısıtları (ABD)', group: 'Havacılık', color: '#ff8a80', description: 'FAA TFR NOTAM’ları', attribution: 'FAA', ttlMs: 30 * MIN, run: tfr }),
  S({ id: 'jamming', label: 'GPS karıştırma', group: 'Havacılık', color: '#ea80fc', description: '10 sıcak bölge · konum doğruluğu', attribution: 'adsb.lol (ODbL)', ttlMs: 20 * MIN, background: true, store: true, run: jamming, emptyHint: 'Eşiği aşan bölge yok' }),
  S({ id: 'incident', label: 'Küresel olaylar', group: 'Afet', color: '#ff7043', description: 'GDACS', attribution: 'GDACS', ttlMs: 10 * MIN, background: true, store: true, run: incidents }),
  S({ id: 'severe', label: 'Şiddetli hava olayları', group: 'Afet', color: '#e040fb', description: 'EONET · NWS', attribution: 'NASA · NOAA', ttlMs: 10 * MIN, background: true, store: true, run: severe }),
];
