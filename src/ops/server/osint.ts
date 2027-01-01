/** Passive lookups and watches on domains, software and indicators. Nothing here probes a target beyond one TLS handshake with a domain the reader added. */
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { connect } from 'node:tls';
import { normName, search } from '@/lib/sanctions';
import { validateHost } from '@/lib/ssrf-guard';
import type { Hit } from './alarms';
import { records, updateRecord } from './db';
import { getJson, getText, self } from './net';

const memo = new Map<string, { at: number; v: Promise<unknown> }>();
function once<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const m = memo.get(key); if (m && Date.now() - m.at < ttl) return m.v as Promise<T>;
  const v = fn(); memo.set(key, { at: Date.now(), v }); v.catch(() => memo.delete(key)); return v;
}
export const isDomain = (s: string) => /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i.test(s);

// ── watched domains ──
export interface DomainState { dns: string[]; subs: string[]; certEnds: number | null; checkedAt: number; errors: string[] }
export interface DomainRec { name: string; state?: DomainState; changes?: { ts: number; text: string }[] }
export async function certEnd(host: string): Promise<number> {
  const ok = await validateHost(host); if (!ok.ok) throw new Error('özel veya çözülemeyen adres');
  // Connecting to the address just checked, so the name cannot be pointed elsewhere in between.
  const ip = ok.resolved?.[0] ?? host;
  return new Promise((res, rej) => {
    const s = connect({ host: ip, port: 443, servername: host, rejectUnauthorized: false, timeout: 8000 }, () => { const c = s.getPeerCertificate(); s.destroy(); const t = Date.parse(c.valid_to); if (Number.isFinite(t)) res(t); else rej(new Error('sertifika yok')); });
    s.on('error', rej); s.on('timeout', () => { s.destroy(); rej(new Error('zaman aşımı')); });
  });
}
async function inspect(name: string, old?: DomainState): Promise<DomainState> {
  const errors: string[] = []; const t = async <T>(label: string, p: Promise<T>, keep: T) => { try { return await p; } catch (e) { errors.push(`${label}: ${e instanceof Error ? e.message : e}`); return keep; } };
  const rr = async () => { const r = await Promise.allSettled([dns.resolve4(name), dns.resolve6(name), dns.resolveNs(name), dns.resolveMx(name)]); if (r.every(x => x.status === 'rejected')) throw new Error('çözülemedi'); return r.flatMap((x, i) => x.status === 'fulfilled' ? (x.value as (string | { exchange: string })[]).map(v => `${['A', 'AAAA', 'NS', 'MX'][i]} ${typeof v === 'string' ? v : v.exchange}`) : []).sort(); };
  const ct = async () => { const j = await self(`/api/osint/certs?domain=${encodeURIComponent(name)}`); if (j.error) throw new Error(j.error); return (j.subdomains as string[]).filter(s => isDomain(s) && s.endsWith(`.${name}`)); };
  const [d, subs, certEnds] = await Promise.all([t('DNS', rr(), old?.dns ?? []), t('CT kayıtları', ct(), old?.subs ?? []), t<number | null>('SSL', certEnd(name), old?.certEnds ?? null)]);
  return { dns: d, subs, certEnds, checkedAt: Date.now(), errors };
}
/** What changed between two looks. Subdomains only ever count as news when they appear. */
export function domainChanges(name: string, a: DomainState | undefined, b: DomainState, now = Date.now()): Hit[] {
  const hit = (key: string, title: string, body: string, severity: 1 | 2 | 3 | 4): Hit => ({ key: `domain:${name}:${key}`, title, body, severity, lat: null, lng: null }); const out: Hit[] = [];
  if (b.certEnds !== null) { const days = Math.floor((b.certEnds - now) / 86_400_000); if (days < 21) out.push(hit(`cert:${b.certEnds}:${days < 0 ? 'x' : days < 7 ? 7 : 21}`, days < 0 ? `${name}: SSL sertifikasının süresi doldu` : `${name}: SSL sertifikası ${days} gün sonra bitiyor`, new Date(b.certEnds).toLocaleDateString('tr-TR'), days < 7 ? 4 : 3)); }
  if (!a) return out;
  const added = b.subs.filter(s => !a.subs.includes(s)); if (added.length) out.push(hit(`subs:${added.join()}`, `${name}: ${added.length} yeni alt alan adı`, added.slice(0, 15).join(', '), 2));
  const plus = b.dns.filter(x => !a.dns.includes(x)); const minus = a.dns.filter(x => !b.dns.includes(x));
  if (plus.length || minus.length) out.push(hit(`dns:${plus.join()}|${minus.join()}`, `${name}: DNS kaydı değişti`, [...plus.map(x => `+ ${x}`), ...minus.map(x => `- ${x}`)].slice(0, 15).join('\n'), 3));
  return out;
}
export async function checkDomain(id: number): Promise<Hit[]> {
  const r = records<DomainRec>('domain').find(x => x.id === id); if (!r) return [];
  const state = await inspect(r.body.name, r.body.state); const hits = domainChanges(r.body.name, r.body.state, state);
  updateRecord(id, { ...r.body, state, changes: [...hits.map(h => ({ ts: Date.now(), text: `${h.title}: ${h.body}` })), ...(r.body.changes ?? [])].slice(0, 50) });
  return hits;
}

// ── vulnerabilities ──
export interface Cve { id: string; title: string; text: string; added: string; exploited: boolean; score: number | null; ransomware: boolean }
export const kev = () => once('kev', 6 * 3_600_000, async () => ((await getJson('https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json')).vulnerabilities as any[]).map((v): Cve => ({ id: v.cveID, title: `${v.vendorProject} ${v.product}: ${v.vulnerabilityName}`, text: v.shortDescription, added: v.dateAdded, exploited: true, score: null, ransomware: v.knownRansomwareCampaignUse === 'Known' })).sort((a, b) => b.added.localeCompare(a.added)));
export const cvesFor = (name: string) => once(`cve:${name}`, 6 * 3_600_000, async (): Promise<Cve[]> => {
  const words = name.toLowerCase().split(/\s+/); const known = (await kev()).filter(c => words.every(w => c.title.toLowerCase().includes(w))); const iso = (t: number) => new Date(t).toISOString().slice(0, 23);
  const j = await getJson(`https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=${encodeURIComponent(name)}&pubStartDate=${iso(Date.now() - 90 * 86_400_000)}&pubEndDate=${iso(Date.now())}&resultsPerPage=100`, { timeoutMs: 30_000 }); const ids = new Set(known.map(k => k.id));
  const nvd = j.vulnerabilities.filter((v: any) => !ids.has(v.cve.id)).map(({ cve }: any): Cve => { const m = cve.metrics ?? {}; const text = cve.descriptions.find((d: any) => d.lang === 'en')?.value ?? ''; return { id: cve.id, title: text.slice(0, 120), text, added: cve.published.slice(0, 10), exploited: false, score: (m.cvssMetricV40 ?? m.cvssMetricV31 ?? m.cvssMetricV30)?.[0]?.cvssData?.baseScore ?? null, ransomware: false }; });
  return [...known, ...nvd.sort((a: Cve, b: Cve) => (b.score ?? 0) - (a.score ?? 0))].slice(0, 60);
});

// ── indicators ──
export type Ioc = { value: string; type: 'ip' | 'domain' | 'hash' | 'unknown' };
/** Accepts the defanged forms reports use: hxxp, [.] and full URLs. */
export function parseIocs(text: string): Ioc[] {
  const clean = text.replace(/\[\.\]|\(\.\)/g, '.').replace(/hxxp/gi, 'http').split(/[\s,;]+/).map(s => s.replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '').replace(/^["'<(]+|["'>).]+$/g, '').toLowerCase()).filter(Boolean);
  return [...new Set(clean)].slice(0, 50).map(v => { const host = /^[\d.]+:\d+$/.test(v) ? v.split(':')[0] : v; return { value: host, type: isIP(host) ? 'ip' : /^(?:[a-f\d]{32}|[a-f\d]{40}|[a-f\d]{64})$/.test(host) ? 'hash' : isDomain(host) ? 'domain' : 'unknown' }; });
}
const badIps = () => once('bad', 15 * 60_000, async () => { const [m, c] = await Promise.allSettled([self('/api/malware'), self('/api/cyber-attacks')]); const out = new Map<string, string>(); if (m.status === 'fulfilled') for (const t of m.value.threats ?? []) out.set(t.ip, t.malware); if (c.status === 'fulfilled') for (const t of c.value.indicators ?? []) out.set(t.ip, t.malware); if (m.status === 'rejected' && c.status === 'rejected') throw new Error('kara listeler okunamadı'); return out; });
export interface Verdict extends Ioc { verdict: 'kötü' | 'dikkat' | 'temiz kayıt' | 'bilinmiyor'; notes: string[] }
async function look(i: Ioc): Promise<Verdict> {
  const notes: string[] = []; let verdict: Verdict['verdict'] = 'bilinmiyor'; if (i.type === 'unknown') return { ...i, verdict, notes: ['tanınmayan biçim'] };
  try {
    if (i.type === 'hash') {
      const kind = { 32: 'md5', 40: 'sha1', 64: 'sha256' }[i.value.length]; const h = await getJson(`https://hashlookup.circl.lu/lookup/${kind}/${i.value}`).catch(e => { if (/404/.test(String(e))) return null; throw e; });
      if (!h) notes.push('bilinen dosyalar arasında yok (tek başına kötü demek değildir)'); else if (h.KnownMalicious) { verdict = 'kötü'; notes.push(String(h.KnownMalicious)); } else { verdict = 'temiz kayıt'; notes.push(`bilinen dosya: ${h.FileName ?? '—'}`); }
      return { ...i, verdict, notes };
    }
    const ips = i.type === 'ip' ? [i.value] : await dns.resolve4(i.value).catch(() => []); if (i.type === 'domain') notes.push(ips.length ? `→ ${ips.join(', ')}` : 'DNS kaydı yok');
    const bad = await badIps(); for (const ip of ips) if (bad.has(ip)) { verdict = 'kötü'; notes.push(`C2 listesinde: ${bad.get(ip)}`); }
    if (ips[0]) { const s = await getJson(`https://internetdb.shodan.io/${ips[0]}`).catch(() => null); if (s?.ports) { notes.push(`açık portlar: ${s.ports.slice(0, 12).join(', ')}`); if (s.vulns?.length) { notes.push(`${s.vulns.length} CVE`); if (verdict !== 'kötü') verdict = 'dikkat'; } } }
  } catch (e) { notes.push(`sorgu hatası: ${e instanceof Error ? e.message : e}`); }
  return { ...i, verdict, notes };
}
export async function lookAll(text: string): Promise<Verdict[]> { const list = parseIocs(text); const out: Verdict[] = []; for (let n = 0; n < list.length; n += 5) out.push(...await Promise.all(list.slice(n, n + 5).map(look))); return out; }

// ── sanctions: EU and UN beside the OFAC list OSIRIS already has ──
export function csvRows(text: string): string[][] {
  const rows: string[][] = [[]]; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) { const c = text[i]; if (q) { if (c !== '"') f += c; else if (text[i + 1] === '"') { f += c; i++; } else q = false; } else if (c === '"') q = true; else if (c === ',') { rows.at(-1)!.push(f); f = ''; } else if (c === '\n') { rows.at(-1)!.push(f); f = ''; rows.push([]); } else if (c !== '\r') f += c; }
  rows.at(-1)!.push(f); return rows.filter(r => r.length > 1);
}
const listOf = (id: string) => once(`list:${id}`, 24 * 3_600_000, async () => { const [h, ...rows] = csvRows(await getText(`https://data.opensanctions.org/datasets/latest/${id}/targets.simple.csv`, { timeoutMs: 40_000 })); const at = (c: string) => h.indexOf(c); return rows.map(r => ({ name: r[at('name')], schema: r[at('schema')], countries: r[at('countries')], sanctions: r[at('sanctions')], keys: [r[at('name')], ...r[at('aliases')].split(';')].map(normName) })); });
export async function sanctions(q: string) {
  const n = normName(q); if (n.length < 4) throw new Error('en az 4 harf');
  const [us, eu, un] = await Promise.allSettled([search(q, { limit: 25 }), listOf('eu_fsf'), listOf('un_sc_sanctions')]); const errors: string[] = [];
  const from = (list: string, r: PromiseSettledResult<Awaited<ReturnType<typeof listOf>>>) => { if (r.status === 'rejected') { errors.push(list); return []; } return r.value.filter(e => e.keys.some(k => k.includes(n))).slice(0, 25).map(e => ({ list, name: e.name, schema: e.schema, countries: e.countries, sanctions: e.sanctions })); };
  if (us.status === 'rejected') errors.push('ABD OFAC');
  return { matches: [...(us.status === 'fulfilled' ? us.value.map(e => ({ list: 'ABD OFAC', name: e.name, schema: e.schema, countries: e.countries.join(';'), sanctions: e.sanctions })) : []), ...from('AB', eu), ...from('BM', un)], errors };
}

// ── relations ──
export interface Graph { nodes: { id: string; type: string }[]; links: { source: string; target: string; label: string }[] }
export async function relations(raw: string): Promise<Graph> {
  const q = raw.trim().toLowerCase(); const nodes = new Map<string, string>(); const links: Graph['links'] = []; const add = (id: string, type: string, from?: string, label = '') => { if (!id) return; if (!nodes.has(id)) nodes.set(id, type); if (from && from !== id) links.push({ source: from, target: id, label }); };
  const ipInfo = async (ip: string) => { add(ip, 'ip'); const [s, geo, bad] = await Promise.allSettled([getJson(`https://internetdb.shodan.io/${ip}`), self(`/api/osint/ip?ip=${ip}`), badIps()]); if (s.status === 'fulfilled') { for (const h of (s.value.hostnames ?? []).slice(0, 12)) add(h, 'domain', ip, 'ters DNS'); } if (geo.status === 'fulfilled') { const g = geo.value; const org = g.org || g.isp || g.geo?.org || g.geolocation?.org; if (org) add(String(org), 'company', ip, 'işleten'); } if (bad.status === 'fulfilled' && bad.value.has(ip)) add(bad.value.get(ip)!, 'threat', ip, 'C2 listesi'); };
  if (isIP(q)) await ipInfo(q);
  else if (isDomain(q)) {
    add(q, 'domain'); const [a, ns, mx, rdap, ct] = await Promise.allSettled([dns.resolve4(q), dns.resolveNs(q), dns.resolveMx(q), getJson(`https://rdap.org/domain/${q}`), self(`/api/osint/certs?domain=${q}`)]);
    if (ns.status === 'fulfilled') ns.value.forEach(x => add(x, 'ns', q, 'NS')); if (mx.status === 'fulfilled') mx.value.forEach(x => add(x.exchange, 'mail', q, 'MX'));
    if (rdap.status === 'fulfilled') for (const e of rdap.value.entities ?? []) { const fn = e.vcardArray?.[1]?.find((v: any) => v[0] === 'fn')?.[3]; if (fn) add(fn, 'company', q, (e.roles ?? []).join(', ')); }
    if (ct.status === 'fulfilled') for (const s of (ct.value.subdomains ?? []).slice(0, 30)) add(s, 'domain', q, 'alt alan'); if (a.status === 'fulfilled') { for (const ip of a.value.slice(0, 4)) { add(ip, 'ip', q, 'A'); await ipInfo(ip); } }
  } else { add(raw.trim(), 'company'); for (const m of (await sanctions(raw)).matches.slice(0, 20)) { add(m.name, 'threat', raw.trim(), `${m.list} yaptırım`); for (const c of (m.countries || '').split(';').filter(Boolean).slice(0, 2)) add(c.toUpperCase(), 'country', m.name, 'ülke'); } }
  return { nodes: [...nodes].map(([id, type]) => ({ id, type })), links };
}
