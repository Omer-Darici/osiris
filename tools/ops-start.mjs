/** Runs OSIRIS and its recon service together, on this machine only. `--dev` for the development server; `--lan` to answer the local network, where the Ops Center asks for OPS_TOKEN. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
await import('./ops-setup.mjs');
const dev = process.argv.includes('--dev'); const lan = process.argv.includes('--lan'); if (!dev && !existsSync('.next/BUILD_ID')) { console.error('Önce derleyin: npm run build'); process.exit(1); }
if (dev) await import('./prepare-map-worker.mjs');
const port = process.env.PORT || '3000'; const node = (args) => spawn(process.execPath, args, { stdio: 'inherit', env: { ...process.env, PORT: port, ...(lan ? { OPS_REMOTE: '1' } : {}) } });
const kids = [node(['--env-file=.env.local', 'recon/server.mjs']), node(['node_modules/next/dist/bin/next', dev ? 'dev' : 'start', '-H', lan ? '0.0.0.0' : '127.0.0.1', '-p', port])];
const stop = () => { for (const k of kids) k.kill(); }; process.on('SIGINT', stop); process.on('SIGTERM', stop);
kids[0].on('exit', c => { if (c) console.error('[RECON] durdu; RECON taramaları kapalı, OSIRIS çalışmaya devam ediyor'); }); kids[1].on('exit', c => { kids[0].kill(); process.exit(c ?? 0); });
