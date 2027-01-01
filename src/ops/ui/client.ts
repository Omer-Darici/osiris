'use client';
import { useCallback, useEffect, useRef, useState } from 'react';

const TOKEN = 'osiris.ops.token';
const token = () => { try { return localStorage.getItem(TOKEN) ?? ''; } catch { return ''; } };
export const resetToken = (t: string) => { try { if (t) localStorage.setItem(TOKEN, t); else localStorage.removeItem(TOKEN); } catch { /* storage off */ } };
export const opsFetch = (path: string, init: RequestInit = {}) => fetch(`/api/ops/${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), ...(token() ? { 'x-ops-token': token() } : {}) } });

export async function api<T = any>(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  const r = await opsFetch(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  const j = await r.json().catch(() => ({ error: `HTTP ${r.status}` }));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}
/** Loads a path, reloads on demand, and optionally on a beat while the tab is visible. */
export function useApi<T = any>(path: string | null, everyMs = 0) {
  const [state, set] = useState<{ data: T | null; error: string; busy: boolean }>({ data: null, error: '', busy: false }); const seq = useRef(0);
  const load = useCallback(async () => {
    if (!path) return; const mine = ++seq.current; set(s => ({ ...s, busy: true }));
    try { const data = await api<T>(path); if (mine === seq.current) set({ data, error: '', busy: false }); } catch (e) { if (mine === seq.current) set(s => ({ ...s, error: e instanceof Error ? e.message : 'Hata', busy: false })); }
  }, [path]);
  useEffect(() => { const first = setTimeout(load, 0); const t = everyMs ? setInterval(() => { if (!document.hidden) void load(); }, everyMs) : null; return () => { clearTimeout(first); if (t) clearInterval(t); }; }, [load, everyMs]);
  return { ...state, reload: load };
}
export const when = (t: number | null | undefined) => (t ? new Date(t).toLocaleString('tr-TR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
export const daysLeft = (t: number | null | undefined) => (t ? Math.floor((t - Date.now()) / 86_400_000) : null);
export const ago = (t: number | null) => { if (!t) return 'hiç'; const m = Math.round((Date.now() - t) / 60_000); return m < 1 ? 'şimdi' : m < 60 ? `${m} dk önce` : m < 1440 ? `${Math.round(m / 60)} sa önce` : `${Math.round(m / 1440)} gün önce`; };
export function download(name: string, body: BlobPart, type: string) { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([body], { type })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000); }
export const emit = (name: string, detail?: unknown) => window.dispatchEvent(new CustomEvent(`ops:${name}`, { detail }));
export function useEvent<T>(name: string, fn: (d: T) => void) { const ref = useRef(fn); useEffect(() => { ref.current = fn; }); useEffect(() => { const h = (e: Event) => ref.current((e as CustomEvent<T>).detail); window.addEventListener(`ops:${name}`, h); return () => window.removeEventListener(`ops:${name}`, h); }, [name]); }
