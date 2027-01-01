/** Who an earthquake may have been felt by, and what a place looked like from orbit before and after. */
import { serverPlaces } from '@/lib/places-server';
import { distanceKm } from '../geo';
import { getJson } from './net';

/** Bakun & Wentworth (1997): intensity from magnitude and distance to the source, km. */
export const intensity = (mag: number, km: number, depth = 10) => 3.67 + 1.17 * mag - 3.19 * Math.log10(Math.max(1, Math.hypot(km, Math.max(depth, 5))));
export function population(lat: number, lng: number, mag: number, depth = 10) {
  const bands = [{ level: 8, label: 'VIII+ ağır hasar olası', people: 0 }, { level: 7, label: 'VII hasar olası', people: 0 }, { level: 6, label: 'VI güçlü hissedilir', people: 0 }, { level: 4, label: 'IV-V hissedilir', people: 0 }]; const towns: { name: string; km: number; intensity: number; population: number }[] = [];
  for (const t of serverPlaces().towns) { if (Math.abs(t.lat - lat) > 8) continue; const km = distanceKm(lat, lng, t.lat, t.lng); const i = intensity(mag, km, depth); const b = bands.find(x => i >= x.level); if (!b) continue; b.people += t.population; towns.push({ name: t.name, km: Math.round(km), intensity: +i.toFixed(1), population: t.population }); }
  return { bands, towns: towns.sort((a, b) => b.intensity - a.intensity).slice(0, 15), note: 'Nüfusu 5.000 üstü yerleşimler (GeoNames). Zemin ve yapı kalitesi hesaba katılmaz; kaba bir ön tahmindir.' };
}
const PC = 'https://planetarycomputer.microsoft.com/api';
export async function satelliteScene(lat: number, lng: number, day: string, halfKm = 6) {
  const t = Date.parse(`${day}T12:00:00Z`); if (!Number.isFinite(t)) throw new Error('tarih YYYY-AA-GG olmalı'); const dy = halfKm / 111; const dx = dy / Math.max(0.1, Math.cos(lat * Math.PI / 180)); const box = [lng - dx, lat - dy, lng + dx, lat + dy].map(v => +v.toFixed(5)); const iso = (d: number) => new Date(t + d * 86_400_000).toISOString().slice(0, 19) + 'Z';
  const j = await getJson(`${PC}/stac/v1/search?collections=sentinel-2-l2a&bbox=${box}&datetime=${iso(-20)}/${iso(20)}&limit=60`, { timeoutMs: 25_000 }); const covers = (b: number[]) => b[0] <= box[0] && b[1] <= box[1] && b[2] >= box[2] && b[3] >= box[3];
  const best = (j.features as any[]).filter(f => covers(f.bbox) && f.properties['eo:cloud_cover'] < 60).map(f => ({ f, cost: Math.abs(Date.parse(f.properties.datetime) - t) / 86_400_000 + f.properties['eo:cloud_cover'] / 3 })).sort((a, b) => a.cost - b.cost)[0]?.f; if (!best) return null;
  return { date: best.properties.datetime, cloud: Math.round(best.properties['eo:cloud_cover']), image: `${PC}/data/v1/item/bbox/${box}/768x768.png?collection=sentinel-2-l2a&item=${encodeURIComponent(best.id)}&assets=visual&asset_bidx=visual%7C1%2C2%2C3&nodata=0` };
}
