'use client';
/** The Ops Center: one button on the right rail, one panel, and what it draws on the map. OSIRIS's page only mounts it. */
import './ops.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Map as GlMap } from 'maplibre-gl';
import type { Alarm } from '../types';
import type { FC } from '../files';
import { Empty, Err } from './bits';
import { api, emit, useApi, useEvent, when } from './client';
import { startDrag } from './drag';
import { startTranslate, type Lang } from './i18n';
import { useOverlays, type Overlay } from './overlay';
import { AlarmsTab, HistoryTab, LayersTab, TrafficTab } from './tabs-live';
import { AnalysisTab, CasesTab, OsintTab, SystemTab } from './tabs-intel';

export interface Command { name: string; hint?: string; run: () => void }
interface Props {
  map: GlMap | null; revealed: boolean;
  activeLayers: Record<string, boolean>; setActiveLayers: (fn: (prev: any) => any) => void;
  polygons: { id: string; name: string; ring: [number, number][] }[]; commands: Command[];
  searchPlaces: (q: string) => Promise<{ name: string; context: string; lat: number; lng: number }[]>;
}
export interface OpsCtx {
  map: GlMap | null; ops: string[]; toggleOps: (id: string) => void; overlays: Overlay[];
  files: { id: string; name: string; data: FC }[]; addFile: (name: string, data: FC) => void; removeFile: (id: string) => void;
  polygons: Props['polygons']; center: () => { lat: number; lng: number }; fly: (lat: number, lng: number, zoom?: number) => void; openTime: (times: number[]) => void;
  caseId: number | null; setCase: (id: number | null) => void; view: () => { lat: number; lng: number; zoom: number; layers: string[]; ops: string[] }; applyView: (v: { lat: number; lng: number; zoom: number; layers: string[]; ops: string[] }) => void; lang: Lang; setLang: (l: Lang) => void;
}
const TABS = [['layers', 'Katmanlar', LayersTab], ['alarms', 'Alarmlar', AlarmsTab], ['traffic', 'Trafik', TrafficTab], ['history', 'Geçmiş', HistoryTab], ['analysis', 'Analiz', AnalysisTab], ['osint', 'Araştırma', OsintTab], ['cases', 'Dosyalar', CasesTab], ['system', 'Sistem', SystemTab]] as const;
type Tab = (typeof TABS)[number][0];
const SMALL = new Set(['viirs', 'iett', 'radiation']);
const REFRESH_MS = 60_000;
const load = <T,>(key: string, fallback: T): T => { try { return JSON.parse(localStorage.getItem(`osiris.ops.${key}`) ?? 'null') ?? fallback; } catch { return fallback; } };
const save = (key: string, v: unknown) => { try { localStorage.setItem(`osiris.ops.${key}`, JSON.stringify(v)); } catch { /* storage off */ } };
const LIGHTNING = 'https://view.eumetsat.int/geoserver/wms?service=WMS&version=1.1.1&request=GetMap&layers=mtg_fd:li_afa&styles=&format=image/png&transparent=true&srs=EPSG:3857&width=256&height=256&bbox={bbox-epsg-3857}';
const pointFc = (rows: { lat: number; lng: number; props: Record<string, unknown> }[]): FC => ({ type: 'FeatureCollection', features: rows.map(r => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [r.lng, r.lat] }, properties: r.props })) });

export default function OpsCenter({ map, revealed, activeLayers, setActiveLayers, polygons, commands, searchPlaces }: Props) {
  const [open, setOpen] = useState(false); const [tab, setTab] = useState<Tab>('layers'); const [ops, setOps] = useState<string[]>([]); const [data, setData] = useState<Record<string, { fc: FC; color: string }>>({}); const [files, setFiles] = useState<OpsCtx['files']>([]); const [caseId, setCaseId] = useState<number | null>(null); const [lang, setLangState] = useState<Lang>('tr');
  const [time, setTime] = useState<{ times: number[]; at: number; playing: boolean } | null>(null); const [past, setPast] = useState<Overlay[]>([]); const [track, setTrack] = useState<Overlay | null>(null); const [palette, setPalette] = useState(false); const [sat, setSat] = useState<any>(null); const [impact, setImpact] = useState<any>(null); const [unread, setUnread] = useState(0); const [toast, setToast] = useState('');
  const say = useCallback((t: string) => { setToast(t); setTimeout(() => setToast(v => (v === t ? '' : v)), 5000); }, []);

  // Saved choices are read after mount, so the server's HTML and the first client render agree.
  useEffect(() => { const t = setTimeout(() => { setOps(load<string[]>('layers', ['afad', 'tsunami', 'cyclones'])); setCaseId(load('case', null)); setLangState(load<Lang>('lang', 'tr')); }, 0); return () => clearTimeout(t); }, []);
  useEffect(() => startDrag(), []);
  useEffect(() => startTranslate(lang), [lang]);

  /* ── Layers ── */
  const refresh = useCallback(async (id: string) => { if (id === 'lightning') return; try { const [fc, cat] = await Promise.all([api<FC>(`layer/${id}`), catalog()]); setData(d => ({ ...d, [id]: { fc, color: cat.get(id) ?? '#D4AF37' } })); } catch (e) { console.warn('[OPS] layer', id, e); } }, []);
  const key = ops.join();
  useEffect(() => { const ids = key ? key.split(',') : []; ids.forEach(id => void refresh(id)); const t = setInterval(() => { if (!document.hidden) ids.forEach(id => void refresh(id)); }, REFRESH_MS); return () => clearInterval(t); }, [key, refresh]);
  const changeOps = useCallback((fn: (v: string[]) => string[]) => setOps(v => { const next = fn(v); save('layers', next); return next; }), []);
  const live = useMemo<Overlay[]>(() => [...ops.flatMap(id => (data[id] ? [{ id, color: data[id].color, data: data[id].fc, small: SMALL.has(id) }] : [])), ...files.map(f => ({ id: f.id, color: '#F0D060', data: f.data }))], [ops, data, files]);
  const overlays = useMemo(() => [...(time ? past : live), ...(track ? [track] : [])], [time, past, live, track]);
  useOverlays(map, overlays);
  const lightning = ops.includes('lightning') && !time;
  useEffect(() => { if (!map) return; const id = 'ops-lightning'; try { if (lightning && !map.getSource(id)) { map.addSource(id, { type: 'raster', tiles: [LIGHTNING], tileSize: 256, attribution: 'EUMETSAT MTG' }); map.addLayer({ id, type: 'raster', source: id, paint: { 'raster-opacity': 0.8 } }); } else if (!lightning && map.getSource(id)) { map.removeLayer(id); map.removeSource(id); } } catch (e) { console.warn('[OPS] lightning', e); } }, [map, lightning]);

  /* ── Getting around ── */
  const fly = useCallback((lat: number, lng: number, zoom = 8) => map?.flyTo({ center: [lng, lat], zoom, duration: 1800 }), [map]);
  const center = useCallback(() => { const c = map?.getCenter(); return { lat: c?.lat ?? 39, lng: c?.lng ?? 35 }; }, [map]);
  const saved = useRef<Record<string, boolean> | null>(null);
  const openTime = (times: number[]) => { if (!times.length) return; saved.current ??= { ...activeLayers }; setActiveLayers(p => Object.fromEntries(Object.keys(p).map(k => [k, k === 'day_night' ? p[k] : false]))); setTime({ times, at: times.length - 1, playing: false }); };
  const closeTime = () => { setTime(null); setPast([]); const back = saved.current; saved.current = null; if (back) setActiveLayers(() => back); };
  const at = time ? time.times[time.at] : 0;
  useEffect(() => {
    if (!at) return; let off = false;
    const t = setTimeout(async () => { try { const h = await api<any>(`history?ts=${at}`); if (off) return; const pos = (s: any, kind: string) => pointFc((s?.tracks ?? []).map((r: any[]) => ({ lat: r[2], lng: r[3], props: { id: r[0], title: r[1], ts: s.ts, track: true, source: kind, data: JSON.stringify({ Sınıf: r[5], Yön: Math.round(r[4]) }) } }))); setPast([{ id: 'past-air', color: '#40c4ff', data: pos(h.aircraft, 'Uçuş kaydı'), small: true }, { id: 'past-sea', color: '#26C6DA', data: pos(h.ships, 'Gemi kaydı'), small: true }, { id: 'past-events', color: '#ff9100', data: h.events }]); } catch (e) { say(e instanceof Error ? e.message : 'Geçmiş okunamadı'); } }, 120);
    return () => { off = true; clearTimeout(t); };
  }, [at, say]);
  useEffect(() => { if (!time?.playing) return; const t = setTimeout(() => setTime(v => v && (v.at >= v.times.length - 1 ? { ...v, playing: false } : { ...v, at: v.at + 1 })), 900); return () => clearTimeout(t); }, [time]);

  const view = () => ({ ...center(), zoom: map?.getZoom() ?? 3, layers: Object.keys(activeLayers).filter(k => activeLayers[k]), ops });
  const ctx: OpsCtx = {
    map, ops, overlays, files, polygons, center, fly, openTime, caseId, lang, view,
    toggleOps: id => changeOps(v => (v.includes(id) ? v.filter(x => x !== id) : [...v, id])),
    addFile: (name, fc) => setFiles(f => [...f, { id: `file-${Date.now()}`, name, data: fc }]), removeFile: id => setFiles(f => f.filter(x => x.id !== id)),
    setCase: id => { setCaseId(id); save('case', id); }, setLang: l => { setLangState(l); save('lang', l); },
    applyView: v => { fly(v.lat, v.lng, v.zoom); setActiveLayers(p => Object.fromEntries(Object.keys(p).map(k => [k, v.layers.includes(k)]))); changeOps(() => v.ops); },
  };
  const show = useCallback((t: Tab) => { setTab(t); setOpen(true); }, []);

  /* ── What the map's cards ask for ── */
  useEvent<{ lat: number; lng: number; zoom?: number }>('fly', p => fly(p.lat, p.lng, p.zoom));
  useEvent<{ title: string; lat: number; lng: number; url?: string }>('collect', async p => { if (!caseId) { show('cases'); say('Önce bir dosya seçin veya oluşturun'); return; } try { await api('records/entry', { parent: caseId, kind: 'event', text: p.title, lat: p.lat, lng: p.lng, url: p.url }); emit('case-changed'); say('Dosyaya eklendi'); } catch (e) { say(e instanceof Error ? e.message : 'Eklenemedi'); } });
  useEvent<string>('track', async id => { try { const r = await api<any>(`track?id=${encodeURIComponent(id)}&hours=72`); if (r.points.length < 2) return say('Bu araç için henüz en az iki kayıt yok (10 dakikada bir alınır)'); const line = r.points.map((p: any) => [p.lng, p.lat]); for (let i = 1; i < line.length; i++) { while (line[i][0] - line[i - 1][0] > 180) line[i][0] -= 360; while (line[i][0] - line[i - 1][0] < -180) line[i][0] += 360; } const last = r.points.at(-1); setTrack({ id: 'track', color: '#F0D060', data: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: line }, properties: { title: id } }, ...pointFc(r.points.map((p: any) => ({ lat: p.lat, lng: p.lng, props: { title: when(p.ts), source: id, data: JSON.stringify({ 'İrtifa (m)': p.alt, 'Hız (kt)': p.speed }) } }))).features] } }); fly(last.lat, last.lng, 7); } catch (e) { say(e instanceof Error ? e.message : 'Rota okunamadı'); } });
  useEvent<any>('impact', async p => { setImpact({ ...p, busy: true }); try { setImpact({ ...p, ...(await api<any>(`population?lat=${p.lat}&lng=${p.lng}&mag=${p.mag ?? 5}&depth=${Number.isFinite(p.depth) ? p.depth : 10}`)) }); } catch (e) { setImpact({ ...p, error: e instanceof Error ? e.message : 'Hesaplanamadı' }); } });
  useEvent<any>('satellite', p => setSat(p));
  useEvent('alarms-read', () => setUnread(0));

  /* ── Alarms arriving ── */
  const seen = useRef<number | null>(null);
  useEffect(() => {
    const look = async () => { try { const r = await api<{ alarms: Alarm[]; unread: number }>(`alarms${seen.current ? `?after=${seen.current}` : ''}`); setUnread(r.unread); const fresh = seen.current === null ? [] : r.alarms; seen.current = Math.max(seen.current ?? 0, ...r.alarms.map(a => a.id)); if (fresh.length) { say(fresh.length === 1 ? fresh[0].title : `${fresh.length} yeni alarm`); if (typeof Notification !== 'undefined' && Notification.permission === 'granted') for (const a of fresh.slice(0, 5)) { const n = new Notification(a.title, { body: a.body, tag: `osiris-${a.id}` }); n.onclick = () => { window.focus(); if (a.lat !== null && a.lng !== null) emit('fly', { lat: a.lat, lng: a.lng, zoom: 7 }); }; } } } catch { /* the panel says so when it is opened */ } };
    void look(); const t = setInterval(look, 20_000); return () => clearInterval(t);
  }, [say]);

  useEffect(() => {
    const on = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette(p => !p); } else if (e.key === 'Escape') { setPalette(false); setSat(null); setImpact(null); } };
    addEventListener('keydown', on); return () => removeEventListener('keydown', on);
  }, []);
  const all: Command[] = [...TABS.map(([id, name]) => ({ name: `Operasyon Merkezi: ${name}`, run: () => show(id) })), ...(track ? [{ name: 'Çizilen rotayı temizle', run: () => setTrack(null) }] : []), { name: 'Arayüz dili: Türkçe', run: () => ctx.setLang('tr') }, { name: 'Interface language: English', run: () => ctx.setLang('en') }, ...commands];
  const Body = TABS.find(t => t[0] === tab)![2] as (p: { ctx: OpsCtx }) => React.ReactNode;
  if (!revealed) return null;
  return <>
    <button type="button" className="ops-btn ops-launch" aria-expanded={open} aria-label="Operasyon Merkezi" title="Operasyon Merkezi (Ctrl+K: komutlar)" onClick={() => setOpen(o => !o)}>OPS{unread > 0 && <span className="ops-badge">{unread > 99 ? '99+' : unread}</span>}</button>
    {open && <section className="ops ops-panel" data-panel="ops" aria-label="Operasyon Merkezi">
      <header className="ops-head"><h2>Operasyon Merkezi</h2>{track && <button className="ops-btn" onClick={() => setTrack(null)}>Rotayı temizle</button>}<button className="ops-btn" onClick={() => setPalette(true)}>Ctrl+K</button><button className="ops-btn" aria-label="Kapat" onClick={() => setOpen(false)}>✕</button></header>
      <div className="ops-tabs" role="tablist">{TABS.map(([id, name]) => <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}>{name}</button>)}</div>
      <div className="ops-body" role="tabpanel"><Body ctx={ctx} /></div>
    </section>}
    {time && <div className="ops ops-time"><button className="ops-btn" onClick={() => setTime(v => v && { ...v, playing: !v.playing, at: !v.playing && v.at >= v.times.length - 1 ? 0 : v.at })}>{time.playing ? 'Durdur' : 'Oynat'}</button><button className="ops-btn" title="Son 24 saati baştan oynat" onClick={() => setTime(v => v && { ...v, playing: true, at: Math.max(0, v.times.findIndex(t => t > Date.now() - 86_400_000)) })}>24 sa</button><input type="range" aria-label="Zaman" min={0} max={time.times.length - 1} value={time.at} onChange={e => setTime({ ...time, at: Number(e.target.value), playing: false })} /><span style={{ whiteSpace: 'nowrap' }}>{when(at)}</span><button className="ops-btn" onClick={closeTime}>Canlıya dön</button></div>}
    {palette && <Palette commands={all} close={() => setPalette(false)} searchPlaces={searchPlaces} fly={fly} />}
    {sat && <div className="ops-modal" onClick={e => { if (e.target === e.currentTarget) setSat(null); }}><div className="ops" role="dialog" aria-label="Uydu karşılaştırması"><Satellite at={sat} close={() => setSat(null)} /></div></div>}
    {impact && <div className="ops-modal" onClick={e => { if (e.target === e.currentTarget) setImpact(null); }}><div className="ops" role="dialog" aria-label="Etkilenen nüfus" style={{ maxWidth: 460 }}><div className="ops-head" style={{ padding: 0 }}><h2>{impact.title}</h2><button className="ops-btn" aria-label="Kapat" onClick={() => setImpact(null)}>✕</button></div><Err text={impact.error} />{impact.busy && <p>Hesaplanıyor…</p>}{impact.bands?.map((b: any) => <div className="ops-row" key={b.level}><span className="grow">{b.label}</span><b>{b.people.toLocaleString('tr-TR')}</b></div>)}<p className="ops-dim" style={{ marginTop: 8 }}>{impact.note ?? 'Büyüklük, derinlik ve uzaklıktan kaba tahmin. Yerleşim merkezi nüfusları kullanılır; zemin ve bina etkisi hesaba katılmaz.'}</p></div></div>}
    {toast && <div className="ops ops-toast" role="status">{toast}</div>}
  </>;
}

let names: Promise<Map<string, string>> | null = null;
function catalog() { names ??= api<{ id: string; color: string }[]>('layers').then(l => new Map(l.map(x => [x.id, x.color]))).catch(e => { names = null; throw e; }); return names; }

function Palette({ commands, close, searchPlaces, fly }: { commands: Command[]; close: () => void; searchPlaces: Props['searchPlaces']; fly: OpsCtx['fly'] }) {
  const [q, setQ] = useState(''); const [at, setAt] = useState(0); const [places, setPlaces] = useState<Command[]>([]); const fold = (s: string) => s.toLocaleLowerCase('tr').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i');
  useEffect(() => { let off = false; const t = setTimeout(async () => { const r = q.trim().length > 1 ? await searchPlaces(q).catch(() => []) : []; if (!off) setPlaces(r.slice(0, 5).map(p => ({ name: p.context ? `${p.name}, ${p.context}` : p.name, hint: 'yer', run: () => fly(p.lat, p.lng, 10) }))); }, 200); return () => { off = true; clearTimeout(t); }; }, [q, searchPlaces, fly]);
  const words = fold(q).split(/\s+/).filter(Boolean); const list = [...commands.filter(c => words.every(w => fold(c.name).includes(w))).slice(0, 40), ...places]; const pick = (c?: Command) => { if (c) { close(); c.run(); } };
  return <div className="ops-modal" style={{ background: 'rgb(0 0 0 / 0.35)' }} onClick={e => { if (e.target === e.currentTarget) close(); }}><div className="ops ops-palette" role="dialog" aria-label="Komut menüsü"><input autoFocus role="combobox" aria-expanded aria-controls="ops-cmds" aria-activedescendant={`ops-cmd-${at}`} placeholder="Komut, katman veya yer" value={q} onChange={e => { setQ(e.target.value); setAt(0); }} onKeyDown={e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const next = Math.max(0, Math.min(list.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1))); setAt(next); document.getElementById(`ops-cmd-${next}`)?.scrollIntoView({ block: 'nearest' }); } else if (e.key === 'Enter') pick(list[at]); }} /><ul id="ops-cmds" role="listbox">{list.map((c, i) => <li key={`${c.name}-${i}`} id={`ops-cmd-${i}`} role="option" aria-selected={i === at} onMouseEnter={() => setAt(i)} onClick={() => pick(c)}><span>{c.name}</span><span className="ops-dim">{c.hint}</span></li>)}{!list.length && <li>Sonuç yok</li>}</ul></div></div>;
}

const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
function Satellite({ at, close }: { at: { title?: string; lat: number; lng: number }; close: () => void }) {
  const [before, setBefore] = useState(() => day(30)); const [after, setAfter] = useState(() => day(0)); const [q, setQ] = useState(() => `satellite?lat=${at.lat}&lng=${at.lng}&before=${day(30)}&after=${day(0)}`); const r = useApi<any>(q); const [cut, setCut] = useState(50); const d = r.data; const label = (s: any) => (s ? `${s.date.slice(0, 10)} · bulut %${Math.round(s.cloud)}` : 'görüntü yok');
  return <><div className="ops-head" style={{ padding: 0 }}><h2>Uydu: {at.title ?? 'seçilen yer'}</h2><button className="ops-btn" aria-label="Kapat" onClick={close}>✕</button></div>
    <div className="ops-form" style={{ margin: '8px 0' }}><label>Önce (en geç)<input type="date" value={before} onChange={e => setBefore(e.target.value)} /></label><label>Sonra (en geç)<input type="date" value={after} onChange={e => setAfter(e.target.value)} /></label><button className="ops-btn" onClick={() => setQ(`satellite?lat=${at.lat}&lng=${at.lng}&before=${before}&after=${after}`)}>Getir</button></div><Err text={r.error} />{r.busy && <p>Aranıyor…</p>}
    {d && (d.before && d.after ? <><div className="ops-swipe">{/* eslint-disable-next-line @next/next/no-img-element */}<img src={d.after.image} alt={`Sonra: ${label(d.after)}`} />{/* eslint-disable-next-line @next/next/no-img-element */}<img src={d.before.image} alt={`Önce: ${label(d.before)}`} style={{ clipPath: `inset(0 ${100 - cut}% 0 0)` }} /></div><input type="range" aria-label="Önce / sonra" min={0} max={100} value={cut} onChange={e => setCut(Number(e.target.value))} /><div className="ops-row"><span className="grow">Önce: {label(d.before)}</span><span>Sonra: {label(d.after)}</span></div>{d.before.date === d.after.date && <Empty>İki tarih için de aynı geçiş bulundu; tarihleri aralayın.</Empty>}<p className="ops-dim">{d.attribution}</p></> : <Empty>Bu yer ve tarihlerde az bulutlu görüntü bulunamadı.</Empty>)}</>;
}
