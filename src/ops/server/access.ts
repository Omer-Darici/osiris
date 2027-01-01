/**
 * Who may use the Ops Center. It writes to disk, sends messages and holds
 * private notes, so it is for the person running it: this machine only, or
 * anyone holding OPS_TOKEN when one is set.
 */
import { timingSafeEqual } from 'node:crypto';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
const same = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function denied(req: Request): { status: number; error: string } | null {
  const host = req.headers.get('host') ?? ''; const name = host.replace(/:\d+$/, '').toLowerCase(); const origin = req.headers.get('origin');
  // Another site's page may not drive this one through the reader's browser.
  if (origin) { let from = ''; try { from = new URL(origin).host; } catch { /* stays empty */ } if (from !== host) return { status: 403, error: 'Başka kökenden istek reddedildi' }; }
  if (req.headers.get('sec-fetch-site') === 'cross-site') return { status: 403, error: 'Başka siteden istek reddedildi' };
  const token = process.env.OPS_TOKEN?.trim();
  if (token) return same((req.headers.get('x-ops-token') ?? ''), token) ? null : { status: 401, error: 'OPS_TOKEN gerekli' };
  // A caller on the network can claim any Host, so a server that listens beyond this machine needs the token.
  if (process.env.OPS_REMOTE === '1') return { status: 403, error: 'Bu kurulum ağa açık çalışıyor: Operasyon Merkezi için OPS_TOKEN ayarlayın.' };
  // Checked against the name asked for, which also stops a hostile name pointed at 127.0.0.1.
  if (!LOCAL.has(name) || req.headers.get('cf-connecting-ip')) return { status: 403, error: 'Operasyon Merkezi yalnızca bu bilgisayardan açılır. Uzaktan erişim için OPS_TOKEN ayarlayın.' };
  return null;
}
