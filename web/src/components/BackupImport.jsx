import { useState } from 'react';
import { motion } from 'framer-motion';
import { api } from '../lib/api.js';
import { readBackupManifest } from '../lib/backup-manifest.js';

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const when = (iso) =>
  new Date(iso).toLocaleString('fr-FR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
const summary = (c) =>
  `${plural(c.journees, 'journée', 'journées')}, ${plural(c.taches, 'tâche', 'tâches')}, ${plural(c.medias, 'photo ou croquis', 'photos et croquis')}`;

// Paramètres → Sauvegardes : reprendre la dernière sauvegarde d'un autre appareil (PC ↔ téléphone).
// Ce journal est d'abord photocopié dans les sauvegardes, puis remplacé par celle choisie, après une
// confirmation qui montre la date et les comptages des deux. Ensuite on rouvre avec le mot de passe
// de la sauvegarde.
export default function BackupImport({ current }) {
  const [file, setFile] = useState(null);
  const [manifest, setManifest] = useState(null); // null : pas lu (ou illisible ici)
  const [progress, setProgress] = useState(null); // null | 0..1 (envoi) | 'import'
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  async function pick(f) {
    setError('');
    setManifest(null);
    setFile(null);
    if (!f) return;
    if (!/\.zip$/i.test(f.name)) return setError('Il faut le fichier .zip d’une sauvegarde du journal (journal_….zip).');
    setFile(f);
    setManifest(await readBackupManifest(f));
  }

  async function replace() {
    setError('');
    setProgress(0);
    try {
      setResult(await api.importBackup(file, (p) => setProgress(p < 1 ? p : 'import')));
    } catch (err) {
      setError(err.message);
      setProgress(null);
    }
  }

  async function reopen() {
    await api.logout().catch(() => {});
    window.location.reload();
  }

  const busy = progress !== null && !result;
  const fewer = manifest && current && manifest.counts?.journees < current.journees;

  if (result) {
    return (
      <div className="backup-import">
        <p className="restore-title">Journal remplacé ✓</p>
        <p>
          {summary(result.counts)} : tout vient de la sauvegarde du {when(result.created)}. L’ancien journal est rangé dans tes sauvegardes.
        </p>
        <motion.button type="button" className="sticker-btn blue" whileTap={{ scale: 0.95 }} onClick={reopen}>
          Rouvrir avec le mot de passe de la sauvegarde →
        </motion.button>
      </div>
    );
  }

  return (
    <div className="backup-import">
      <h3 className="backup-import-title">Reprendre la sauvegarde d’un autre appareil</h3>
      <p className="identity-hint">
        Tu as écrit sur ton PC ou ton téléphone ? Choisis sa dernière sauvegarde : elle remplace ce journal. Rien ne se mélange, et ce
        journal-ci est photocopié avant.
      </p>
      <label className={`restore-drop ${file ? 'has-file' : ''}`}>
        <input
          type="file"
          className="visually-hidden"
          accept=".zip,application/zip"
          disabled={busy}
          onChange={(e) => {
            pick(e.target.files[0]);
            e.target.value = '';
          }}
        />
        {file ? (
          <>
            <span className="restore-file">{file.name}</span>
            <small>{(file.size / 1e6).toFixed(1).replace('.', ',')} Mo · touche pour en choisir une autre</small>
          </>
        ) : (
          <>
            <span>Choisir une sauvegarde…</span>
            <small>le fichier journal_….zip de l’autre appareil</small>
          </>
        )}
      </label>
      {file && !busy && (
        <span className="trash-confirm backup-import-confirm" role="alertdialog" aria-label="Remplacer ce journal">
          <span>
            {manifest
              ? `Remplacer ce journal par la sauvegarde du ${when(manifest.created)} (${summary(manifest.counts)}) ?`
              : 'Remplacer ce journal par cette sauvegarde ?'}
            {current && ` Ce journal-ci a ${summary(current)} : je le photocopie d’abord.`}
            {fewer && ' Attention, la sauvegarde a moins de journées que ce journal.'} Le mot de passe deviendra celui de la sauvegarde.
          </span>
          <button type="button" className="link-button danger-link" onClick={replace}>
            oui, remplacer
          </button>
          <button type="button" className="link-button" onClick={() => pick(null)}>
            non
          </button>
        </span>
      )}
      {busy && (
        <p className="restore-progress" aria-live="polite">
          {progress === 'import'
            ? 'Je photocopie ce journal, puis je recolle les pages…'
            : `J’envoie la sauvegarde… ${Math.round(progress * 100)} %`}
        </p>
      )}
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}
