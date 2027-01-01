'use client';
/**
 * Panels that can be moved: press a panel near its top edge and drag. It uses
 * the CSS `translate` property, which neither Tailwind's transforms nor framer
 * motion writes, so the panels need no change. Double-click puts one back.
 */
const KEY = 'osiris.ops.panels'; const GRIP = 46;
type Places = Record<string, [number, number]>;
const read = (): Places => { try { return JSON.parse(localStorage.getItem(KEY) ?? '{}'); } catch { return {}; } };
const write = (p: Places) => { try { localStorage.setItem(KEY, JSON.stringify(p)); } catch { /* storage off */ } };
export const resetPanels = () => { write({}); document.querySelectorAll<HTMLElement>('[data-panel]').forEach(e => { e.style.translate = ''; }); };

export function startDrag(): () => void {
  let held: { el: HTMLElement; id: string; x: number; y: number; base: [number, number]; rect: DOMRect; moved: boolean } | null = null;
  const place = (e: HTMLElement) => { const p = read()[e.dataset.panel!]; if (!p) return; e.style.translate = `${p[0]}px ${p[1]}px`; requestAnimationFrame(() => { const r = e.getBoundingClientRect(); if (r.width && (r.right < 80 || r.left > innerWidth - 80 || r.top > innerHeight - 40 || r.top < -10)) { e.style.translate = ''; const all = read(); delete all[e.dataset.panel!]; write(all); } }); };
  const scan = (n: Node) => { if (!(n instanceof HTMLElement)) return; if (n.dataset.panel) place(n); n.querySelectorAll<HTMLElement>('[data-panel]').forEach(place); };
  const seen = new MutationObserver(list => list.forEach(m => m.addedNodes.forEach(scan))); seen.observe(document.body, { childList: true, subtree: true }); scan(document.body);
  const grip = (e: MouseEvent) => { const t = e.target as HTMLElement; const el = t.closest?.<HTMLElement>('[data-panel]'); if (!el || t.closest('button,a,input,select,textarea,canvas,[role=button],[role=tab]')) return null; const r = el.getBoundingClientRect(); return e.clientY - r.top <= GRIP ? el : null; };
  const down = (e: PointerEvent) => { if (e.button !== 0 || e.pointerType === 'touch') return; const el = grip(e); if (!el) return; const id = el.dataset.panel!; held = { el, id, x: e.clientX, y: e.clientY, base: read()[id] ?? [0, 0], rect: el.getBoundingClientRect(), moved: false }; };
  const move = (e: PointerEvent) => { if (!held) return; const h = held; const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v)); const dx = clamp(e.clientX - h.x, 80 - h.rect.right, innerWidth - 80 - h.rect.left); const dy = clamp(e.clientY - h.y, -h.rect.top, innerHeight - 40 - h.rect.top); if (!h.moved && Math.hypot(dx, dy) < 4) return; h.moved = true; e.preventDefault(); h.el.style.translate = `${h.base[0] + dx}px ${h.base[1] + dy}px`; document.body.style.userSelect = 'none'; };
  const up = () => { if (held?.moved) { const [x, y] = held.el.style.translate.split(' ').map(parseFloat); write({ ...read(), [held.id]: [x, y || 0] }); } held = null; document.body.style.userSelect = ''; };
  const twice = (e: MouseEvent) => { const el = grip(e); if (!el) return; el.style.translate = ''; const all = read(); delete all[el.dataset.panel!]; write(all); };
  addEventListener('pointerdown', down); addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up); addEventListener('dblclick', twice);
  return () => { seen.disconnect(); removeEventListener('pointerdown', down); removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); removeEventListener('dblclick', twice); };
}
