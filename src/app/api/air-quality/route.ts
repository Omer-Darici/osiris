import { NextResponse } from 'next/server';
import { loadLayer } from '@/ops/server/layers';

export const dynamic = 'force-dynamic';

/**
 * OSIRIS — Air Quality API
 *
 * OpenAQ retired the keyless v2 this used to read, which left it answering
 * with no stations. It now serves the Ops Center's layer: the Copernicus
 * (CAMS) model at 281 cities, through Open-Meteo. Modelled, not measured.
 */
export async function GET() {
  const entry = await loadLayer('air');
  const stations = (entry?.items ?? []).map(i => ({
    id: i.id, name: i.title.split(':')[0], lat: i.lat, lng: i.lng, european_aqi: i.mag, severity: i.severity, ...i.data, lastUpdated: new Date(i.ts).toISOString(),
  }));
  return NextResponse.json({ stations, total: stations.length, source: 'CAMS / Open-Meteo', modelled: true, ...(entry?.status.error ? { error: entry.status.error } : {}), timestamp: new Date().toISOString() });
}
