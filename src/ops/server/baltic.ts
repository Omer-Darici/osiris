/** Ships in and around the Baltic from Fintraffic's open AIS (digitraffic.fi, CC BY 4.0), for running without an aisstream.io key. */
import { getJson } from './net';

const state = { at: 0, busy: null as Promise<void> | null, names: new Map<number, { name?: string; destination?: string; shipType?: number }>(), namesAt: 0 };
export const shipType = (t = 0) => (t >= 80 && t <= 89 ? 'tanker' : t === 35 ? 'military' : t >= 60 && t <= 69 ? 'passenger' : t === 30 ? 'fishing' : 'cargo');

async function load(cache: Map<number, any>) {
  const headers = { 'Accept-Encoding': 'gzip', 'Digitraffic-User': 'osiris-ops' }; const base = 'https://meri.digitraffic.fi/api/ais/v1';
  if (Date.now() - state.namesAt > 30 * 60_000) { const v = await getJson<any[]>(`${base}/vessels`, { headers }); state.names = new Map(v.map(x => [x.mmsi, x])); state.namesAt = Date.now(); }
  const j = await getJson(`${base}/locations?from=${Date.now() - 10 * 60_000}`, { headers });
  for (const f of j.features) {
    const p = f.properties; const v = state.names.get(f.mmsi); const old = cache.get(f.mmsi); if (old && old.timestamp > p.timestampExternal) continue;
    cache.set(f.mmsi, { id: f.mmsi, mmsi: f.mmsi, name: v?.name?.trim() || old?.name, destination: v?.destination?.trim(), type: shipType(v?.shipType), lat: f.geometry.coordinates[1], lng: f.geometry.coordinates[0], speed: p.sog > 102 ? null : p.sog, heading: p.heading === 511 ? p.cog : p.heading, timestamp: p.timestampExternal });
  }
}
export async function fillBalticShips(cache: Map<number, any>) {
  if (process.env.OPS_BALTIC_AIS === 'off' || Date.now() - state.at < 60_000) return;
  state.busy ??= load(cache).catch(e => console.warn('[OPS] Baltic AIS:', e instanceof Error ? e.message : e)).finally(() => { state.at = Date.now(); state.busy = null; });
  await state.busy;
}
