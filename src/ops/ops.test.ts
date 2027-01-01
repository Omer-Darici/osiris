import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Item, Rule, Track } from './types';
import { cell, parseCsv, toCsv, toKml } from './files';
import { denied } from './server/access';
import { evaluate, matchRule } from './server/alarms';
import { brier, clusterNews, correlate, darkShips, isLoitering, unusual } from './server/analytics';
import { cleanRule, handle } from './server/api';
import { alarms, db, openDb, saveRule, records, saveEvents, eventsBetween, saveNews, saveSnapshot, searchNews, snapshotAt, trackHistory, useDb } from './server/db';
import { isQuiet } from './server/notify';
import { csvRows, domainChanges, parseIocs } from './server/osint';
import { checkPlugin, mapPlugin } from './server/plugins';
import { jammingCells, weatherRisk } from './server/sources';
import { tr } from './ui/i18n';
import { allowed, cleanTarget, isPrivate } from '../../recon/server.mjs';

const now = Date.now();
const item = (p: Partial<Item>): Item => ({ id: 'a', kind: 'quake', ts: now, lat: 39, lng: 35, title: 'x', severity: 2, source: 't', ...p });
const track = (p: Partial<Track>): Track => ({ id: 'abc123', label: 'THY1', kind: 'aircraft', lat: 39, lng: 35, alt: 9000, speed: 400, heading: 90, category: 'commercial', model: 'A320', registration: 'TC-ABC', squawk: '1000', ...p });
const rule = (p: Partial<Rule>): Rule => ({ id: 1, name: 'r', kind: 'quake', enabled: true, cooldownMin: 60, channels: [], params: {}, ...p });

describe('access', () => {
  const req = (h: Record<string, string>) => new Request('http://x/api/ops/status', { headers: h });
  afterEach(() => vi.unstubAllEnvs());
  it('answers this machine only when no token is set', () => {
    vi.stubEnv('OPS_TOKEN', '');
    expect(denied(req({ host: 'localhost:3000' }))).toBeNull();
    expect(denied(req({ host: '192.168.1.5:3000' }))?.status).toBe(403);
    expect(denied(req({ host: 'localhost:3000', origin: 'https://evil.example' }))?.status).toBe(403);
    expect(denied(req({ host: 'localhost:3000', 'sec-fetch-site': 'cross-site' }))?.status).toBe(403);
  });
  it('does not trust the Host header on a server the network can reach', () => {
    vi.stubEnv('OPS_TOKEN', ''); vi.stubEnv('OPS_REMOTE', '1');
    expect(denied(req({ host: 'localhost:3000' }))?.status).toBe(403);
    vi.stubEnv('OPS_TOKEN', 'gizli');
    expect(denied(req({ host: 'osiris.lan' }))?.status).toBe(401);
    expect(denied(req({ host: 'osiris.lan', 'x-ops-token': 'gizli' }))).toBeNull();
  });
});

describe('recon', () => {
  it('scans only what is allowed', () => {
    expect(allowed('www.ornek.com', ['ornek.com'])).toBe(true);
    expect(allowed('kotuornek.com', ['ornek.com'])).toBe(false);
    expect(allowed('10.0.0.7', ['10.0.0.0/24'])).toBe(true);
    expect(allowed('10.0.1.7', ['10.0.0.0/24'])).toBe(false);
    expect(isPrivate('192.168.1.1')).toBe(true); expect(isPrivate('8.8.8.8')).toBe(false);
    expect(cleanTarget('https://Ornek.com/yol?x=1')).toBe('ornek.com');
  });
});

describe('rules', () => {
  it('matches quakes by size and distance', () => {
    const r = rule({ params: { minMag: 4, lat: 39, lng: 35, radiusKm: 100 } });
    expect(matchRule(r, { items: [item({ mag: 4.5 })] }).hits).toHaveLength(1);
    expect(matchRule(r, { items: [item({ mag: 3.9 })] }).hits).toHaveLength(0);
    expect(matchRule(r, { items: [item({ mag: 6, lat: 10 })] }).hits).toHaveLength(0);
  });
  it('sees emergency squawks', () => expect(matchRule(rule({ kind: 'squawk' }), { tracks: [track({ squawk: '7700' }), track({ id: 'b' })] }).hits).toHaveLength(1));
  it('tells entering a zone from being in it', () => {
    const r = rule({ kind: 'zone', params: { target: 'any', polygon: [[34, 38], [36, 38], [36, 40], [34, 40]] } });
    expect(matchRule(r, { tracks: [track({})] }, new Set()).hits).toHaveLength(1);
    expect(matchRule(r, { tracks: [track({})] }, new Set(['abc123'])).hits).toHaveLength(0);
  });
  it('refuses a broken rule', () => { expect(() => cleanRule({ kind: 'yok' })).toThrow(); expect(() => cleanRule({ kind: 'keyword', params: { words: [] } })).toThrow(); });
  it('knows quiet hours across midnight', () => {
    const s = { quietFrom: '23:00', quietTo: '07:00' }; const at = (h: number) => new Date(2026, 0, 1, h);
    expect(isQuiet(s, at(2))).toBe(true); expect(isQuiet(s, at(12))).toBe(false); expect(isQuiet({ quietFrom: '', quietTo: '' }, at(2))).toBe(false);
  });
});

describe('analysis', () => {
  it('finds a circling aircraft and not a passing one', () => {
    const path = (f: (i: number) => Partial<Track>) => Array.from({ length: 12 }, (_, i) => ({ ts: now + i * 600_000, track: track(f(i)) }));
    expect(isLoitering(path(i => ({ lat: 39 + 0.1 * Math.sin(i * 1.3), lng: 35 + 0.1 * Math.cos(i * 1.3) })))).toBe(true);
    expect(isLoitering(path(i => ({ lng: 30 + i })))).toBe(false);
  });
  it('pairs different kinds of event only', () => {
    expect(correlate([item({}), item({ id: 'b', kind: 'tsunami' })])).toHaveLength(1);
    expect(correlate([item({}), item({ id: 'b' })])).toHaveLength(0);
  });
  it('calls nothing unusual on a short or flat record', () => { expect(unusual([1, 2], 50)).toBeNull(); expect(unusual(Array.from({ length: 40 }, (_, i) => 10 + (i % 3)), 60)).toBeGreaterThan(3); });
  it('scores forecasts', () => { expect(brier([])).toBeNull(); expect(brier([{ p: 1, outcome: true }, { p: 0.5, outcome: false }])).toBeCloseTo(0.125); });
  it('joins one story told twice', () => {
    const n = (id: string, source: string, title: string) => ({ id, ts: now, title, body: '', source, url: `https://${id}.example` });
    expect(clusterNews([n('a', 'BBC', 'Strong earthquake strikes western Turkey tonight'), n('b', 'AA', 'Strong earthquake strikes western Turkey'), n('c', 'AA', 'Central bank holds rates steady')])).toHaveLength(2);
  });
  it('needs a ship to have been moving at sea to call it dark', () => expect(darkShips([], [track({ kind: 'ship' })])).toHaveLength(0));
  it('grades weather by threshold', () => { expect(weatherRisk({ gust: 10, rain: 0, snow: 0, max: 20, min: 10 }).why).toHaveLength(0); expect(weatherRisk({ gust: 130, rain: 0, snow: 0, max: 20, min: 10 }).severity).toBeGreaterThanOrEqual(3); });
  it('needs several aircraft before it suspects jamming', () => expect(jammingCells([{ lat: 35, lon: 33, nac_p: 0, alt_baro: 30000, hex: 'a' }])).toHaveLength(0));
});

describe('files', () => {
  it('reads CSV with Turkish headings, quotes and decimal commas', () => {
    const fc = parseCsv('ad;enlem;boylam\n"Kara;köy";41,02;28,97\nboş;;\n'); expect(fc.features).toHaveLength(1);
    expect(fc.features[0].geometry.coordinates).toEqual([28.97, 41.02]); expect(fc.features[0].properties.ad).toBe('Kara;köy');
  });
  it('writes cells a spreadsheet will not run', () => { expect(cell('=1+1')).toBe("'=1+1"); expect(cell(-5.2)).toBe('-5.2'); expect(cell('a,"b"')).toBe('"a,""b"""'); });
  it('escapes names in KML', () => { const fc = { type: 'FeatureCollection' as const, features: [{ type: 'Feature' as const, geometry: { type: 'Point', coordinates: [1, 2] }, properties: { title: '<b>&' } }] }; expect(toKml(fc)).not.toContain('<b>'); expect(toCsv(fc)).toContain('lat,lng'); });
});

describe('research', () => {
  it('reads defanged indicators once each', () => { const l = parseIocs('hxxp://kotu[.]example/x 1.2.3[.]4 1.2.3.4 d41d8cd98f00b204e9800998ecf8427e'); expect(l.map(i => i.type).sort()).toEqual(['domain', 'hash', 'ip']); });
  it('reports new subdomains but not on the first look', () => {
    const s = (subs: string[]) => ({ dns: ['1.1.1.1'], subs, certEnds: now + 90 * 86_400_000, checkedAt: now, errors: [] });
    expect(domainChanges('a.com', undefined, s(['x.a.com']))).toHaveLength(0); expect(domainChanges('a.com', s([]), s(['x.a.com']))).toHaveLength(1);
  });
  it('reads quoted CSV rows', () => expect(csvRows('a,"b,""c"""\nd,e')).toEqual([['a', 'b,"c"'], ['d', 'e']]));
});

describe('plugins', () => {
  it('runs the example that ships with the project', async () => {
    const { readFileSync } = await import('node:fs'); const p = checkPlugin(JSON.parse(readFileSync('plugins/example.json.disabled', 'utf8')));
    expect(mapPlugin(p, { type: 'FeatureCollection', features: [] })).toEqual([]); expect(() => checkPlugin({ ...p, url: 'file:///etc/passwd' })).toThrow();
  });
});

describe('translation', () => {
  it('keeps the original letter case and leaves the rest alone', () => { expect(tr('MARKETS')).toBe('PİYASALAR'); expect(tr(' Markets ')).toBe(' Piyasalar '); expect(tr('M 5.1 earthquake near Izmir')).toBeUndefined(); });
});

describe('record', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ops-')); useDb(openDb(join(dir, 't.db'))); });
  afterEach(() => { db().close(); useDb(undefined); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  it('keeps events, tracks and news', () => {
    saveEvents([item({ mag: 5 })], now); expect(eventsBetween(now - 1000, now + 1000)).toHaveLength(1);
    saveSnapshot('aircraft', [track({})], now); expect(snapshotAt('aircraft', now)?.tracks[0].label).toBe('THY1'); expect(trackHistory('aircraft', 'abc123', now - 1000, now + 1000)).toHaveLength(1);
    saveNews([{ id: 'n', ts: now, title: 'İzmir limanında yangın', body: '', source: 'AA', url: 'https://a.example' }]); expect(searchNews('liman')).toHaveLength(1); expect(searchNews('"); DROP')).toHaveLength(0);
  });
  it('raises an alarm once, keeps quiet for the same quake, and obeys a switched-off rule', async () => {
    const id = saveRule({ name: 'M4', kind: 'quake', enabled: true, cooldownMin: 60, channels: [], params: { minMag: 4 } }); const q = { items: [item({ mag: 5, title: 'M5.0 deneme' })] };
    await evaluate(q, now); await evaluate(q, now + 1000); expect(alarms().map(x => x.title)).toEqual(['M5.0 deneme']);
    saveRule({ id, name: 'M4', kind: 'quake', enabled: false, cooldownMin: 60, channels: [], params: { minMag: 4 } }); await evaluate({ items: [item({ id: 'yeni', mag: 6 })] }, now + 2 * 3_600_000); expect(alarms()).toHaveLength(1);
  });
  it('raises an alarm when an aircraft enters a zone between two looks', async () => {
    saveRule({ name: 'bölge', kind: 'zone', enabled: true, cooldownMin: 1, channels: [], params: { target: 'aircraft', lat: 39, lng: 35, radiusKm: 100 } });
    await evaluate({ tracks: [track({ id: 'uzak01', lat: 10 })] }, now); expect(alarms()).toHaveLength(0); await evaluate({ tracks: [track({ id: 'uzak01' })] }, now + 300_000); expect(alarms()).toHaveLength(1);
  });
  it('makes a case over the API and removes its entries with it', async () => {
    vi.stubEnv('OPS_TOKEN', ''); vi.stubEnv('OPS_REMOTE', ''); vi.stubEnv('OPS_COLLECTOR', 'off');
    const post = (path: string[], body: unknown, method = 'POST') => handle(new Request(`http://localhost/api/ops/${path.join('/')}`, { method, headers: { host: 'localhost' }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) }), path);
    const { id } = await (await post(['records', 'case'], { name: 'Deneme' })).json(); expect((await post(['records', 'entry'], { parent: id, text: 'not' })).status).toBe(200); expect((await post(['records', 'entry'], { parent: 999, text: 'x' })).status).toBe(404);
    await post(['records', String(id)], null, 'DELETE'); expect(records('entry', id)).toHaveLength(0); vi.unstubAllEnvs();
  });
});
