/** Where an alarm goes besides the panel. Every address and secret comes from the environment, none from the page. */
import type { MqttClient } from 'mqtt';
import type { Alarm, Channel, Settings } from '../types';
import { get } from './net';

const env = (k: string) => process.env[k]?.trim() || '';
export const channelReady = (): Record<Channel, boolean> => ({
  telegram: !!(env('TELEGRAM_BOT_TOKEN') && env('TELEGRAM_CHAT_ID')), discord: /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\//.test(env('DISCORD_WEBHOOK_URL')),
  email: !!(env('SMTP_URL') && env('ALERT_EMAIL_TO')), mqtt: !!env('MQTT_URL'),
});
type Msg = Pick<Alarm, 'title' | 'body' | 'lat' | 'lng' | 'severity' | 'ts'>;
export const textOf = (a: Msg) => [`${['ℹ️', '🔵', '🟡', '🟠', '🔴'][a.severity]} ${a.title}`, a.body, a.lat !== null && a.lng !== null ? `https://www.openstreetmap.org/?mlat=${a.lat}&mlon=${a.lng}#map=8/${a.lat}/${a.lng}` : ''].filter(Boolean).join('\n');

const g = globalThis as unknown as { __opsMqtt?: Promise<MqttClient> };
export function mqttClient(): Promise<MqttClient> {
  return (g.__opsMqtt ??= (async () => {
    const mqtt = await import('mqtt');
    const c = await mqtt.connectAsync(env('MQTT_URL'), { username: env('MQTT_USERNAME') || undefined, password: env('MQTT_PASSWORD') || undefined, connectTimeout: 8000, will: { topic: 'osiris/status', payload: Buffer.from('offline'), retain: true, qos: 0 } });
    c.on('error', () => {});
    const device = { identifiers: ['osiris_ops'], name: 'OSIRIS Ops' };
    // Home Assistant finds these by itself.
    await c.publishAsync('homeassistant/sensor/osiris_ops/alarm/config', JSON.stringify({ name: 'Son alarm', unique_id: 'osiris_ops_alarm', state_topic: 'osiris/alarm', value_template: '{{ value_json.title[:250] }}', json_attributes_topic: 'osiris/alarm', availability_topic: 'osiris/status', device }), { retain: true });
    await c.publishAsync('osiris/status', 'online', { retain: true });
    return c;
  })().catch(e => { g.__opsMqtt = undefined; throw e; }));
}

const SEND: Record<Channel, (a: Msg) => Promise<unknown>> = {
  telegram: a => get(`https://api.telegram.org/bot${env('TELEGRAM_BOT_TOKEN')}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: env('TELEGRAM_CHAT_ID'), text: textOf(a).slice(0, 4000) }) }),
  discord: a => get(env('DISCORD_WEBHOOK_URL'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: textOf(a).slice(0, 1900), allowed_mentions: { parse: [] } }) }),
  email: async a => { const m = await import('nodemailer'); const t = m.createTransport(env('SMTP_URL'), { from: env('ALERT_EMAIL_FROM') || env('ALERT_EMAIL_TO') }); await t.sendMail({ to: env('ALERT_EMAIL_TO'), subject: `OSIRIS: ${a.title.replace(/\s+/g, ' ').slice(0, 150)}`, text: textOf(a) }); },
  mqtt: async a => (await mqttClient()).publishAsync('osiris/alarm', JSON.stringify(a), { retain: true }),
};
export async function send(channels: Channel[], a: Msg): Promise<{ channel: Channel; ok: boolean; error?: string }[]> {
  const ready = channelReady();
  return Promise.all(channels.map(async channel => {
    if (!ready[channel]) return { channel, ok: false, error: 'yapılandırılmamış' };
    // The error's own text may hold the request URL, and with it a token.
    try { await SEND[channel](a); return { channel, ok: true }; } catch (e) { const m = e instanceof Error ? e.message : ''; return { channel, ok: false, error: /^HTTP \d+$/.test(m) ? m : 'gönderilemedi' }; }
  }));
}
/** Quiet hours may run past midnight. */
export function isQuiet(s: Pick<Settings, 'quietFrom' | 'quietTo'>, at = new Date()): boolean {
  const mins = (t: string) => { const m = /^(\d\d):(\d\d)$/.exec(t); return m ? +m[1] * 60 + +m[2] : null; };
  const a = mins(s.quietFrom); const b = mins(s.quietTo); if (a === null || b === null || a === b) return false;
  const n = at.getHours() * 60 + at.getMinutes();
  return a < b ? n >= a && n < b : n >= a || n < b;
}
