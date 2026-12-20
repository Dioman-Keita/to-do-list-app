// Le journal autonome (application Android) : le « serveur » tourne dans la page.
// Même base (PGlite = PostgreSQL), mêmes migrations et même cœur que le serveur du PC
// (server/src/core) ; api.js lui envoie les requêtes au lieu de faire des fetch.
import { PGlite } from '@electric-sql/pglite';
import { createJournal, HttpError, readSettings, transaction } from '../../../server/src/core/journal.js';
import { applyMigrations } from '../../../server/src/core/migrations.js';
import { PGLITE_PARSERS, pglitePool } from '../../../server/src/core/pglite-pool.js';
import { isPristine } from '../../../server/src/core/backup-data.js';
import { checkNewPassword, clearFailures, hashPassword, recordFailure, tooManyAttempts, verifyPassword } from './auth.js';
import { backupInfo, createBackup, replaceFromBackup, RestoreError, restoreBackup, shareBackup, startAutoBackups } from './backup.js';
import { images } from './images.js';
import { files } from './store.js';

let ready = null;
let pool = null;
let journal = null;
let unlocked = false;

// Démarre une seule fois : base dans IndexedDB, migrations, sauvegardes automatiques.
// Étape du démarrage en cours (lue par le test du téléphone simulé en cas de blocage).
const step = (name) => (globalThis.__journalDemarrage = name);

export function boot() {
  ready ??= (async () => {
    // Demande au navigateur de ne jamais vider ce stockage. Une WebView peut ne jamais répondre
    // (pas de fenêtre pour accepter) : on n'attend pas plus d'une seconde.
    step('stockage persistant');
    await Promise.race([navigator.storage?.persist?.().catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
    // Une seule instance de la base à la fois (deux onglets écraseraient les fichiers l'un de l'autre).
    step('verrou de la base');
    await ownDatabase();
    step('base PGlite');
    const db = new PGlite('idb://journal', { parsers: PGLITE_PARSERS, relaxedDurability: false });
    await db.waitReady;
    pool = pglitePool(db);
    step('migrations');
    await applyMigrations(pool, () => {});
    journal = createJournal({ pool, files, images });
    step('brouillons');
    await replayDrafts();
    step('service worker des images');
    await registerMediaWorker();
    startAutoBackups(pool);
    step('prêt');
  })().catch((err) => {
    step(`échec : ${err?.message || err}`);
    throw err;
  });
  return ready;
}

// Garde le verrou « journal-base » tant que la page vit. Un autre onglet ne peut pas ouvrir la base.
function ownDatabase() {
  if (!navigator.locks) return Promise.resolve(); // pas de Web Locks : une seule fenêtre (application)
  return new Promise((resolve, reject) => {
    navigator.locks
      .request('journal-base', { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(new HttpError(423, 'Le journal est déjà ouvert dans une autre fenêtre.'));
          return undefined;
        }
        resolve();
        return new Promise(() => {}); // jamais rendu : le verrou dure autant que la page
      })
      .catch(reject);
  });
}

// Texte enregistré juste avant une fermeture (voir api.js) : rejoué au lancement suivant s'il n'a
// pas eu le temps d'arriver dans la base.
export const DRAFTS_KEY = 'journal-brouillons';
async function replayDrafts() {
  let drafts = {};
  try {
    drafts = JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}');
  } catch {
    return;
  }
  for (const [day, { patch }] of Object.entries(drafts)) {
    try {
      await journal.handle('PUT', `/days/${day}`, { body: patch });
      delete drafts[day];
    } catch (err) {
      console.error(`Brouillon du ${day} non rejoué :`, err.message);
    }
  }
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
  } catch {
    /* rien de plus à faire */
  }
}

// Les images (<img src="/media/…">) sont servies depuis IndexedDB par un service worker.
async function registerMediaWorker() {
  if (!('serviceWorker' in navigator)) throw new Error('Service worker indisponible');
  await navigator.serviceWorker.register('/media-sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;
  // Premier lancement : la page n'est pas encore contrôlée. On attend que le worker la prenne
  // (clients.claim), sinon un seul rechargement — jamais une boucle.
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => {
      navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
      setTimeout(resolve, 5000);
    });
  }
  const KEY = 'journal-sw-recharge';
  if (navigator.serviceWorker.controller) sessionStorage.removeItem(KEY);
  else if (!sessionStorage.getItem(KEY)) {
    sessionStorage.setItem(KEY, '1');
    location.reload();
    await new Promise(() => {}); // la page se recharge
  } else console.error('Service worker des images inactif : les images ne s’afficheront pas.');
}

const readKey = async (key) => (await pool.query('SELECT value FROM settings WHERE key = $1', [key])).rows[0]?.value ?? null;
const ok = (body, status = 200) => ({ status, body });
const fail = (status, error) => ({ status, body: { error } });

async function me() {
  const s = await readSettings(pool);
  const hash = await readKey('password_hash');
  const authed = unlocked && hash !== null;
  return ok({
    authed,
    name: s.title || 'Mon journal',
    cover: s.cover,
    needsPassword: !hash,
    ...(!hash && { setupCodeRequired: false, canRestore: await isPristine(pool) }),
    ...(authed && { ownerName: s.ownerName, needsSetup: !s.setupDone }),
  });
}

async function login(body) {
  if (tooManyAttempts()) return fail(429, 'Trop de tentatives, réessaie dans quelques minutes.');
  const hash = await readKey('password_hash');
  if (!hash) return fail(409, 'Le mot de passe n’a pas encore été choisi.');
  if (!(await verifyPassword(body.password, hash))) {
    recordFailure();
    return fail(401, 'Mauvais mot de passe…');
  }
  clearFailures();
  unlocked = true;
  return ok({ ok: true });
}

async function setupPassword(body) {
  const problem = checkNewPassword(body.password);
  if (problem) return fail(400, problem);
  const hash = await hashPassword(body.password);
  const { rowCount } = await pool.query(
    "INSERT INTO settings (key, value) VALUES ('password_hash', $1::jsonb) ON CONFLICT (key) DO NOTHING",
    [JSON.stringify(hash)]
  );
  if (!rowCount) return fail(409, 'Le mot de passe a déjà été choisi.');
  unlocked = true;
  return ok({ ok: true }, 201);
}

async function changePassword(body) {
  if (tooManyAttempts()) return fail(429, 'Trop de tentatives, réessaie dans quelques minutes.');
  if (!(await verifyPassword(body.current, await readKey('password_hash')))) {
    recordFailure();
    return fail(403, 'Le mot de passe actuel n’est pas le bon.');
  }
  const problem = checkNewPassword(body.next);
  if (problem) return fail(400, problem);
  const hash = await hashPassword(body.next);
  await transaction(pool, async (client) => {
    for (const [key, value] of [['password_hash', hash]]) {
      await client.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, JSON.stringify(value)]
      );
    }
    await client.query(
      `INSERT INTO settings (key, value) VALUES ('password_version', '1'::jsonb)
       ON CONFLICT (key) DO UPDATE
         SET value = to_jsonb(coalesce((settings.value #>> '{}')::int, 0) + 1), updated_at = now()`
    );
  });
  return ok({ ok: true });
}

// Paramètres → Sauvegardes : reprendre la sauvegarde d'un autre appareil (PC ↔ téléphone).
// Le texte noté mais pas encore écrit (brouillons) est d'abord écrit dans la base, pour être dans la
// sauvegarde faite avant : s'il en reste, on ne remplace rien (il irait dans le journal importé).
// Ensuite le journal se verrouille : on rouvre avec le mot de passe de la sauvegarde.
async function importBackup({ fields, file }) {
  if (!file) return fail(400, 'Aucun fichier');
  if (fields?.confirm !== 'remplacer') return fail(400, 'Confirmation manquante : rien n’a été remplacé.');
  await replayDrafts();
  if (Object.keys(readDraftsSafe()).length) {
    return fail(409, 'Une page n’est pas encore écrite dans le carnet : réessaie dans un instant, rien n’a été remplacé.');
  }
  const { manifest, before } = await replaceFromBackup(pool, file);
  unlocked = false;
  return ok({ replaced: true, created: manifest.created, counts: manifest.counts, before });
}

function readDraftsSafe() {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}');
  } catch {
    return {};
  }
}

// Une requête « comme au serveur » : méthode, URL (/api/…), corps JSON ou { fields, file }.
export async function localRequest(method, url, body) {
  try {
    await boot();
  } catch (err) {
    return fail(err instanceof HttpError ? err.status : 503, err.message || 'Le journal ne démarre pas');
  }
  const u = new URL(url, 'http://journal');
  const path = u.pathname;
  try {
    if (path === '/api/me') return await me();
    if (path === '/api/login') return await login(body || {});
    if (path === '/api/logout') {
      unlocked = false;
      return ok({ ok: true });
    }
    if (path === '/api/setup/password') return await setupPassword(body || {});
    if (path === '/api/restore') {
      if (!(await isPristine(pool))) return fail(409, 'Ce journal contient déjà des données.');
      if (!body?.file) return fail(400, 'Aucun fichier');
      const manifest = await restoreBackup(pool, body.file);
      return ok({ restored: true, created: manifest.created, counts: manifest.counts });
    }
    if (!unlocked) return fail(401, 'Non connecté');
    if (path === '/api/password') return await changePassword(body || {});
    if (path === '/api/backups' && method === 'GET') return ok(await backupInfo(pool));
    if (path === '/api/backups/import' && method === 'POST') return await importBackup(body || {});
    if (path === '/api/backups' && method === 'POST') return ok(await createBackup(pool, 'manuelle'), 201);
    if (path === '/api/spellcheck') return fail(503, 'Correcteur du clavier');
    const isForm = body && body.file instanceof Blob;
    return await journal.handle(method, path.replace(/^\/api/, ''), {
      query: Object.fromEntries(u.searchParams),
      body: isForm ? body.fields : body || {},
      file: isForm ? new Uint8Array(await body.file.arrayBuffer()) : null,
    });
  } catch (err) {
    if (err instanceof HttpError) return fail(err.status, err.message);
    if (err instanceof RestoreError) return fail(400, err.message);
    console.error(err);
    return fail(500, err.message || 'Erreur');
  }
}

export async function localShareBackup(name) {
  await boot();
  if (!unlocked) throw new Error('Non connecté');
  return shareBackup(name);
}

// Comptages pour les tests (jamais le contenu).
export async function localCounts() {
  await boot();
  const { counts } = await import('../../../server/src/core/backup-data.js');
  return counts(pool);
}
