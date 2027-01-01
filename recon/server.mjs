/**
 * OSIRIS recon service: the scanner backend the RECON panel calls.
 *
 * It only looks at systems you have said you may test. RECON_ALLOW lists them
 * (domains cover their subdomains; addresses and IPv4 CIDR ranges also work),
 * and it starts out empty. What comes from public records (WHOIS, certificate
 * logs, geolocation) is open to any name, since it never touches the target.
 * No dependencies; listens on this machine unless RECON_HOST says otherwise.
 */
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { pathToFileURL } from 'node:url';

const PASSIVE = new Set(['whois', 'subdomains', 'geoloc']);
const PORTS = { 21: 'ftp', 22: 'ssh', 23: 'telnet', 25: 'smtp', 53: 'dns', 80: 'http', 110: 'pop3', 143: 'imap', 443: 'https', 445: 'smb', 465: 'smtps', 587: 'submission', 993: 'imaps', 995: 'pop3s', 1433: 'mssql', 3000: 'http-alt', 3306: 'mysql', 3389: 'rdp', 5432: 'postgresql', 5900: 'vnc', 6379: 'redis', 8080: 'http-proxy', 8443: 'https-alt', 9200: 'elasticsearch', 27017: 'mongodb' };
const v4 = ip => ip.split('.').reduce((n, o) => n * 256 + +o, 0);
const inCidr = (ip, cidr) => { const [base, bits] = cidr.split('/'); if (isIP(ip) !== 4 || isIP(base) !== 4 || !(+bits >= 0 && +bits <= 32)) return false; const size = 2 ** (32 - bits); return Math.floor(v4(ip) / size) === Math.floor(v4(base) / size); };
/** Private, loopback, link-local and other ranges that are never the public internet. */
export const isPrivate = ip => isIP(ip) === 4 ? ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/3'].some(c => inCidr(ip, c)) : !/^[23]/.test(ip);
export const allowed = (target, list) => list.some(a => a.includes('/') ? inCidr(target, a) : isIP(a) ? a === target : target === a || target.endsWith(`.${a}`));
export const cleanTarget = raw => { const t = String(raw ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, ''); return isIP(t) || /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(t) ? t : null; };

const json = async (url, ms = 12_000) => { const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { 'User-Agent': 'osiris-recon/1.0' } }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
/** One address, resolved once, used for every connection of the scan. */
async function pin(target, list) { const ip = isIP(target) ? target : (await dns.lookup(target)).address; if (isPrivate(ip) && !allowed(ip, list)) throw Object.assign(new Error('Hedef özel bir ağ adresine çözülüyor; o adresi de RECON_ALLOW listesine ekleyin'), { status: 403 }); return ip; }
const probe = (ip, port, ms = 1500) => new Promise(res => { const s = connect({ host: ip, port, timeout: ms }); let banner = ''; const end = open => { s.destroy(); res(open ? { port, service: PORTS[port] ?? 'unknown', state: 'open', banner: banner.replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, 160) } : null); }; s.on('connect', () => { s.on('data', d => { banner += d; end(true); }); setTimeout(() => end(true), 500); }); s.on('timeout', () => end(false)); s.on('error', () => end(false)); });
const page = (ip, host, secure) => new Promise((res, rej) => { const r = (secure ? httpsRequest : httpRequest)({ host: ip, port: secure ? 443 : 80, path: '/', servername: isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: 8000, headers: { Host: host, 'User-Agent': 'osiris-recon/1.0', Accept: 'text/html' } }, m => { let body = ''; m.setEncoding('utf8'); m.on('data', d => { body += d; if (body.length > 300_000) m.destroy(); }); const done = () => res({ status: m.statusCode, headers: m.headers, body }); m.on('end', done); m.on('close', done); m.on('error', done); }); r.on('timeout', () => r.destroy(new Error('zaman aşımı'))); r.on('error', rej); r.end(); });
const site = async (ip, host) => { try { return { ...await page(ip, host, true), scheme: 'https' }; } catch { return { ...await page(ip, host, false), scheme: 'http' }; } };
const WANT = { 'strict-transport-security': 'HSTS yok: bağlantı HTTP’ye düşürülebilir', 'content-security-policy': 'CSP yok: XSS etkisi sınırlandırılmıyor', 'x-content-type-options': 'X-Content-Type-Options yok', 'x-frame-options': 'X-Frame-Options yok: clickjacking', 'referrer-policy': 'Referrer-Policy yok', 'permissions-policy': 'Permissions-Policy yok' };
const grade = n => ['F', 'E', 'D', 'C', 'B', 'A', 'A+'][n];
const tlsInfo = (ip, host) => new Promise((res, rej) => { const s = tlsConnect({ host: ip, port: 443, servername: isIP(host) ? undefined : host, rejectUnauthorized: false, timeout: 8000 }, () => { const c = s.getPeerCertificate(); const out = { subject: c.subject?.CN, issuer: c.issuer?.O ?? c.issuer?.CN, valid_from: c.valid_from, valid_to: c.valid_to, days_remaining: Math.floor((Date.parse(c.valid_to) - Date.now()) / 86_400_000), protocol: s.getProtocol(), cipher: s.getCipher()?.name, trusted: s.authorized, trust_error: s.authorizationError ? String(s.authorizationError) : null, san: c.subjectaltname?.split(', ').slice(0, 30) }; s.destroy(); res(out); }); s.on('error', rej); s.on('timeout', () => s.destroy(new Error('zaman aşımı'))); });
const TECH = [['WordPress', /wp-content|wp-includes/i], ['Next.js', /\/_next\/static|__NEXT_DATA__/], ['Nuxt', /__NUXT__|\/_nuxt\//], ['React', /data-reactroot|react-dom/i], ['Vue', /data-v-[\da-f]{8}|vue(?:\.min)?\.js/i], ['Angular', /ng-version=/], ['jQuery', /jquery[.-]/i], ['Bootstrap', /bootstrap(?:\.min)?\.(?:css|js)/i], ['Shopify', /cdn\.shopify\.com/], ['Wix', /static\.wixstatic\.com/], ['Drupal', /drupal-settings-json|\/sites\/default\/files/i], ['Joomla', /\/media\/jui\/|content="Joomla/i], ['Google Analytics', /googletagmanager\.com|google-analytics\.com/], ['Laravel', /laravel_session/i]];

const SCANS = {
  async quick(t, ip) { const open = []; const ports = Object.keys(PORTS).map(Number); for (let i = 0; i < ports.length; i += 8) open.push(...(await Promise.all(ports.slice(i, i + 8).map(p => probe(ip, p)))).filter(Boolean)); return { ip, open_ports: open, scanned: ports.length }; },
  ssl: (t, ip) => tlsInfo(ip, t),
  async headers(t, ip) { const r = await site(ip, t); const missing = Object.entries(WANT).filter(([h]) => !r.headers[h]); return { scheme: r.scheme, status: r.status, grade: grade(6 - missing.length), missing: missing.map(([, m]) => m), server: r.headers.server ?? null, headers: r.headers }; },
  async rdns(t, ip) { return { ip, hostnames: await dns.reverse(ip).catch(() => []) }; },
  async tech(t, ip) { const r = await site(ip, t); const text = r.body + JSON.stringify(r.headers); return { scheme: r.scheme, technologies: TECH.filter(([, re]) => re.test(text)).map(([n]) => n), server: r.headers.server ?? null, powered_by: r.headers['x-powered-by'] ?? null, generator: r.body.match(/<meta[^>]+name="generator"[^>]+content="([^"]{1,120})"/i)?.[1] ?? null, title: r.body.match(/<title[^>]*>([^<]{1,200})/i)?.[1]?.trim() ?? null }; },
  async whois(t) { const r = await json(`https://rdap.org/${isIP(t) ? 'ip' : 'domain'}/${t}`); const when = a => r.events?.find(e => e.eventAction === a)?.eventDate; return { domain_name: r.ldhName ?? r.handle, registrar: r.entities?.find(e => e.roles?.includes('registrar'))?.vcardArray?.[1]?.find(v => v[0] === 'fn')?.[3] ?? null, creation_date: when('registration'), expiration_date: when('expiration'), updated_date: when('last changed'), status: r.status, name_servers: r.nameservers?.map(n => n.ldhName) }; },
  async subdomains(t) { const rows = await json(`https://crt.sh/?q=${encodeURIComponent(`%.${t}`)}&output=json`, 14_000); const all = new Set(rows.flatMap(r => r.name_value.split('\n')).map(n => n.replace(/^\*\./, '').toLowerCase()).filter(n => n.endsWith(`.${t}`))); return { total: all.size, subdomains: [...all].sort().slice(0, 500) }; },
  async geoloc(t) { const ip = isIP(t) ? t : (await dns.lookup(t)).address; if (isPrivate(ip)) throw Object.assign(new Error('özel adres'), { status: 403 }); return json(`http://ip-api.com/json/${ip}?fields=status,country,regionName,city,lat,lon,isp,org,as,query`); },
  async vuln(t, ip) {
    const [idb, head, cert, old] = await Promise.allSettled([json(`https://internetdb.shodan.io/${ip}`), SCANS.headers(t, ip), tlsInfo(ip, t), Promise.all([21, 23, 445, 3389, 5900, 6379, 9200, 27017].map(p => probe(ip, p)))]); const out = []; const add = (id, severity, description, cvss) => out.push({ id, severity, description, cvss, type: id.startsWith('CVE') ? 'cve' : 'config', is_exploit: false });
    if (idb.status === 'fulfilled') { const ids = (idb.value.vulns ?? []).slice(0, 25); for (const [i, r] of (await Promise.allSettled(ids.map(id => json(`https://cvedb.shodan.io/cve/${id}`)))).entries()) { const c = r.status === 'fulfilled' ? r.value : {}; add(ids[i], c.cvss >= 9 ? 'CRITICAL' : c.cvss >= 7 ? 'HIGH' : 'MEDIUM', `${c.summary ?? ''} (sürüm bilgisinden çıkarım, doğrulanmadı)`, c.cvss); } }
    if (head.status === 'fulfilled') { for (const m of head.value.missing) add('HEADER', 'LOW', m); if (head.value.scheme === 'http') add('NO-HTTPS', 'HIGH', 'Site HTTPS üzerinden yanıt vermiyor'); }
    if (cert.status === 'fulfilled') { const c = cert.value; if (!c.trusted) add('TLS-TRUST', 'HIGH', `Sertifika güvenilir değil: ${c.trust_error}`); if (c.days_remaining < 21) add('TLS-EXPIRY', c.days_remaining < 7 ? 'HIGH' : 'MEDIUM', `Sertifika ${c.days_remaining} gün sonra bitiyor`); if (/TLSv1(\.1)?$/.test(c.protocol ?? '')) add('TLS-OLD', 'HIGH', `Eski protokol: ${c.protocol}`); }
    if (old.status === 'fulfilled') for (const p of old.value.filter(Boolean)) add(`PORT-${p.port}`, 'HIGH', `${p.service} internete açık`);
    const rank = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']; out.sort((a, b) => rank.indexOf(a.severity) - rank.indexOf(b.severity)); return { ip, vulnerabilities: out, risk_level: out[0]?.severity ?? 'NONE', note: 'Zafiyet denenmedi; açık kayıtlar ve yapılandırma okundu' };
  },
};

export function createRecon({ key, allow = [] }) {
  const ok = k => { const a = Buffer.from(String(k ?? '')); const b = Buffer.from(key); return a.length === b.length && timingSafeEqual(a, b); }; let active = 0;
  return createServer(async (req, res) => {
    const say = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); }; const url = new URL(req.url, 'http://x'); if (url.pathname === '/health') return say(200, { ok: true, allowed: allow.length });
    const type = url.pathname.match(/^\/scan\/(\w+)$/)?.[1]; if (req.method !== 'GET' || !type || !Object.hasOwn(SCANS, type)) return say(404, { error: 'Bilinmeyen tarama' }); if (!ok(url.searchParams.get('key'))) return say(401, { error: 'Anahtar hatalı' });
    const target = cleanTarget(url.searchParams.get('target')); if (!target) return say(400, { error: 'Geçersiz hedef' });
    if (!PASSIVE.has(type) && !allowed(target, allow)) return say(403, { error: 'Hedef izin listesinde değil', hint: `Yalnızca sahibi olduğunuz veya test izniniz olan sistemler taranabilir. İzniniz varsa .env.local içindeki RECON_ALLOW değerine ekleyin: ${target}` });
    if (active >= 3) return say(429, { error: 'Aynı anda en çok 3 tarama' }); active++;
    try { say(200, { target, scan_type: type, ...await SCANS[type](target, PASSIVE.has(type) ? null : await pin(target, allow)), timestamp: new Date().toISOString() }); } catch (e) { say(e.status ?? 502, { target, error: e.message }); } finally { active--; }
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.SCANNER_KEY?.trim(); if (!key || key.length < 16) { console.error('SCANNER_KEY gerekli (npm run setup oluşturur)'); process.exit(1); }
  const allow = (process.env.RECON_ALLOW ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean); const host = process.env.RECON_HOST || '127.0.0.1'; const port = Number(process.env.RECON_PORT) || 4100;
  createRecon({ key, allow }).listen(port, host, () => console.log(`[RECON] http://${host}:${port} · izinli hedef: ${allow.length ? allow.join(', ') : 'yok (yalnızca pasif taramalar)'}`));
}
