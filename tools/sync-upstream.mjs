/** Brings the original project's new commits into this fork. Nothing is pushed, and a conflict leaves everything as it was. */
import { execFileSync } from 'node:child_process';
const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const URL = 'https://github.com/simplifaisoul/osiris.git';
try {
  if (git('status', '--porcelain', '--untracked-files=no')) { console.error('Kaydedilmemiş değişiklikler var. Önce commit yapın.'); process.exit(1); }
  if (!git('remote').split('\n').includes('upstream')) git('remote', 'add', 'upstream', URL);
  git('fetch', 'upstream', 'master');
  const n = Number(git('rev-list', '--count', 'HEAD..upstream/master'));
  if (!n) { console.log('Zaten güncel.'); process.exit(0); }
  console.log(`${n} yeni commit:\n${git('log', '--oneline', '--max-count=15', 'HEAD..upstream/master')}`);
  try { git('merge', '--no-edit', 'upstream/master'); } catch {
    const files = git('diff', '--name-only', '--diff-filter=U'); git('merge', '--abort');
    console.error(`\nÇakışma var, birleştirme geri alındı. Elle bakılacak dosyalar:\n${files}\n\nElle birleştirmek için: git merge upstream/master`); process.exit(1);
  }
  console.log('\nBirleştirildi. Sırada: npm install, npm test, npm run build');
} catch (e) { console.error(String(e.stderr || e.message)); process.exit(1); }
