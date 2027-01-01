import type { Command } from './OpsCenter';

const LAYERS: Record<string, string> = { flights: 'Ticari uçuşlar', private: 'Özel uçaklar', jets: 'Özel jetler', military: 'Askerî uçaklar', maritime: 'Deniz trafiği', transit: 'Canlı toplu taşıma', satellites: 'Tüm uydular', cctv: 'Trafik kameraları', live_news: 'Canlı haber yayınları', earthquakes: 'Depremler (dünya)', fires: 'Aktif yangınlar', weather: 'Şiddetli hava', radiation: 'Radyasyon', infrastructure: 'Nükleer tesisler', global_incidents: 'Küresel olaylar', alert_pins: 'Uyarı iğneleri', day_night: 'Gece / gündüz', cables: 'Deniz altı kabloları', live_clouds: 'Canlı bulutlar', wind: 'Rüzgâr', rain: 'Yağmur radarı', terrain_3d: 'Üç boyutlu arazi', malware: 'Canlı zararlı yazılım', cyber_attacks: 'Botnet C2 sunucuları', gdelt_events: 'GDELT olayları', cf_outages: 'İnternet kesintileri', cf_attacks: 'Saldırı kaynakları' };
const PANELS: Record<string, string> = { osint: 'Keşif araçları', markets: 'Piyasalar', alerts: 'Canlı uyarılar', search: 'Yer arama', directions: 'Yol tarifi', draw: 'Çizim araçları', globe: 'Küre / düz harita', satellite: 'Uydu / koyu harita', reset: 'Dünya görünümüne dön' };

/** What Ctrl+K offers from OSIRIS itself: its layers by name, and its panels. */
export function opsCommands(active: Record<string, boolean>, set: (fn: (prev: any) => any) => void, panels: Record<string, () => void>): Command[] {
  return [
    ...Object.entries(panels).map(([k, run]) => ({ name: PANELS[k] ?? k, hint: 'panel', run })),
    ...Object.entries(LAYERS).filter(([k]) => k in active).map(([k, name]) => ({ name: `Katman: ${name}`, hint: active[k] ? 'açık' : 'kapalı', run: () => set(p => ({ ...p, [k]: !p[k] })) })),
  ];
}
