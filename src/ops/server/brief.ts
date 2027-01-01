/** The daily briefing: written from the stored record, so it stands on its own; a model only adds the opening paragraph. */
import { aiProvider, summarise } from './ai';
import { clusterNews, correlate } from './analytics';
import { addRecord, alarms, eventsBetween, recentNews, records } from './db';

const clock = (t: number) => new Date(t).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const NAMES: Record<string, string> = { quake: 'deprem', afad: 'deprem (AFAD)', kandilli: 'deprem (Kandilli)', tsunami: 'tsunami bülteni', cyclones: 'kasırga', ash: 'volkan külü', tr_weather: 'il hava riski', jamming: 'GPS karıştırma', incident: 'küresel olay', severe: 'şiddetli hava' };
export const kindName = (k: string) => NAMES[k] ?? k;

export interface Brief { text: string; ai: boolean }
export async function writeBrief(now = Date.now()): Promise<Brief & { id: number }> {
  const day = now - 86_400_000; const ev = eventsBetween(day, now + 86_400_000); const L: string[] = [];
  const list = (title: string, all: string[]) => { const rows = [...new Set(all)]; if (rows.length) L.push(`## ${title}`, ...rows.map(r => `- ${r}`), ''); };
  const quakes = ev.filter(e => e.kind === 'quake' && (e.mag ?? 0) >= 5).sort((a, b) => (b.mag ?? 0) - (a.mag ?? 0)).slice(0, 8);
  const tr = ev.filter(e => e.kind === 'afad' && (e.mag ?? 0) >= 3).sort((a, b) => (b.mag ?? 0) - (a.mag ?? 0)).slice(0, 8);
  list('Alarmlar', alarms(0, 500).filter(a => a.ts > day).slice(0, 10).map(a => `${clock(a.ts)} ${a.title}`));
  list('Dünyada büyük depremler (M5+)', quakes.map(e => `${e.title} (${clock(e.ts)})`));
  list('Türkiye ve çevresi depremleri (M3+, AFAD)', tr.map(e => `${e.title} (${clock(e.ts)})`));
  list('Türkiye hava riski', ev.filter(e => e.kind === 'tr_weather').sort((a, b) => b.severity - a.severity).slice(0, 12).map(e => e.title));
  list('Diğer önemli olaylar', ev.filter(e => e.severity >= 3 && !['quake', 'afad', 'kandilli', 'tr_weather'].includes(e.kind)).slice(0, 10).map(e => `${kindName(e.kind)}: ${e.title}`));
  list('Birlikte görülen olaylar', correlate(ev).slice(0, 5).map(s => `${s.kinds.map(kindName).join(' + ')}: ${s.items[0].title}`));
  list('Öne çıkan haberler', clusterNews(recentNews(day)).slice(0, 12).map(s => `${s.title} (${s.why}, güven ${s.trust}/100)`));
  const facts = L.join('\n') || 'Son 24 saatte kayıtlı önemli olay yok.'; let head = ''; let ai = false;
  if (aiProvider() && L.length) try { head = `${await summarise(facts.slice(0, 12_000))}\n\n`; ai = true; } catch { head = '_Yapay zekâ özeti alınamadı; aşağıdaki liste doğrudan kayıttan._\n\n'; }
  const brief = { text: `# Günlük brifing: ${new Date(now).toLocaleDateString('tr-TR')}\n\n${head}${facts}`, ai };
  return { ...brief, id: addRecord('brief', brief) };
}
export const briefDue = (hour: number, now = new Date()) => now.getHours() >= hour && !records('brief').some(b => new Date(b.ts).toDateString() === now.toDateString());
