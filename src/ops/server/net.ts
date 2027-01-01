/** Outbound requests: bounded in time and size, under one generic client name. */
const MAX_BYTES = 25 * 1024 * 1024;

export async function get(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Response> {
  const { timeoutMs = 15_000, ...rest } = init;
  const res = await fetch(url, { ...rest, cache: 'no-store', headers: { 'User-Agent': 'osiris-ops/1.0', ...(rest.headers as Record<string, string>) }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('response too large');
  return res;
}
export const getText = async (url: string, init?: RequestInit & { timeoutMs?: number }) => (await get(url, init)).text();
export const getJson = async <T = any>(url: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> => (await get(url, init)).json() as Promise<T>;

/** OSIRIS's own routes, asked over loopback so the collector reuses their sources and caches. */
export const self = <T = any>(path: string, timeoutMs = 45_000) => getJson<T>(`http://127.0.0.1:${process.env.PORT || 3000}${path}`, { timeoutMs });

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export const decode = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (m, d, h, n) => d || h ? String.fromCodePoint(Math.min(0x10ffff, d ? +d : parseInt(h, 16))) : ENTITIES[n] ?? m);
export const plain = (s: string) => decode(decode(s).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
export const tag = (xml: string, name: string): string => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? plain(m[1]) : '';
};
export const blocks = (xml: string, name: string) => xml.match(new RegExp(`<${name}[\\s>][\\s\\S]*?</${name}>`, 'gi')) ?? [];
