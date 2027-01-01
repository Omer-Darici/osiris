'use client';
import { useState, type ReactNode } from 'react';

export const SEV_COLOR = ['#8fa3ad', '#40c4ff', '#ffd740', '#ff9100', '#ff1744'];
export const SEV_NAME = ['bilgi', 'düşük', 'orta', 'yüksek', 'kritik'];
export const Dot = ({ color, title }: { color: string; title?: string }) => <span className="ops-dot" style={{ background: color }} title={title} />;
export const Err = ({ text }: { text?: string }) => (text ? <p className="ops-err" role="alert">{text}</p> : null);
export const Section = ({ title, note, children }: { title: string; note?: string; children: ReactNode }) => <section><h3>{title}</h3>{note && <p className="ops-dim" style={{ marginBottom: 6 }}>{note}</p>}{children}</section>;
export const Empty = ({ children }: { children: ReactNode }) => <p className="ops-dim">{children}</p>;

/** A button that shows it is working, and says what went wrong under itself. */
export function Act({ run, children, title, disabled }: { run: () => unknown | Promise<unknown>; children: ReactNode; title?: string; disabled?: boolean }) {
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  return <span><button type="button" className="ops-btn" title={title} disabled={busy || disabled} onClick={async () => { setBusy(true); setErr(''); try { await run(); } catch (e) { setErr(e instanceof Error ? e.message : 'Hata'); } setBusy(false); }}>{busy ? 'Bekleyin…' : children}</button><Err text={err} /></span>;
}
export function Ask({ label, button, run, placeholder, initial = '' }: { label: string; button: string; placeholder?: string; initial?: string; run: (v: string) => unknown | Promise<unknown> }) {
  const [v, set] = useState(initial); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  return <form className="ops-form" onSubmit={async e => { e.preventDefault(); if (!v.trim()) return; setBusy(true); setErr(''); try { await run(v.trim()); } catch (x) { setErr(x instanceof Error ? x.message : 'Hata'); } setBusy(false); }}><label>{label}<input value={v} placeholder={placeholder} onChange={e => set(e.target.value)} /></label><button className="ops-btn" disabled={busy}>{busy ? 'Bekleyin…' : button}</button><Err text={err} /></form>;
}
export function Spark({ points, color = '#D4AF37', label }: { points: { x: number; y: number }[]; color?: string; label: string }) {
  if (points.length < 2) return <Empty>Grafik için henüz yeterli kayıt yok.</Empty>;
  const x0 = points[0].x; const dx = points.at(-1)!.x - x0 || 1; const top = Math.max(...points.map(p => p.y), 1); const d = points.map((p, i) => `${i ? 'L' : 'M'}${(((p.x - x0) / dx) * 300).toFixed(1)} ${(58 - (p.y / top) * 52).toFixed(1)}`).join('');
  return <figure style={{ margin: 0 }}><svg className="ops-spark" viewBox="0 0 300 64" preserveAspectRatio="none" role="img" aria-label={label}><path d={`${d}L300 60L0 60Z`} fill={color} opacity={0.15} /><path d={d} fill="none" stroke={color} strokeWidth={1.6} vectorEffect="non-scaling-stroke" /></svg><figcaption className="ops-dim">{label} · en yüksek {Math.round(top * 10) / 10}</figcaption></figure>;
}
