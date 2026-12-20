// Test de l'échange de sauvegardes entre deux appareils (PC ↔ téléphone), sur deux journaux de
// démonstration (données fictives, dossiers temporaires) : jamais le journal réel.
//   A : une journée écrite, une sauvegarde .zip.
//   B : un autre journal, déjà rempli, qui reprend la sauvegarde de A (« remplacer »).
// Vérifie : refus sans confirmation, photocopie de B avant, comptages de A dans B, mot de passe de A.
// Usage : node test/echange-sauvegardes.mjs (dépendances du serveur installées)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-echange-'));
const children = [];

function fail(message) {
  throw new Error(`Échec : ${message}`);
}

async function startJournal(name, port) {
  const dir = path.join(tmp, name);
  const env = { ...process.env, DATA_DIR: dir, BACKUP_DIR: path.join(dir, 'backups'), PORT: String(port), BACKUP_INTERVAL_HOURS: '0' };
  delete env.DATABASE_URL;
  delete env.PGHOST;
  const child = spawn(process.execPath, ['src/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  child.stdout.on('data', (d) => process.stdout.write(`  [${name}] ${d}`));
  child.stderr.on('data', (d) => process.stdout.write(`  [${name}] ${d}`));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  let cookie = '';
  const call = async (method, url, body) => {
    const init = { method, headers: { cookie } };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + url, init);
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const type = res.headers.get('content-type') || '';
    const data = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data };
  };
  return { call, logout: () => (cookie = '') };
}

const expect = (r, status, what) => {
  if (r.status !== status) fail(`${what} : statut ${r.status} (attendu ${status}) ${JSON.stringify(r.data).slice(0, 300)}`);
  console.log(`OK : ${what}`);
  return r.data;
};

try {
  const a = await startJournal('pc', 8191);
  expect(await a.call('POST', '/api/setup/password', { password: 'mot-de-passe-de-A' }), 201, 'A : mot de passe choisi');
  expect(await a.call('PUT', '/api/days/2026-12-01', { title: 'Journée de A', content_text: 'Écrit sur le PC.' }), 200, 'A : une journée');
  expect(
    await a.call('PUT', '/api/days/2026-12-02', { title: 'Deuxième journée de A', content_text: 'Encore.' }),
    200,
    'A : deux journées',
  );
  const backup = expect(await a.call('POST', '/api/backups'), 201, 'A : sauvegarde faite');
  const zip = expect(await a.call('GET', `/api/backups/${backup.name}`), 200, 'A : sauvegarde téléchargée');

  const b = await startJournal('telephone', 8192);
  expect(await b.call('POST', '/api/setup/password', { password: 'mot-de-passe-de-B' }), 201, 'B : mot de passe choisi');
  expect(
    await b.call('PUT', '/api/days/2026-11-20', { title: 'Journée de B', content_text: 'Écrit sur le téléphone.' }),
    200,
    'B : une journée',
  );
  const beforeB = expect(await b.call('GET', '/api/backups'), 200, 'B : état avant');

  const form = (confirm) => {
    const f = new FormData();
    if (confirm) f.append('confirm', confirm);
    f.append('file', new Blob([zip], { type: 'application/zip' }), backup.name);
    return f;
  };
  expect(await b.call('POST', '/api/backups/import', form()), 400, 'B : refus sans confirmation');
  const still = expect(await b.call('GET', '/api/backups'), 200, 'B : inchangé après le refus');
  if (still.counts.journees !== beforeB.counts.journees) fail('B a changé sans confirmation');

  const r = expect(await b.call('POST', '/api/backups/import', form('remplacer')), 200, 'B : sauvegarde de A reprise');
  if (r.counts.journees !== backup.counts.journees) fail(`comptages renvoyés ${JSON.stringify(r.counts)}`);
  if (!r.before) fail('aucune photocopie de B avant le remplacement');

  b.logout();
  expect(await b.call('POST', '/api/login', { password: 'mot-de-passe-de-B' }), 401, 'B : ancien mot de passe refusé');
  expect(await b.call('POST', '/api/login', { password: 'mot-de-passe-de-A' }), 200, 'B : mot de passe de A accepté');
  const after = expect(await b.call('GET', '/api/backups'), 200, 'B : état après');
  for (const k of Object.keys(backup.counts)) {
    if (after.counts[k] !== backup.counts[k]) fail(`comptage ${k} : ${after.counts[k]} au lieu de ${backup.counts[k]}`);
  }
  if (!after.items.some((i) => i.name === r.before)) fail('la photocopie de B n’est pas dans ses sauvegardes');
  const day = expect(await b.call('GET', '/api/days/2026-12-01'), 200, 'B : journée de A présente');
  if (day.entry?.title !== 'Journée de A') fail('contenu de A absent');
  const gone = expect(await b.call('GET', '/api/days/2026-11-20'), 200, 'B : journée de B remplacée');
  if (gone.entry?.title) fail('la journée de B est encore là');
  console.log('Échange de sauvegardes : tout est bon.');
} finally {
  for (const c of children) c.kill();
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(tmp, { recursive: true, force: true });
}
