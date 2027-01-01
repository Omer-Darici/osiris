/** Prepares .env.local once: the recon service's key, and every optional setting listed. Never changes a line already there. */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const file = '.env.local'; const old = existsSync(file) ? readFileSync(file, 'utf8') : ''; const has = k => new RegExp(`^${k}=`, 'm').test(old);
const wanted = [['SCANNER_URL', 'http://127.0.0.1:4100'], ['SCANNER_KEY', randomBytes(32).toString('hex')], ['RECON_ALLOW', ''], ['AIS_API_KEY', ''], ['OLLAMA_MODEL', ''], ['GEMINI_API_KEY_1', ''], ['TELEGRAM_BOT_TOKEN', ''], ['TELEGRAM_CHAT_ID', ''], ['DISCORD_WEBHOOK_URL', ''], ['SMTP_URL', ''], ['ALERT_EMAIL_TO', ''], ['MQTT_URL', '']];
const add = wanted.filter(([k]) => !has(k)).map(([k, v]) => `${k}=${v}`);
if (add.length) writeFileSync(file, `${old}${old && !old.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n`);
console.log(add.length ? `${file}: ${add.length} ayar eklendi` : `${file} hazır`);
